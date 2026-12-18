import React from 'react'
import type {
  ContextLensSnapshot,
  ContextMatchCard,
  ContextMatchKind
} from '../shared/types.ts'
import {
  isLensPresent,
  LENS_PAUSED_KEY,
  LENS_PERM_DISMISSED_KEY,
  P1_IDLE_RELEASE_MS,
  resolveRightRailArbitration,
  type RightRailArbitration,
  type RightRailPriority,
  type RightRailSelection
} from './state.ts'

export {
  isLensPresent,
  LENS_PAUSED_KEY,
  LENS_PERM_DISMISSED_KEY,
  P1_IDLE_RELEASE_MS,
  resolveRightRailArbitration,
  type RightRailArbitration,
  type RightRailPriority,
  type RightRailSelection
}

export const MATCH_KIND_META: Record<ContextMatchKind, { label: string; tone: string }> = {
  item: { label: '事项', tone: 'needs' },
  session: { label: '会话', tone: 'running' },
  signal: { label: '态势', tone: 'warn' },
  knowledge: { label: '知识图谱', tone: 'knowledge' }
}

export const ContextLensSlot = React.memo(function ContextLensSlot({
  priority,
  cueLens,
  hasPendingItems,
  onOpenLens,
  onReleaseP1
}: {
  priority: RightRailPriority
  cueLens: ContextLensSnapshot | null
  hasPendingItems: boolean
  onOpenLens: () => void
  onReleaseP1: () => void
}) {
  return (
    <div
      className={`lens-slot ${cueLens ? 'has-cue' : priority === 'P1' ? 'has-back' : 'idle'}`}
      data-lens-slot={cueLens ? 'cue' : priority === 'P1' ? 'p1' : 'idle'}
      data-rail-priority={priority}
    >
      {cueLens ? (
        <button
          type="button"
          className="lens-slot-pill"
          data-lens-cue="true"
          onClick={onOpenLens}
        >
          <span className="lens-slot-spark" aria-hidden="true">✦</span>
          <span className="lens-slot-text one-line">
            感知到 {cueLens.sourceApp ?? '上下文'} · 查看第二大脑
          </span>
          <span className="lens-slot-count">{cueLens.matches.length}</span>
          <span className="lens-slot-chev" aria-hidden="true">›</span>
        </button>
      ) : priority === 'P1' ? (
        <button
          type="button"
          className="lens-slot-back"
          data-p1-release="true"
          onClick={onReleaseP1}
        >
          <span aria-hidden="true">←</span>
          <span>{hasPendingItems ? '返回待拍板' : '返回默认视图'}</span>
        </button>
      ) : (
        <span className="lens-slot-placeholder" aria-hidden="true">
          <i className="lens-slot-dot" />
          <span>第二大脑 · 静默值守</span>
        </span>
      )}
    </div>
  )
})

export const ContextLensView = React.memo(function ContextLensView({
  lens,
  pinned,
  canReturnToNeeds,
  offline,
  privacy,
  onTogglePin,
  onPause,
  onReturn,
  onOpenItem,
  onOpenSignal,
  onOpenSession
}: {
  lens: ContextLensSnapshot
  pinned: boolean
  canReturnToNeeds: boolean
  offline: boolean
  privacy: boolean
  onTogglePin: () => void
  onPause: () => void
  onReturn?: () => void
  onOpenItem: (itemNumber: number) => void
  onOpenSignal: (signalId: string) => void
  onOpenSession: (card: ContextMatchCard) => void
}) {
  return (
    <div className="context-lens-view" data-context-lens="active" data-lens-source={lens.sourceKind ?? 'unknown'}>
      <section className="lens-head-card">
        <div className="lens-head-meta">
          <span className="lens-source-chip" data-lens-source-app={lens.sourceApp ?? ''}>
            <i className="led running" aria-hidden="true" />
            <span>{lens.sourceApp ?? '实时上下文'}</span>
          </span>
          {pinned && <span className="lens-pinned-badge" data-lens-pinned-badge="true">已钉住</span>}
        </div>
        <p className="lens-reason one-line">{lens.reason || '已匹配本机高置信度关联线索'}</p>
        <div className="lens-controls">
          {canReturnToNeeds && onReturn && (
            <button
              type="button"
              className="btn-secondary lens-ctrl-btn"
              data-lens-return="true"
              onClick={onReturn}
            >
              ← 返回待拍板
            </button>
          )}
          <button
            type="button"
            className={`btn-secondary lens-ctrl-btn ${pinned ? 'active' : ''}`}
            data-lens-pin="true"
            aria-pressed={pinned}
            onClick={onTogglePin}
          >
            {pinned ? '已钉住' : '钉住'}
          </button>
          <button
            type="button"
            className="btn-ghost lens-ctrl-btn"
            data-lens-pause="true"
            onClick={onPause}
          >
            暂停随动
          </button>
        </div>
      </section>

      <section className="lens-matches" aria-label="第二大脑关联卡片">
        {lens.matches.map(card => {
          const meta = MATCH_KIND_META[card.kind]
          const isInteractive =
            (card.kind === 'item' && card.itemNumber !== undefined)
            || (card.kind === 'signal' && Boolean(card.signalId))
            || (card.kind === 'session' && Boolean(card.focus || card.botId))
          const actionHint =
            card.kind === 'item' ? '查看事项 ›'
              : card.kind === 'signal' ? '查看态势 ›'
              : card.kind === 'session' ? (card.focus ? '切到 Mac ↗' : '查看 Bot ›')
              : '知识关联'
          const handleClick = () => {
            if (card.kind === 'item' && card.itemNumber !== undefined) {
              onOpenItem(card.itemNumber)
            } else if (card.kind === 'signal' && card.signalId) {
              onOpenSignal(card.signalId)
            } else if (card.kind === 'session') {
              onOpenSession(card)
            }
          }

          if (isInteractive) {
            return (
              <button
                key={card.id}
                type="button"
                className={`lens-match-card interactive kind-${card.kind}`}
                data-lens-match={card.id}
                data-lens-kind={card.kind}
                disabled={card.kind === 'session' && Boolean(card.focus) && (offline || privacy)}
                onClick={handleClick}
              >
                <div className="lens-card-top">
                  <span className={`lens-kind-badge tone-${meta.tone}`}>{meta.label}</span>
                  <span className="lens-reason-chip">{card.reason}</span>
                </div>
                <strong className="lens-card-title sensitive">{card.title}</strong>
                <div className="lens-card-foot">
                  <small className="lens-card-sub one-line sensitive">{card.subtitle ?? ''}</small>
                  <span className="lens-card-action">{actionHint}</span>
                </div>
              </button>
            )
          }

          return (
            <div
              key={card.id}
              className={`lens-match-card static kind-${card.kind}`}
              data-lens-match={card.id}
              data-lens-kind={card.kind}
            >
              <div className="lens-card-top">
                <span className={`lens-kind-badge tone-${meta.tone}`}>{meta.label}</span>
                <span className="lens-reason-chip">{card.reason}</span>
              </div>
              <strong className="lens-card-title sensitive">{card.title}</strong>
              <div className="lens-card-foot">
                <small className="lens-card-sub one-line sensitive">{card.subtitle ?? 'Orca Chrome 知识图谱'}</small>
                <span className="lens-card-action muted">{actionHint}</span>
              </div>
            </div>
          )
        })}
      </section>
    </div>
  )
})

export const StandbyLensFooter = React.memo(function StandbyLensFooter({
  paused,
  permissionMissing,
  permDismissed,
  onResume,
  onDismissPerm
}: {
  paused: boolean
  permissionMissing: boolean
  permDismissed: boolean
  onResume: () => void
  onDismissPerm: () => void
}) {
  if (!paused && (!permissionMissing || permDismissed)) return null
  return (
    <div className="lens-standby-footer">
      {paused && (
        <button
          type="button"
          className="lens-resume-bar"
          data-lens-resume="true"
          onClick={onResume}
        >
          <span className="lens-resume-copy">
            <i className="led idle" aria-hidden="true" />
            <span>第二大脑随动已暂停</span>
          </span>
          <span className="lens-resume-action">恢复随动</span>
        </button>
      )}
      {permissionMissing && !permDismissed && (
        <div className="lens-perm-banner" data-lens-permission-hint="true" role="status">
          <div className="lens-perm-copy">
            <strong>第二大脑权限提示</strong>
            <small>
              辅助功能尚未授权，飞书独立文档与窗口标题实时随动受限；可在「系统设置 → 隐私与安全性 → 辅助功能」勾选 <code>orca-deck-context-watcher</code>（Orca Chrome 无需权限）。
            </small>
          </div>
          <button
            type="button"
            className="btn-ghost lens-perm-dismiss"
            data-lens-perm-dismiss="true"
            onClick={onDismissPerm}
          >
            知道了
          </button>
        </div>
      )}
    </div>
  )
})
