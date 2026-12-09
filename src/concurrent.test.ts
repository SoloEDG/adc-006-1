import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  BATCH_TOKEN_DISCOUNT,
  BATCH_BASE_STEP,
  concurrentInvariants,
  DEFAULT_SPECS,
  rejectPositions,
  runMerged,
  runSolo,
  verifyEquivalence,
  waveCostMs,
  type SequenceSpec,
} from './concurrent'
import { createInitialState, runRound } from './domain'

describe('multi-sequence speculative decoding', () => {
  it('produces token-by-token identical outputs in merged and solo schedules', () => {
    const solo = runSolo()
    const merged = runMerged()
    const results = verifyEquivalence(solo, merged)
    assert.equal(results.length, DEFAULT_SPECS.length)
    for (const result of results) {
      assert.equal(result.ok, true, result.seqId + ' mismatch: ' + JSON.stringify(result.firstMismatch))
    }
  })

  it('hits each request length exactly and preserves contiguous local positions', () => {
    const merged = runMerged()
    for (const seq of merged.sequences) {
      assert.equal(seq.tokens.length, seq.spec.targetTokens)
      assert.deepEqual(seq.tokens.map((token) => token.position), seq.tokens.map((_, index) => index))
    }
  })

  it('keeps every sequence in its own page namespace and never shares pages', () => {
    const report = runMerged()
    const owners = new Map<string, string>()
    for (const seq of report.sequences) {
      for (const page of seq.pages) {
        if (owners.has(page.id)) assert.equal(owners.get(page.id), seq.spec.id)
        owners.set(page.id, seq.spec.id)
      }
    }
    assert.deepEqual(concurrentInvariants(report), [])
    assert.deepEqual(concurrentInvariants(runSolo()), [])
  })

  it('gives every spec a different request length and a different first rejection position', () => {
    const lengths = new Set(DEFAULT_SPECS.map((spec) => spec.targetTokens))
    assert.equal(lengths.size, DEFAULT_SPECS.length)
    const firstRejects = DEFAULT_SPECS.map((spec) => rejectPositions(spec)[0])
    assert.equal(new Set(firstRejects).size, firstRejects.length)
  })

  it('completes the same total work with lower simulated makespan when interleaved', () => {
    const solo = runSolo()
    const merged = runMerged()
    assert.equal(merged.totalTokens, solo.totalTokens)
    assert.ok(merged.elapsedMs < solo.elapsedMs)
    assert.ok(merged.throughput > solo.throughput)
    // merged 波次数受最长序列限制，且少于 solo 的波次总数
    assert.ok(merged.waves.length < solo.waves.length)
    assert.equal(merged.waves.length, Math.max(...merged.sequences.map((seq) => seq.rounds)))
  })

  it('records an interleaved completion order that differs from sequential solo order', () => {
    const solo = runSolo()
    const merged = runMerged()
    const soloOrder = [...solo.sequences].sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0)).map((seq) => seq.spec.id)
    const mergedOrder = [...merged.sequences].sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0)).map((seq) => seq.spec.id)
    assert.deepEqual(soloOrder, DEFAULT_SPECS.map((spec) => spec.id))
    assert.notDeepEqual(mergedOrder, soloOrder)
    // 完成名次为 1..N 的排列
    assert.deepEqual(merged.sequences.map((seq) => seq.finishRank).sort(), [1, 2, 3])
  })

  it('is deterministic: repeated runs yield identical waves, tokens and timings', () => {
    const a = runMerged()
    const b = runMerged()
    assert.equal(JSON.stringify(a), JSON.stringify(b))
  })

  it('charges batched verification less than the sum of isolated verification waves', () => {
    const one = waveCostMs([{ proposed: 4 }])
    const three = waveCostMs([{ proposed: 4 }, { proposed: 4 }, { proposed: 4 }])
    assert.ok(three.total < one.total * 3)
    // 常量被 UI/文档引用，显式锁定模型参数
    assert.equal(BATCH_BASE_STEP, 0.3)
    assert.equal(BATCH_TOKEN_DISCOUNT, 0.55)
  })

  it('matches the frozen single-sequence engine decisions for the baseline pattern', () => {
    // 与 domain.ts 的 ACCEPTANCE_PATTERN / 词表逐项对齐，验证并发引擎轮次语义
    const spec: SequenceSpec = {
      id: 'SEQ-Z',
      label: '基线对照',
      draftLength: 4,
      targetTokens: 24,
      pageSize: 4,
      acceptPattern: [true, true, false, true, true, true, true, false, true, true, true, false],
      draftVocab: ['the', 'model', 'cache', 'keeps', 'state', 'aligned', 'while', 'tokens', 'move', 'forward', 'through', 'pages'],
      targetVocab: ['the', 'model', 'runtime', 'keeps', 'context', 'aligned', 'while', 'buffer', 'move', 'ahead', 'through', 'sequence'],
    }
    let baseline = createInitialState(spec.draftLength, spec.pageSize)
    const merged = runMerged([spec])
    const seq = merged.sequences[0]
    const baselineDecisions: Array<[number, string, string]> = []
    while (baseline.tokens.length < spec.targetTokens) {
      baseline = runRound(baseline)
      for (const token of baseline.tokens) {
        if (token.position >= baselineDecisions.length) {
          baselineDecisions.push([token.position, token.text, token.decision])
        }
      }
    }
    assert.deepEqual(
      seq.tokens.map((token) => [token.position, token.text, token.decision]),
      baselineDecisions.slice(0, spec.targetTokens),
    )
  })

  it('rolls back the correct draft tokens when a mid-round rejection happens for any spec', () => {
    const report = runMerged()
    for (const seq of report.sequences) {
      const expectedRejects = new Set(rejectPositions(seq.spec))
      const recordedRejectPositions = new Set(
        seq.records.filter((record) => record.rejectPosition !== null).map((record) => record.rejectPosition as number),
      )
      for (const position of recordedRejectPositions) assert.ok(expectedRejects.has(position))
      for (const record of seq.records) {
        assert.equal(record.rolledBack, record.proposed - record.accepted - (record.rejected ? 0 : 0))
        assert.ok(record.committed >= 1)
      }
    }
  })
})
