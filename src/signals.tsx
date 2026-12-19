import { remote } from './relay.ts'
import React from 'react'
import type { Bot, DeckSignalView, SignalsSnapshot, SignalStatus } from '../shared/types.ts'
import type { FaultSummary } from './state.ts'

export const signalStatusMeta: Record<SignalStatus, { label: string; tone: 'ok' | 'needs' | 'error' | 'stall' | 'unknown' }> = {
  ok: { label: '正常', tone: 'ok' },
  warn: { label: '告警', tone: 'needs' },
  error: { label: '故障', tone: 'error' },
  stale: { label: '超期', tone: 'stall' },
  unknown: { label: '异常', tone: 'unknown' }
}

function formatSignalAge(now: number, at: number | null): string {
  if (at === null) return '从未上报'
  const diffSec = Math.max(0, Math.floor((now - at) / 1000))
  if (diffSec < 60) return `${diffSec}s 前`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m 前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 48) return `${diffHr}h ${diffMin % 60}m 前`
  return `${Math.floor(diffHr / 24)}d 前`
}

function formatThreshold(sec: number): string {
  if (sec >= 86400 && sec % 86400 === 0) return `${sec / 86400}d`
  if (sec >= 3600) {
    const h = sec / 3600
    return Number.isInteger(h) ? `${h}h` : `${h.toFixed(1)}h`
  }
  if (sec >= 60) return `${Math.round(sec / 60)}m`
  return `${sec}s`
}

function formatAbsoluteTime(at: number | null): string {
  if (at === null) return '从未上报'
  return new Date(at).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  })
}

export function formatSignalsNavSummary(signals: SignalsSnapshot): { text: string; tone: 'silent' | 'ok' | 'warn' | 'error' } {
  const { total, warn, error, stale, unknown } = signals.summary
  if (total === 0) return { text: '尚未接入信号', tone: 'silent' }
  if (error === 0 && warn === 0 && stale === 0 && unknown === 0) {
    return { text: `${total} 路接入 · 全部正常`, tone: 'ok' }
  }
  const parts: string[] = []
  if (error > 0) parts.push(`${error} 项故障`)
  if (warn > 0) parts.push(`${warn} 项告警`)
  if (stale > 0) parts.push(`${stale} 项超期`)
  if (unknown > 0) parts.push(`${unknown} 项异常`)
  return {
    text: parts.join(' · '),
    tone: error > 0 ? 'error' : 'warn'
  }
}

export const SignalsStage = React.memo(function SignalsStage({
  signals,
  now,
  selectedId,
  onSelectSignal
}: {
  signals: SignalsSnapshot
  now: number
  selectedId: string | null
  onSelectSignal: (id: string) => void
}) {
  if (signals.items.length === 0) {
    return (
      <div className="signals-stage" data-signals-view="empty">
        <section className="signals-empty-card" data-signals-empty="true">
          <div className="signals-empty-head">
            <span className="eyebrow">DECK SIGNALS · 通用态势引擎</span>
            <span className="sig-pill tone-ok"><i className="led ok" aria-hidden="true" /><span>静默待命</span></span>
          </div>
          <h2>一步接入外部健康态势</h2>
          <p className="signals-empty-desc">
            将本机外部巡检或健康采集结果原子写入本地目录，副屏即自动按「太平静默、有事亮灯、超期防假绿」实时同步，无需改动仓库代码。
          </p>
          <div className="signals-empty-steps">
            <div className="signals-step">
              <span className="signals-step-k">信号目录</span>
              <code>~/.config/orca-deck/signals/&lt;id&gt;.json</code>
            </div>
            <div className="signals-step">
              <span className="signals-step-k">预期清单（可选）</span>
              <code>~/.config/orca-deck/signals.expected.json</code>
            </div>
          </div>
          <pre className="signals-empty-sample">{`{
  "id": "service-patrol",
  "group": "巡检",
  "title": "核心链路健康",
  "status": "ok",
  "headline": "全部探针正常",
  "updatedAt": 1766040000000,
  "staleAfterSec": 3600,
  "metrics": [{ "label": "可用率", "value": "99.9%", "tone": "ok" }]
}`}</pre>
        </section>
      </div>
    )
  }

  return (
    <div className="signals-stage" data-signals-view="grid">
      <section className="signals-grid" aria-label="外部态势卡片网格">
        {signals.items.map(sig => {
          const meta = signalStatusMeta[sig.effectiveStatus]
          const cardMetrics = sig.metrics.slice(0, 4)
          const topAlert = sig.alerts[0]
          return (
            <button
              key={sig.id}
              type="button"
              className={`signal-card status-${sig.effectiveStatus}`}
              data-signal-id={sig.id}
              data-signal-status={sig.effectiveStatus}
              aria-pressed={selectedId === sig.id}
              onClick={() => onSelectSignal(sig.id)}
            >
              <div className="sig-head">
                <div className="sig-title-wrap">
                  <span className="sig-group">{sig.group}</span>
                  <strong className="sig-title sensitive">{sig.title}</strong>
                </div>
                <span className={`sig-pill tone-${meta.tone}`}>
                  <i className={`led ${meta.tone}`} aria-hidden="true" />
                  <span>{meta.label}</span>
                </span>
              </div>

              <p className="sig-headline sensitive">{sig.headline}</p>

              {cardMetrics.length > 0 ? (
                <div className={`sig-metrics cols-${Math.min(4, Math.max(2, cardMetrics.length))}`}>
                  {cardMetrics.map((metric, idx) => (
                    <div className="sig-metric" key={`${metric.label}-${idx}`}>
                      <span className="sig-metric-label">{metric.label}</span>
                      <div className="sig-metric-val-row">
                        <strong className={`sig-metric-val tone-${metric.tone ?? 'neutral'} sensitive`}>{metric.value}</strong>
                        {metric.delta && <span className="sig-metric-delta sensitive">{metric.delta}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="sig-metrics-empty">
                  <span>{sig.missing ? '等待本机生产者首次写入信号文件' : sig.corrupt ? '信号文件解析异常，点击查看明细' : '暂无关键指标数据'}</span>
                </div>
              )}

              {topAlert && (
                <div className={`sig-alert-strip level-${topAlert.level}`}>
                  <i className={`led ${topAlert.level === 'error' ? 'error' : 'needs'}`} aria-hidden="true" />
                  <span className="sig-alert-text sensitive">{topAlert.text}</span>
                  {sig.alerts.length > 1 && <span className="sig-alert-more">+{sig.alerts.length - 1}</span>}
                </div>
              )}

              <div className="sig-foot">
                <span className="sig-updated">
                  {sig.updatedAt !== null ? `更新于 ${formatSignalAge(now, sig.updatedAt)}` : '从未上报'}
                </span>
                <div className="sig-foot-tags">
                  {sig.missing ? (
                    <span className="sig-flag stale" data-signal-stale-badge="true">文件缺失</span>
                  ) : sig.stale ? (
                    <span className="sig-flag stale" data-signal-stale-badge="true">超期 · 阈值 {formatThreshold(sig.effectiveStaleAfterSec)}</span>
                  ) : sig.timestampError ? (
                    <span className="sig-flag warn" data-signal-ts-badge="true">时间戳异常</span>
                  ) : sig.corrupt ? (
                    <span className="sig-flag warn">文件异常</span>
                  ) : null}
                  {sig.itemNumber !== undefined && (
                    <span className="sig-item-chip">#{sig.itemNumber}</span>
                  )}
                </div>
              </div>
            </button>
          )
        })}
      </section>
    </div>
  )
})

export const SignalInspector = React.memo(function SignalInspector({
  signal,
  now,
  offline,
  privacy,
  hasLinkedItem,
  onOpenItem,
  onOpenLink
}: {
  signal: DeckSignalView | undefined
  now: number
  offline: boolean
  privacy: boolean
  hasLinkedItem: boolean
  onOpenItem: (number: number) => void
  onOpenLink: (url: string) => Promise<void>
}) {
  if (!signal) return <p className="muted empty-hint">该态势信号已移除或暂不可用</p>

  const meta = signalStatusMeta[signal.effectiveStatus]
  const rawMeta = signalStatusMeta[signal.status]
  const relaxed = signal.effectiveStaleAfterSec > signal.staleAfterSec

  return (
    <div className="sig-inspector" data-signal-inspector={signal.id}>
      <section className={`sig-insp-hero status-${signal.effectiveStatus}`}>
        <div className="sig-insp-hero-top">
          <div className="sig-insp-badges">
            <span className="sig-group">{signal.group}</span>
            <span className={`sig-pill tone-${meta.tone}`}>
              <i className={`led ${meta.tone}`} aria-hidden="true" />
              <span>{meta.label}</span>
            </span>
            {signal.status !== signal.effectiveStatus && !signal.missing && !signal.corrupt && (
              <span className="sig-raw-pill">原始态: {rawMeta.label}</span>
            )}
          </div>
          <span className="sig-insp-age">
            {signal.updatedAt !== null ? formatSignalAge(now, signal.updatedAt) : '从未上报'}
          </span>
        </div>
        <p className="sig-insp-headline sensitive">{signal.headline}</p>
        {signal.missing && (
          <small className="sig-insp-note warn">
            已在预期清单声明，但信号目录中未找到对应 JSON 文件，已按防假绿规则降级为超期。
          </small>
        )}
        {!signal.missing && signal.stale && (
          <small className="sig-insp-note warn">
            已超过有效刷新阈值（{formatThreshold(signal.effectiveStaleAfterSec)}），数据可能过时。
          </small>
        )}
        {signal.timestampError && (
          <small className="sig-insp-note warn">
            信号时间戳不符合毫秒整数或超出未来 5 分钟容差，已强制降级为异常态。
          </small>
        )}
        {signal.corrupt && signal.errorDetail && (
          <small className="sig-insp-note warn">{signal.errorDetail}</small>
        )}
      </section>

      {(signal.itemNumber !== undefined || signal.deepLink) && (
        <div className="sig-insp-actions">
          {signal.itemNumber !== undefined && (
            <button
              type="button"
              className="btn-secondary sig-action-btn"
              data-signal-open-item={signal.itemNumber}
              disabled={!hasLinkedItem}
              onClick={() => onOpenItem(signal.itemNumber!)}
            >
              <span>{hasLinkedItem ? `查看关联事项 #${signal.itemNumber}` : `关联事项 #${signal.itemNumber}（未在快照中）`}</span>
              <span aria-hidden="true">›</span>
            </button>
          )}
          {signal.deepLink && (!remote || /^https:\/\//i.test(signal.deepLink)) && (
            <button
              type="button"
              className={`btn-secondary sig-action-btn ${remote ? 'mobile-only' : ''}`}
              data-signal-open-mac={remote ? undefined : 'true'}
              disabled={offline || privacy}
              onClick={() => void onOpenLink(signal.deepLink!)}
            >
              <span>{remote ? '在本机打开 ↗' : '切到 Mac 打开 ↗'}</span>
            </button>
          )}
        </div>
      )}

      {signal.metrics.length > 0 && (
        <section className="sig-insp-section">
          <div className="standby-section-head">
            <span className="eyebrow">METRICS · 关键指标</span>
            <span className="standby-meta">{signal.metrics.length} 项</span>
          </div>
          <div className="sig-insp-metric-grid">
            {signal.metrics.map((metric, idx) => (
              <div className="sig-insp-metric-cell" key={`${metric.label}-${idx}`}>
                <span className="sig-metric-label">{metric.label}</span>
                <strong className={`sig-metric-val tone-${metric.tone ?? 'neutral'} sensitive`}>{metric.value}</strong>
                {metric.delta && <small className="sig-metric-delta sensitive">{metric.delta}</small>}
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="sig-insp-section">
        <div className="standby-section-head">
          <span className="eyebrow">ALERTS · 告警明细</span>
          <span className="standby-meta">{signal.alerts.length} 条</span>
        </div>
        {signal.alerts.length > 0 ? (
          <div className="list-surface">
            {signal.alerts.map((alert, idx) => (
              <div className={`sig-insp-alert-row level-${alert.level}`} key={idx}>
                <i className={`led ${alert.level === 'error' ? 'error' : 'needs'}`} aria-hidden="true" />
                <span className="sensitive">{alert.text}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="standby-quiet">当前无异常告警明细</div>
        )}
      </section>

      <section className="sig-insp-section">
        <div className="standby-section-head">
          <span className="eyebrow">METADATA · 信号契约</span>
        </div>
        <div className="surface-block sig-meta-table">
          <div className="sig-meta-row">
            <span>信号 ID</span>
            <code className="mono-inline">{signal.id}</code>
          </div>
          <div className="sig-meta-row">
            <span>最近更新</span>
            <span className="mono-inline">{formatAbsoluteTime(signal.updatedAt)}</span>
          </div>
          <div className="sig-meta-row">
            <span>超期阈值</span>
            <span className="mono-inline">
              {formatThreshold(signal.staleAfterSec)}
              {relaxed ? `（周末放宽至 ${formatThreshold(signal.effectiveStaleAfterSec)}）` : ''}
            </span>
          </div>
          <div className="sig-meta-row">
            <span>生效周期</span>
            <span>{signal.activeDays === 'weekdays' ? '工作日（周末 +48h）' : '每日'}</span>
          </div>
        </div>
      </section>
    </div>
  )
})

export const FaultsInspector = React.memo(function FaultsInspector({
  summary,
  now,
  onPickBot,
  onPickSignal
}: {
  summary: FaultSummary
  now: number
  onPickBot: (bot: Bot) => void
  onPickSignal: (signalId: string) => void
}) {
  if (summary.total === 0) {
    return (
      <div className="standby-console" data-faults-inspector="clear">
        <div className="focus-card clear">
          <div className="focus-card-head">
            <span className="eyebrow focus-eyebrow ok"><i className="led ok" />CLEAR · 0 故障</span>
          </div>
          <strong className="focus-title">当前无活跃故障</strong>
          <small className="focus-sub">Bot 会话与态势监控均未上报故障（告警与超期不计入故障红灯）</small>
        </div>
      </div>
    )
  }

  const botSources = summary.sources.filter((src): src is Extract<FaultSummary['sources'][number], { kind: 'bot' }> => src.kind === 'bot')
  const signalSources = summary.sources.filter((src): src is Extract<FaultSummary['sources'][number], { kind: 'signal' }> => src.kind === 'signal')

  return (
    <div className="standby-console" data-faults-inspector="active">
      <div className="focus-card alert-error">
        <div className="focus-card-head">
          <span className="eyebrow focus-eyebrow error"><i className="led error" />FAULTS · {summary.total} 项故障</span>
        </div>
        <strong className="focus-title">
          {[
            summary.botCount > 0 ? `${summary.botCount} 个 Bot 异常` : '',
            summary.signalCount > 0 ? `${summary.signalCount} 路态势故障` : ''
          ].filter(Boolean).join(' · ')}
        </strong>
        <small className="focus-sub">点击下方任意故障来源在右侧查看详情，不切换左侧当前视图</small>
      </div>

      {signalSources.length > 0 && (
        <section className="standby-section">
          <div className="standby-section-head">
            <span className="eyebrow">SIGNALS · 态势故障</span>
            <span className="standby-meta">{signalSources.length} 项</span>
          </div>
          <div className="list-surface">
            {signalSources.map(src => (
              <button
                key={src.signal.id}
                type="button"
                className="fault-source-row"
                data-fault-source={`signal:${src.signal.id}`}
                onClick={() => onPickSignal(src.signal.id)}
              >
                <i className="led error" aria-hidden="true" />
                <div className="fault-source-copy">
                  <strong className="sensitive">{src.label}</strong>
                  <small className="sensitive">{src.signal.headline} · {formatSignalAge(now, src.signal.updatedAt)}</small>
                </div>
                <span className="row-chev" aria-hidden="true">›</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {botSources.length > 0 && (
        <section className="standby-section">
          <div className="standby-section-head">
            <span className="eyebrow">BOTS · 会话故障</span>
            <span className="standby-meta">{botSources.length} 项</span>
          </div>
          <div className="list-surface">
            {botSources.map(src => (
              <button
                key={src.bot.id}
                type="button"
                className="fault-source-row"
                data-fault-source={`bot:${src.bot.id}`}
                onClick={() => onPickBot(src.bot)}
              >
                <i className="led error" aria-hidden="true" />
                <div className="fault-source-copy">
                  <strong className="sensitive">Bot · {src.bot.name}</strong>
                  <small>{src.at ? `最近异常于 ${formatSignalAge(now, src.at)}` : '存在异常会话 · 点击核查'}</small>
                </div>
                <span className="row-chev" aria-hidden="true">›</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  )
})
