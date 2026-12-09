import { useMemo, useState } from 'react'
import { Check, Gauge, Layers3, ShieldCheck, Timer, X, Zap } from 'lucide-react'
import { PAGE_BYTES } from './domain'
import {
  concurrentInvariants,
  DEFAULT_SPECS,
  rejectPositions,
  runMerged,
  runSolo,
  verifyEquivalence,
  type ConcurrentReport,
  type SeqSummary,
  type WaveEntry,
} from './concurrent'

type Mode = 'merged' | 'solo'

const SEQ_THEME: Record<string, string> = {
  'SEQ-A': 'cx-theme-a',
  'SEQ-B': 'cx-theme-b',
  'SEQ-C': 'cx-theme-c',
}

function formatBytes(value: number): string {
  return value >= 1024 ? (value / 1024).toFixed(0) + ' KiB' : value + ' B'
}

function WaveCell({ wave, seqId }: { wave: WaveEntry; seqId: string }) {
  const event = wave.events.find((item) => item.seqId === seqId)
  if (!event) return <div className="cx-wave-cell idle" style={{ gridColumn: wave.index }}><span>—</span></div>
  const rejected = event.rejected > 0
  const classes = ['cx-wave-cell']
  if (event.finished) classes.push('done')
  else if (rejected) classes.push('reject')
  else classes.push('accept')
  return (
    <div
      className={classes.join(' ')}
      style={{ gridColumn: wave.index }}
      title={`波次 ${wave.index} · ${seqId} 第 ${event.round} 轮｜提议 ${event.proposed}｜接受 ${event.accepted}${rejected ? '｜拒绝位置 ' + event.rejectPosition + '｜回滚 ' + event.rolledBack : ''}｜提交 ${event.committed}${event.finished ? '｜序列完成' : ''}`}
    >
      <small>W{String(wave.index).padStart(2, '0')}</small>
      <b>{event.proposed ? event.accepted + '/' + event.proposed : '—'}</b>
      {rejected && <i className="cx-cell-flag"><X size={10} />@{event.rejectPosition}</i>}
      {event.finished && <i className="cx-cell-done">DONE</i>}
    </div>
  )
}

function SequenceCard({ seq, report }: { seq: SeqSummary; report: ConcurrentReport }) {
  const rejects = rejectPositions(seq.spec)
  return (
    <article className={'cx-seq-card ' + SEQ_THEME[seq.spec.id]}>
      <header className="cx-seq-head">
        <div>
          <strong>{seq.spec.id}</strong>
          <span>{seq.spec.label}</span>
        </div>
        <span className="cx-rank-badge">完成名次 #{seq.finishRank}</span>
      </header>
      <div className="cx-seq-spec">
        <span>请求长度 <b>{seq.spec.targetTokens}</b> tok</span>
        <span>草稿 <b>{seq.spec.draftLength}</b> / 轮</span>
        <span>页容量 <b>{seq.spec.pageSize}</b> tok</span>
      </div>
      <div className="cx-reject-line">拒绝位置：{rejects.slice(0, 6).map((position) => <em key={position}>{position}</em>)}<i>共 {rejects.length} 处</i></div>

      <div className="cx-progress">
        <div className="cx-progress-meta"><span>已提交 {seq.tokens.length} / {seq.spec.targetTokens}</span><span>{seq.rounds} 轮</span></div>
        <div className="cx-progress-track"><span style={{ width: (seq.tokens.length / seq.spec.targetTokens) * 100 + '%' }} /></div>
      </div>

      <div className="cx-token-strip">
        {seq.tokens.map((token) => (
          <span key={token.id} className={'cx-mini-token ' + token.decision} title={`位置 ${token.position} · ${token.text} · ${token.source === 'draft' ? '草稿接纳' : '验证替代'} · 页 ${token.pageId}`}>
            <i>{token.position}</i>{token.text}
          </span>
        ))}
      </div>

      <footer className="cx-seq-cache">
        <div><Layers3 size={13} /><span>实际占用<b>{formatBytes(seq.activeBytes)}</b></span></div>
        <div><span>活跃页 <b>{seq.pages.filter((page) => page.state === 'active').length}</b></span></div>
        <div><span>峰值 <b>{formatBytes(seq.peakBytes)}</b></span></div>
        <div className="cx-page-strip">
          {seq.pages.map((page) => <span key={page.id} className={'cx-page-pill ' + page.state} title={page.id + ' · ' + page.used + '/' + seq.spec.pageSize}>{page.id.split('-').pop()}<i>{page.used}/{seq.spec.pageSize}</i></span>)}
        </div>
      </footer>
      <div className="cx-seq-time">合并运行完成于 {seq.finishedAt?.toFixed(2)} ms · 单独运行累计 {report.sequences.find((item) => item.spec.id === seq.spec.id)!.records.reduce((sum, record) => sum + record.soloMs, 0).toFixed(2)} ms</div>
    </article>
  )
}

export default function ConcurrentLab() {
  const [mode, setMode] = useState<Mode>('merged')
  const solo = useMemo(() => runSolo(DEFAULT_SPECS), [])
  const merged = useMemo(() => runMerged(DEFAULT_SPECS), [])
  const report = mode === 'merged' ? merged : solo
  const equivalence = useMemo(() => verifyEquivalence(solo, merged), [solo, merged])
  const invariantErrors = useMemo(() => [...concurrentInvariants(solo), ...concurrentInvariants(merged)], [solo, merged])
  const allEquivalent = equivalence.every((item) => item.ok) && invariantErrors.length === 0
  const speedup = ((merged.throughput / solo.throughput) - 1) * 100
  const maxElapsed = Math.max(solo.elapsedMs, merged.elapsedMs)
  const mergedOrder = [...merged.sequences].sort((a, b) => (a.finishRank ?? 0) - (b.finishRank ?? 0))
  const soloOrder = [...solo.sequences].sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))

  return (
    <section className="cx-shell">
      <div className="module-title">
        <div className="panel-kicker">INTERLEAVED MULTI-REQUEST SCHEDULING</div>
        <h2>并行序列：交错波次与缓存隔离</h2>
        <p>三条独立请求在同一调度器内以波次推进；每条序列持有独立接受模式与分页缓存。合并运行的每条输出与相同输入单独运行的结果逐 token 比对。</p>
      </div>

      <div className={'cx-equiv-banner ' + (allEquivalent ? 'ok' : 'fail')}>
        <span className="cx-equiv-icon">{allEquivalent ? <ShieldCheck size={17} /> : <X size={17} />}</span>
        <div>
          <strong>{allEquivalent ? '逐 token 等价校验通过' : '等价校验失败'}</strong>
          <small>
            {equivalence.map((item) => <span key={item.seqId} className="cx-equiv-chip">{item.seqId} {item.ok ? <Check size={11} /> : <X size={11} />} {item.tokenCount} tokens{item.firstMismatch ? ' · 首处不符 #' + item.firstMismatch.index : ''}</span>)}
            {invariantErrors.length > 0 && <span className="cx-equiv-chip">{invariantErrors[0]}</span>}
          </small>
        </div>
        <span className="cx-equiv-note">位置 · 文本 · 来源 · 判定 四项全等</span>
      </div>

      <div className="cx-summary-grid">
        <article className="cx-stat-card"><Gauge size={15} /><span>合并吞吐</span><strong>{merged.throughput.toFixed(1)}<i> tok/s</i></strong><small>单独运行 {solo.throughput.toFixed(1)} tok/s</small></article>
        <article className="cx-stat-card"><Zap size={15} /><span>吞吐提升</span><strong>+{speedup.toFixed(1)}<i>%</i></strong><small>相同工作量：{merged.totalTokens} tokens × 3 条序列</small></article>
        <article className="cx-stat-card"><Timer size={15} /><span>总工期</span><strong>{merged.elapsedMs.toFixed(1)}<i> ms</i></strong><small>单独串行 {solo.elapsedMs.toFixed(1)} ms</small></article>
        <article className="cx-stat-card"><Layers3 size={15} /><span>并发缓存峰值</span><strong>{formatBytes(merged.globalPeakBytes)}</strong><small>三条序列页池字节之和的峰值</small></article>
      </div>

      <div className="cx-order-panel">
        <div className="cx-order-row">
          <span className="cx-order-label">单独运行完成顺序</span>
          <div className="cx-order-chain">
            {soloOrder.map((seq, index) => <div key={seq.spec.id} className={'cx-order-node ' + SEQ_THEME[seq.spec.id]}><b>{seq.spec.id}</b><span>{seq.finishedAt?.toFixed(2)} ms</span>{index < soloOrder.length - 1 && <em>→</em>}</div>)}
          </div>
        </div>
        <div className="cx-order-row">
          <span className="cx-order-label">交错合并完成顺序</span>
          <div className="cx-order-chain">
            {mergedOrder.map((seq, index) => <div key={seq.spec.id} className={'cx-order-node ' + SEQ_THEME[seq.spec.id]}><b>#{seq.finishRank} {seq.spec.id}</b><span>{seq.finishedAt?.toFixed(2)} ms · {seq.rounds} 轮</span>{index < mergedOrder.length - 1 && <em>→</em>}</div>)}
          </div>
        </div>
      </div>

      <div className="cx-seq-grid">
        {merged.sequences.map((seq) => <SequenceCard key={seq.spec.id} seq={seq} report={merged} />)}
      </div>

      <section className="cx-timeline-panel">
        <header className="cx-timeline-head">
          <div><div className="panel-kicker">WAVE TIMELINE</div><h3>交错波次时间线（列宽 ∝ 波次模拟耗时）</h3></div>
          <div className="cx-mode-toggle">
            <button className={mode === 'merged' ? 'active' : ''} onClick={() => setMode('merged')}>交错合并</button>
            <button className={mode === 'solo' ? 'active' : ''} onClick={() => setMode('solo')}>单独串行</button>
          </div>
        </header>
        <div className="cx-gantt-scroll">
          <div className="cx-gantt" style={{ gridTemplateColumns: report.waves.map((wave) => `minmax(58px, ${(wave.finishedAt - wave.startedAt).toFixed(2)}fr)`).join(' ') }}>
            <div className="cx-gantt-axis">
              {report.waves.map((wave) => <span key={wave.index} style={{ gridColumn: wave.index }}>W{wave.index}<i>{wave.startedAt.toFixed(0)}ms</i></span>)}
            </div>
            {report.sequences.map((seq) => (
              <div className="cx-lane" key={seq.spec.id}>
                <div className={'cx-lane-label ' + SEQ_THEME[seq.spec.id]}>{seq.spec.id}</div>
                <div className="cx-lane-cells">
                  {report.waves.map((wave) => <WaveCell key={wave.index} wave={wave} seqId={seq.spec.id} />)}
                </div>
              </div>
            ))}
            <div className="cx-lane">
              <div className="cx-lane-label cx-bytes-label">∑ 缓存</div>
              <div className="cx-lane-cells">
                {report.waves.map((wave) => <div key={wave.index} className="cx-wave-cell bytes" style={{ gridColumn: wave.index }} title={'波次 ' + wave.index + ' 结束时三条序列活跃缓存合计'}><b>{formatBytes(wave.clockActiveBytes)}</b></div>)}
              </div>
            </div>
          </div>
        </div>
        <div className="cx-legend">
          <span><i className="cx-swatch accept" />全接纳波次</span>
          <span><i className="cx-swatch reject" />含拒绝 / 回滚</span>
          <span><i className="cx-swatch done" />序列完成</span>
          <span><i className="cx-swatch idle" />未参与</span>
          <span>格子内数字 = 接受 / 提议</span>
        </div>
      </section>

      <section className="cx-table-panel">
        <div className="panel-kicker">PER-SEQUENCE LEDGER</div>
        <h3>逐序列工作量与缓存台账</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>序列</th><th>请求长度</th><th>草稿 / 轮</th><th>拒绝位置</th><th>轮次</th><th>提交 token</th><th>实际缓存占用</th><th>峰值占用</th><th>合并完成名次</th><th>合并完成时刻</th><th>单独累计耗时</th></tr></thead>
            <tbody>
              {merged.sequences.map((seq) => {
                const soloSeq = solo.sequences.find((item) => item.spec.id === seq.spec.id)!
                const rejects = rejectPositions(seq.spec)
                return (
                  <tr key={seq.spec.id}>
                    <td><strong>{seq.spec.id}</strong><small className="cx-row-sub">{seq.spec.label}</small></td>
                    <td className="mono">{seq.spec.targetTokens}</td>
                    <td className="mono">{seq.spec.draftLength}</td>
                    <td className="mono cx-reject-cell">{rejects.slice(0, 4).join(', ')}<i> 等 {rejects.length} 处</i></td>
                    <td className="mono">{seq.rounds}</td>
                    <td className="mono"><strong>{seq.tokens.length}</strong></td>
                    <td className="mono">{formatBytes(seq.activeBytes)}<i className="cx-row-sub"> {seq.pages.filter((page) => page.state === 'active').length} 页 × {PAGE_BYTES}B</i></td>
                    <td className="mono">{formatBytes(seq.peakBytes)}</td>
                    <td className="mono">#{seq.finishRank}</td>
                    <td className="mono">{seq.finishedAt?.toFixed(2)} ms</td>
                    <td className="mono">{soloSeq.soloElapsedMs.toFixed(2)} ms</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="cx-makespan-panel">
        <h3>同样工作量下的总吞吐对比</h3>
        <div className="cx-makespan-bars">
          <div className="cx-bar-row"><span>单独串行</span><div className="cx-bar-track"><i style={{ width: (solo.elapsedMs / maxElapsed) * 100 + '%' }} /></div><b>{solo.elapsedMs.toFixed(1)} ms · {solo.throughput.toFixed(1)} tok/s</b></div>
          <div className="cx-bar-row merged"><span>交错合并</span><div className="cx-bar-track"><i style={{ width: (merged.elapsedMs / maxElapsed) * 100 + '%' }} /></div><b>{merged.elapsedMs.toFixed(1)} ms · {merged.throughput.toFixed(1)} tok/s</b></div>
        </div>
        <p className="cx-footnote">耗时为确定性模拟值：草稿按提议 token 计费，验证成本含固定开销与批处理折扣（每多并入一条序列固定开销 +30%，逐 token 成本 ×0.55）；批处理只改变波次耗时，不改变任何 token 决策。刷新或重复运行结果完全一致。</p>
      </section>
    </section>
  )
}
