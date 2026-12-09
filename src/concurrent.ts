import { PAGE_BYTES, type CachePage, type Decision, type TokenEvent } from './domain'

export type { Decision }

/**
 * 多序列并行推测解码引擎。
 *
 * 每条序列拥有独立的 spec（草稿长度、请求长度、拒绝模式、词表）与独立的
 * 分页 KV 缓存池，调度器以“波次”推进：merged 模式下每一波所有未完成序列
 * 各执行一轮（连续批处理），solo 模式下同一时刻只有一条序列在跑。
 *
 * 耗时全部为确定性模拟值（不使用 performance.now），因此 solo 与 merged
 * 产出可逐 token 复现对比；批处理收益只体现在波次耗时模型上，绝不影响
 * 任何序列的 token 决策。
 */

export type SeqTokenEvent = TokenEvent & { seqId: string; wave: number }

export type SequenceSpec = {
  id: string
  label: string
  draftLength: number
  targetTokens: number
  pageSize: number
  /** 按 position 取模的逐位置接受模式：true = 草稿被接纳，false = 拒绝 */
  acceptPattern: boolean[]
  draftVocab: string[]
  targetVocab: string[]
}

export type SeqRoundRecord = {
  seqId: string
  round: number
  wave: number
  proposed: number
  accepted: number
  rejected: number
  committed: number
  rolledBack: number
  rejectPosition: number | null
  startedAt: number
  finishedAt: number
  /** 该轮若单独运行所需的模拟耗时 */
  soloMs: number
  cacheBytes: number
}

export type PageSnapshot = { id: string; used: number; state: 'active' | 'free' }

export type WaveEvent = {
  seqId: string
  round: number
  proposed: number
  accepted: number
  rejected: number
  committed: number
  rolledBack: number
  rejectPosition: number | null
  finished: boolean
}

export type WaveEntry = {
  index: number
  startedAt: number
  finishedAt: number
  draftMs: number
  verifyMs: number
  participants: string[]
  events: WaveEvent[]
  /** 该波结束时每条序列的页池快照（含已完成序列） */
  pages: Record<string, PageSnapshot[]>
  activeBytes: Record<string, number>
  clockActiveBytes: number
}

export type SeqSummary = {
  spec: SequenceSpec
  tokens: SeqTokenEvent[]
  records: SeqRoundRecord[]
  pages: PageSnapshot[]
  activeBytes: number
  peakBytes: number
  rounds: number
  finished: boolean
  finishedAt: number | null
  finishRank: number | null
  soloElapsedMs: number
}

export type EquivalenceResult = {
  seqId: string
  ok: boolean
  tokenCount: number
  firstMismatch: { index: number; solo: string; merged: string } | null
}

export type ConcurrentReport = {
  mode: 'solo' | 'merged'
  waves: WaveEntry[]
  sequences: SeqSummary[]
  elapsedMs: number
  totalTokens: number
  throughput: number
  globalPeakBytes: number
}

/* ---------------------------------- 负载 ---------------------------------- */

export const DEFAULT_SPECS: SequenceSpec[] = [
  {
    id: 'SEQ-A',
    label: '请求 A · 长上下文摘要',
    draftLength: 4,
    targetTokens: 26,
    pageSize: 4,
    acceptPattern: [true, true, false, true, true, true, true, false],
    draftVocab: ['the', 'model', 'cache', 'keeps', 'state', 'aligned', 'while', 'tokens', 'move', 'forward', 'through', 'pages'],
    targetVocab: ['the', 'model', 'runtime', 'keeps', 'context', 'aligned', 'while', 'buffer', 'move', 'ahead', 'through', 'sequence'],
  },
  {
    id: 'SEQ-B',
    label: '请求 B · 代码补全',
    draftLength: 6,
    targetTokens: 15,
    pageSize: 3,
    acceptPattern: [true, false, true, true, false, true],
    draftVocab: ['function', 'return', 'buffer', 'parse', 'await', 'result', 'encode', 'stream', 'socket', 'header'],
    targetVocab: ['function', 'yield', 'buffer', 'parse', 'async', 'result', 'encode', 'channel', 'socket', 'header'],
  },
  {
    id: 'SEQ-C',
    label: '请求 C · 短问答',
    draftLength: 3,
    targetTokens: 30,
    pageSize: 5,
    acceptPattern: [false, true, true, true, true, false, true, true, true, false],
    draftVocab: ['alpha', 'gamma', 'delta', 'kappa', 'sigma', 'lambda', 'omega', 'theta', 'zeta', 'iota'],
    targetVocab: ['alpha', 'beta', 'delta', 'kappa', 'sigma', 'mu', 'omega', 'theta', 'zeta', 'iota'],
  },
]

/** 目标长度内所有拒绝位置（按各自接受模式展开）。 */
export function rejectPositions(spec: SequenceSpec): number[] {
  const out: number[] = []
  for (let position = 0; position < spec.targetTokens; position += 1) {
    if (!spec.acceptPattern[position % spec.acceptPattern.length]) out.push(position)
  }
  return out
}

/* -------------------------------- 模拟耗时 -------------------------------- */

export const DRAFT_TOKEN_MS = 0.6
export const VERIFY_BASE_MS = 3.0
export const VERIFY_TOKEN_MS = 0.25
/** 每多并入一条序列，验证固定开销只增加 30%（连续批处理） */
export const BATCH_BASE_STEP = 0.3
/** 批处理后逐 token 验证成本折扣 */
export const BATCH_TOKEN_DISCOUNT = 0.55

type Load = { proposed: number }

export function waveCostMs(loads: Load[]): { draftMs: number; verifyMs: number; total: number } {
  const b = loads.length
  const proposedTotal = loads.reduce((sum, item) => sum + item.proposed, 0)
  const draftMs = proposedTotal * DRAFT_TOKEN_MS
  const verifyMs =
    VERIFY_BASE_MS * (1 + BATCH_BASE_STEP * (b - 1)) +
    VERIFY_TOKEN_MS * BATCH_TOKEN_DISCOUNT * proposedTotal
  return { draftMs, verifyMs, total: draftMs + verifyMs }
}

/* --------------------------------- 运行时 --------------------------------- */

type Runtime = {
  spec: SequenceSpec
  tokens: SeqTokenEvent[]
  pages: CachePage[]
  records: SeqRoundRecord[]
  nextEventId: number
  nextPageId: number
  finished: boolean
  finishedAt: number | null
  finishRank: number | null
  peakBytes: number
}

function createRuntime(spec: SequenceSpec): Runtime {
  return {
    spec,
    tokens: [],
    pages: [],
    records: [],
    nextEventId: 1,
    nextPageId: 1,
    finished: false,
    finishedAt: null,
    finishRank: null,
    peakBytes: 0,
  }
}

function wordAt(spec: SequenceSpec, position: number, accepted: boolean): string {
  const vocab = accepted ? spec.draftVocab : spec.targetVocab
  return vocab[position % vocab.length]
}

function activeBytesOf(rt: Runtime): number {
  return rt.pages.filter((page) => page.state === 'active').length * PAGE_BYTES
}

function acquirePage(rt: Runtime): CachePage {
  const reuse = rt.pages.find((page) => page.state === 'free')
  if (reuse) {
    reuse.slots = Array.from({ length: rt.spec.pageSize }, () => null)
    reuse.used = 0
    reuse.refs = 1
    reuse.state = 'active'
    return reuse
  }
  const page: CachePage = {
    id: rt.spec.id.toLowerCase() + '-P' + String(rt.nextPageId).padStart(2, '0'),
    slots: Array.from({ length: rt.spec.pageSize }, () => null),
    used: 0,
    refs: 1,
    state: 'active',
  }
  rt.nextPageId += 1
  rt.pages.push(page)
  return page
}

function appendToken(
  rt: Runtime,
  wave: number,
  token: Omit<SeqTokenEvent, 'id' | 'pageId' | 'seqId' | 'wave'>,
): SeqTokenEvent {
  const page = rt.pages.find((item) => item.state === 'active' && item.used < rt.spec.pageSize) ?? acquirePage(rt)
  const event: SeqTokenEvent = { ...token, id: rt.nextEventId, pageId: page.id, seqId: rt.spec.id, wave }
  rt.nextEventId += 1
  page.slots[page.used] = event
  page.used += 1
  rt.tokens.push(event)
  return event
}

/** 与基线 domain.truncateCache 同语义：回滚后重建本序列自己的活跃页。 */
function truncate(rt: Runtime, length: number): number {
  const rolledBack = rt.tokens.splice(length)
  for (const page of rt.pages.filter((item) => item.state === 'active')) {
    page.slots = Array.from({ length: rt.spec.pageSize }, () => null)
    page.used = 0
  }
  for (const token of rt.tokens) {
    const page = rt.pages.find((item) => item.id === token.pageId)
    if (!page) continue
    const slot = page.slots.findIndex((item) => item === null)
    page.slots[slot] = token
    page.used = Math.max(page.used, slot + 1)
  }
  for (const page of rt.pages) {
    if (page.state === 'active' && page.used === 0) {
      page.refs = 0
      page.state = 'free'
    }
  }
  return rolledBack.length
}

type RoundOutcome = Omit<WaveEvent, 'seqId' | 'round' | 'finished'>

/**
 * 执行一条序列的一轮推测解码，决策语义与 domain.runRound 完全一致：
 * 找首个不匹配位置 → 保留接受前缀、回滚其余草稿、追加验证替代 token；
 * 全部接受时追加 bonus token。最后一轮会收缩提议数，使输出恰好等于请求长度。
 */
function executeRound(rt: Runtime, wave: number): RoundOutcome {
  const spec = rt.spec
  const start = rt.tokens.length
  const remaining = spec.targetTokens - start
  const k = Math.max(0, Math.min(spec.draftLength, remaining - 1))
  const round = rt.records.length + 1

  let accepted = 0
  let firstMismatch = -1
  for (let offset = 0; offset < k; offset += 1) {
    const position = start + offset
    const matches = spec.acceptPattern[position % spec.acceptPattern.length]
    appendToken(rt, wave, {
      round,
      position,
      text: wordAt(spec, position, true),
      source: 'draft',
      decision: matches ? 'accepted' : 'rejected',
    })
    if (firstMismatch < 0 && matches) accepted += 1
    else if (firstMismatch < 0) firstMismatch = offset
  }

  let rejected = 0
  let rolledBack = 0
  let rejectPosition: number | null = null
  if (k === 0) {
    // 仅剩 1 个 token 缺口：验证模型直接补入
    appendToken(rt, wave, {
      round,
      position: start,
      text: wordAt(spec, start, false),
      source: 'verifier',
      decision: 'bonus',
    })
  } else if (firstMismatch >= 0) {
    rejected = 1
    rolledBack = truncate(rt, start + accepted)
    rejectPosition = start + accepted
    appendToken(rt, wave, {
      round,
      position: start + accepted,
      text: wordAt(spec, start + accepted, false),
      source: 'verifier',
      decision: 'bonus',
    })
  } else {
    appendToken(rt, wave, {
      round,
      position: rt.tokens.length,
      text: wordAt(spec, rt.tokens.length, false),
      source: 'verifier',
      decision: 'bonus',
    })
  }

  const committed = rt.tokens.length - start
  rt.records.push({
    seqId: spec.id,
    round,
    wave,
    proposed: k,
    accepted,
    rejected,
    committed,
    rolledBack,
    rejectPosition,
    startedAt: 0,
    finishedAt: 0,
    soloMs: waveCostMs([{ proposed: k }]).total,
    cacheBytes: activeBytesOf(rt),
  })
  return { proposed: k, accepted, rejected, committed, rolledBack, rejectPosition }
}

function snapshotPages(rt: Runtime): PageSnapshot[] {
  return rt.pages.map((page) => ({ id: page.id, used: page.used, state: page.state }))
}

/* --------------------------------- 调度器 --------------------------------- */

function runSchedule(specs: SequenceSpec[], mode: 'solo' | 'merged'): ConcurrentReport {
  const runtimes = specs.map(createRuntime)
  const waves: WaveEntry[] = []
  let clock = 0
  let globalPeakBytes = 0
  let finishRank = 0

  while (runtimes.some((rt) => !rt.finished)) {
    const waveIndex = waves.length + 1
    const active = mode === 'merged'
      ? runtimes.filter((rt) => !rt.finished)
      : [runtimes.find((rt) => !rt.finished)!]
    const startedAt = clock

    const events: WaveEvent[] = []
    for (const rt of active) {
      const outcome = executeRound(rt, waveIndex)
      events.push({
        seqId: rt.spec.id,
        round: rt.records.length,
        finished: rt.tokens.length >= rt.spec.targetTokens,
        ...outcome,
      })
    }

    const cost = waveCostMs(active.map((rt) => ({ proposed: rt.records.at(-1)!.proposed })))
    clock += cost.total
    for (const rt of active) {
      const record = rt.records.at(-1)!
      record.startedAt = startedAt
      record.finishedAt = clock
      rt.peakBytes = Math.max(rt.peakBytes, activeBytesOf(rt))
      if (!rt.finished && rt.tokens.length >= rt.spec.targetTokens) {
        rt.finished = true
        rt.finishedAt = clock
        rt.finishRank = (finishRank += 1)
      }
    }

    const pages: Record<string, PageSnapshot[]> = {}
    const activeBytes: Record<string, number> = {}
    let clockActiveBytes = 0
    for (const rt of runtimes) {
      pages[rt.spec.id] = snapshotPages(rt)
      const bytes = activeBytesOf(rt)
      activeBytes[rt.spec.id] = bytes
      clockActiveBytes += bytes
    }
    globalPeakBytes = Math.max(globalPeakBytes, clockActiveBytes)

    waves.push({
      index: waveIndex,
      startedAt,
      finishedAt: clock,
      draftMs: cost.draftMs,
      verifyMs: cost.verifyMs,
      participants: active.map((rt) => rt.spec.id),
      events,
      pages,
      activeBytes,
      clockActiveBytes,
    })
  }

  const sequences: SeqSummary[] = runtimes.map((rt) => ({
    spec: rt.spec,
    tokens: rt.tokens,
    records: rt.records,
    pages: snapshotPages(rt),
    activeBytes: activeBytesOf(rt),
    peakBytes: rt.peakBytes,
    rounds: rt.records.length,
    finished: rt.finished,
    finishedAt: rt.finishedAt,
    finishRank: rt.finishRank,
    soloElapsedMs: rt.records.reduce((sum, record) => sum + record.soloMs, 0),
  }))

  const totalTokens = sequences.reduce((sum, seq) => sum + seq.tokens.length, 0)
  return {
    mode,
    waves,
    sequences,
    elapsedMs: clock,
    totalTokens,
    throughput: clock ? (totalTokens / clock) * 1000 : 0,
    globalPeakBytes,
  }
}

export function runSolo(specs: SequenceSpec[] = DEFAULT_SPECS): ConcurrentReport {
  return runSchedule(specs, 'solo')
}

export function runMerged(specs: SequenceSpec[] = DEFAULT_SPECS): ConcurrentReport {
  return runSchedule(specs, 'merged')
}

/* --------------------------------- 校验器 --------------------------------- */

function tokenSignature(token: SeqTokenEvent): string {
  return [token.position, token.text, token.source, token.decision].join('|')
}

/** 逐 token 比较合并运行与单独运行：位置、文本、来源、判定必须完全相同。 */
export function verifyEquivalence(solo: ConcurrentReport, merged: ConcurrentReport): EquivalenceResult[] {
  return solo.sequences.map((soloSeq, index) => {
    const mergedSeq = merged.sequences[index]
    const count = Math.max(soloSeq.tokens.length, mergedSeq.tokens.length)
    for (let i = 0; i < count; i += 1) {
      const left = soloSeq.tokens[i]
      const right = mergedSeq.tokens[i]
      if (!left || !right || tokenSignature(left) !== tokenSignature(right)) {
        return {
          seqId: soloSeq.spec.id,
          ok: false,
          tokenCount: mergedSeq.tokens.length,
          firstMismatch: {
            index: i,
            solo: left ? tokenSignature(left) : '∅',
            merged: right ? tokenSignature(right) : '∅',
          },
        }
      }
    }
    return { seqId: soloSeq.spec.id, ok: true, tokenCount: mergedSeq.tokens.length, firstMismatch: null }
  })
}

/** 报告级不变量：位置连续、页池命名空间隔离、字节记账与请求长度精确达成。 */
export function concurrentInvariants(report: ConcurrentReport): string[] {
  const errors: string[] = []
  const seenPageIds = new Map<string, string>()
  for (const seq of report.sequences) {
    const prefix = seq.spec.id + ' '
    seq.tokens.forEach((token, index) => {
      if (token.position !== index) errors.push(prefix + 'token 位置与提交序号不一致 @' + index)
    })
    for (const page of seq.pages) {
      const owner = seenPageIds.get(page.id)
      if (owner && owner !== seq.spec.id) errors.push(prefix + '页 ' + page.id + ' 被多条序列共用')
      seenPageIds.set(page.id, seq.spec.id)
      if (!page.id.startsWith(seq.spec.id.toLowerCase() + '-')) errors.push(prefix + '页 id 越出命名空间: ' + page.id)
      if (page.state === 'active' && page.used === 0) errors.push(prefix + '存在空活跃页 ' + page.id)
    }
    const pool = new Set(seq.pages.map((page) => page.id))
    for (const token of seq.tokens) {
      if (!pool.has(token.pageId)) errors.push(prefix + 'token 引用了非本序列页池的页 ' + token.pageId)
    }
    const expectedBytes = seq.pages.filter((page) => page.state === 'active').length * PAGE_BYTES
    if (expectedBytes !== seq.activeBytes) errors.push(prefix + '活跃缓存字节记账不符')
    if (seq.tokens.length !== seq.spec.targetTokens) errors.push(prefix + '未精确达成请求长度')
  }
  return errors
}
