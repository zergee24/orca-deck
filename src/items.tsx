import { remote } from './relay.ts'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  computeWorkBriefing,
  formatBeijingDateTime,
  type BriefingPeriod
} from '../shared/briefing.ts'
import { computeQuestionFingerprint, makeBody } from '../shared/decision.ts'
import {
  deliveryText,
  eventKey,
  WORK_ITEM_BOARD_TAGS,
  WORK_ITEM_OPEN_TAGS,
  workItemTagMeta,
  type Detail,
  type OrchestrationGoal,
  type Snapshot,
  type WorkItemRecord,
  type WorkItemsMeta,
  type WorkItemsSummary,
  type WorkItemTag
} from '../shared/types.ts'
import { answers, editDraft, emptyDraft, pickDraft, store, stored, type Draft } from './state.ts'

export type WorkBoardScope = WorkItemTag | 'all_open'

export type WorkItemsApiFn = <T = any>(path: string, csrf?: string, body?: object, signal?: AbortSignal) => Promise<T>

function formatRelativeAge(now: number, at: number | null): string {
  if (at === null || at <= 0) return '—'
  const diff = Math.max(0, now - at)
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s`
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`
  return `${Math.floor(diff / 86_400_000)}d`
}

export function PinIcon({ pinned }: { pinned: boolean }) {
  return (
    <svg className="icon-pin" viewBox="0 0 18 18" width="15" height="15" fill="none" aria-hidden="true">
      <path
        d="M6.2 3.2h5.6l-.8 4.2 2.2 2.2v1.2H9.7v4l-.7 1-.7-1v-4H4.8V9.6L7 7.4l-.8-4.2Z"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinejoin="round"
        fill={pinned ? 'currentColor' : 'none'}
        fillOpacity={pinned ? '0.28' : undefined}
      />
    </svg>
  )
}

export function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg className={`icon-refresh ${spinning ? 'spinning' : ''}`} viewBox="0 0 18 18" width="15" height="15" fill="none" aria-hidden="true">
      <path d="M14.5 9a5.5 5.5 0 1 1-1.4-3.7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M13.5 2.8v2.8h-2.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function SearchIcon() {
  return (
    <svg className="icon-search" viewBox="0 0 18 18" width="14" height="14" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="4.8" stroke="currentColor" strokeWidth="1.5" />
      <path d="M11.6 11.6 15 15" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

export function BriefingIcon() {
  return (
    <svg className="icon-briefing" viewBox="0 0 18 18" width="15" height="15" fill="none" aria-hidden="true">
      <rect x="3" y="2.8" width="12" height="12.4" rx="2.2" stroke="currentColor" strokeWidth="1.45" />
      <path d="M6 6.5h6M6 9.3h6M6 12.1h3.8" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
    </svg>
  )
}

function primaryCardTone(item: WorkItemRecord): string {
  if (item.tags.includes('blocked')) return 'error'
  if (item.tags.includes('needs_decision') || item.tags.includes('needs_confirm')) return 'needs'
  if (item.tags.includes('in_progress')) return 'running'
  if (item.tags.includes('needs_verify')) return 'stall'
  if (item.tags.includes('waiting_external')) return 'waiting'
  if (item.tags.includes('dispatched')) return 'unread'
  if (item.tags.includes('done_today') || item.tags.includes('done')) return 'ok'
  return 'idle'
}

type BriefingSectionKey = 'all' | 'completed' | 'updatedOpen' | 'carriedOver' | 'orchestrations'

export const WorkItemsStage = React.memo(function WorkItemsStage({
  workItems,
  filteredItems,
  summary,
  meta,
  orchestrations,
  now,
  level,
  activeScope,
  query,
  briefingOpen,
  briefingPeriod,
  briefingDate,
  selectedNumber,
  offline,
  mobileLayout,
  filtersOpen,
  onEnterScope,
  onBackToOverview,
  onSelectItem,
  onTogglePin,
  onRefresh,
  onQueryChange,
  onClearQuery,
  onCloseFilters
}: {
  workItems: WorkItemRecord[]
  filteredItems: WorkItemRecord[]
  summary: WorkItemsSummary
  meta: WorkItemsMeta
  orchestrations: OrchestrationGoal[]
  now: number
  level: 'overview' | 'list'
  activeScope: WorkBoardScope
  query: string
  briefingOpen: boolean
  briefingPeriod: BriefingPeriod
  briefingDate: string
  selectedNumber: number | null
  offline: boolean
  mobileLayout: boolean
  filtersOpen: boolean
  onEnterScope: (scope: WorkBoardScope) => void
  onBackToOverview: () => void
  onSelectItem: (itemNumber: number) => void
  onTogglePin: (item: WorkItemRecord) => void
  onRefresh: () => void
  onQueryChange: (next: string) => void
  onClearQuery: () => void
  onCloseFilters: () => void
}) {
  const [briefingSection, setBriefingSection] = useState<BriefingSectionKey>('all')
  const briefingScrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setBriefingSection('all')
  }, [briefingOpen, briefingPeriod, briefingDate])

  const briefing = useMemo(
    () => computeWorkBriefing(workItems, orchestrations, briefingPeriod, now, briefingDate),
    [workItems, orchestrations, briefingPeriod, now, briefingDate]
  )

  const openOverviewCard = useMemo(() => {
    const openItems = workItems.filter(it => it.isOpen)
    const failedItems = openItems.filter(it => it.failedCount > 0 || it.blockedCount > 0).length
    const staleItems = openItems.filter(it => it.staleOver24h).length
    return {
      count: summary.openCount,
      failedItems,
      staleItems,
      previews: openItems.slice(0, 2)
    }
  }, [workItems, summary.openCount])

  const tagCards = useMemo(() => {
    return WORK_ITEM_OPEN_TAGS.map(tag => {
      const matched = workItems.filter(it => it.tags.includes(tag))
      const failedItems = matched.filter(it => it.failedCount > 0 || it.blockedCount > 0).length
      const staleItems = matched.filter(it => it.staleOver24h).length
      return {
        tag,
        meta: workItemTagMeta[tag],
        count: matched.length,
        failedItems,
        staleItems,
        previews: matched.slice(0, 2)
      }
    })
  }, [workItems])

  const toggleBriefingSection = (key: Exclude<BriefingSectionKey, 'all'>) => {
    setBriefingSection(prev => (prev === key ? 'all' : key))
    briefingScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }

  if (briefingOpen) {
    const showGroup = (key: Exclude<BriefingSectionKey, 'all'>) => briefingSection === 'all' || briefingSection === key
    return (
      <div className="work-stage briefing-mode" data-work-view="briefing">
        {meta.errors.length > 0 && (
          <div className="wi-error-banner" role="alert" data-work-errors="true">
            <i className="led needs" aria-hidden="true" />
            <span>部分数据源读取异常：{meta.errors.slice(0, 2).join('；')}</span>
          </div>
        )}

        <div className="wi-briefing-kpis" role="group" aria-label="简报分组筛选">
          <button
            type="button"
            className={`wi-bkpi tone-ok ${briefingSection === 'completed' ? 'active' : ''}`}
            data-briefing-kpi="completed"
            aria-pressed={briefingSection === 'completed'}
            onClick={() => toggleBriefingSection('completed')}
          >
            <span className="eyebrow">已完成</span>
            <b data-briefing-count="completed">{briefing.completed.length}</b>
          </button>
          <button
            type="button"
            className={`wi-bkpi tone-running ${briefingSection === 'updatedOpen' ? 'active' : ''}`}
            data-briefing-kpi="updatedOpen"
            aria-pressed={briefingSection === 'updatedOpen'}
            onClick={() => toggleBriefingSection('updatedOpen')}
          >
            <span className="eyebrow">更新仍未结</span>
            <b data-briefing-count="updatedOpen">{briefing.updatedOpen.length}</b>
          </button>
          <button
            type="button"
            className={`wi-bkpi tone-needs ${briefingSection === 'carriedOver' ? 'active' : ''}`}
            data-briefing-kpi="carriedOver"
            aria-pressed={briefingSection === 'carriedOver'}
            onClick={() => toggleBriefingSection('carriedOver')}
          >
            <span className="eyebrow">此前遗留</span>
            <b data-briefing-count="carriedOver">{briefing.carriedOver.length}</b>
          </button>
          <button
            type="button"
            className={`wi-bkpi tone-unread ${briefingSection === 'orchestrations' ? 'active' : ''}`}
            data-briefing-kpi="orchestrations"
            aria-pressed={briefingSection === 'orchestrations'}
            onClick={() => toggleBriefingSection('orchestrations')}
          >
            <span className="eyebrow">编排目标</span>
            <b data-briefing-count="orchestrations">{briefing.orchestrations.length}</b>
          </button>
        </div>

        <div className="wi-briefing-scroll" ref={briefingScrollRef}>
          {showGroup('completed') && (
            <BriefingItemGroup
              id="completed"
              eyebrow={`COMPLETED · 已完成（${briefing.window.dateLabel}）`}
              emptyText="该时间窗内暂无已结项事项"
              items={briefing.completed}
              selectedNumber={selectedNumber}
              now={now}
              showClosedTime
              onSelectItem={onSelectItem}
            />
          )}
          {showGroup('updatedOpen') && (
            <BriefingItemGroup
              id="updatedOpen"
              eyebrow="UPDATED · 更新后仍未结"
              emptyText="该时间窗内暂无更新后仍未结事项"
              items={briefing.updatedOpen}
              selectedNumber={selectedNumber}
              now={now}
              onSelectItem={onSelectItem}
            />
          )}
          {showGroup('carriedOver') && (
            <BriefingItemGroup
              id="carriedOver"
              eyebrow="CARRIED OVER · 此前遗留"
              emptyText="当前无更早遗留未结事项"
              items={briefing.carriedOver}
              selectedNumber={selectedNumber}
              now={now}
              onSelectItem={onSelectItem}
            />
          )}
          {showGroup('orchestrations') && (
            <section className="wi-bgroup" data-briefing-group="orchestrations">
              <div className="wi-bgroup-head">
                <span className="eyebrow">ORCHESTRATIONS · 编排目标</span>
                <span className="wi-bgroup-count">{briefing.orchestrations.length}</span>
              </div>
              {briefing.orchestrations.length === 0 ? (
                <div className="wi-bgroup-empty">该时间窗内暂无编排目标记录</div>
              ) : (
                <div className="wi-blist">
                  {briefing.orchestrations.map(goal => {
                    const pct = goal.total > 0 ? Math.round((goal.completed / goal.total) * 100) : 0
                    const hasRisk = goal.failedCount > 0 || goal.blockedCount > 0
                    return (
                      <button
                        key={goal.id}
                        type="button"
                        className={`wi-orch-row ${hasRisk ? 'has-risk' : ''} ${goal.linkedItemNumber !== null && selectedNumber === goal.linkedItemNumber ? 'selected' : ''}`}
                        aria-pressed={goal.linkedItemNumber !== null && selectedNumber === goal.linkedItemNumber}
                        disabled={goal.linkedItemNumber === null}
                        onClick={() => { if (goal.linkedItemNumber !== null) onSelectItem(goal.linkedItemNumber) }}
                      >
                        <div className="wi-orch-main">
                          <strong className="sensitive">{goal.objective}</strong>
                          <div className="wi-orch-meta">
                            <span className="mono-inline">进度 {goal.completed}/{goal.total}</span>
                            {goal.runningCount > 0 && <span className="wi-mini-badge running">运行 {goal.runningCount}</span>}
                            {goal.failedCount > 0 && <span className="wi-mini-badge error">失败 {goal.failedCount}</span>}
                            {goal.blockedCount > 0 && <span className="wi-mini-badge stall">阻塞 {goal.blockedCount}</span>}
                            {goal.linkedItemNumber !== null && (
                              <span className="wi-orch-link sensitive">关联 #{goal.linkedItemNumber} ›</span>
                            )}
                          </div>
                        </div>
                        <div className="wi-orch-prog">
                          <span className="mono-inline">{pct}%</span>
                          <div className="wi-prog-track" aria-hidden="true">
                            <i className={hasRisk ? 'error' : pct >= 100 ? 'ok' : 'running'} style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    )
  }

  if (level === 'overview') {
    const allLit = openOverviewCard.count > 0
    return (
      <div className="work-stage overview-mode" data-work-view="overview">
        <section className="wi-status-grid" aria-label="工作事项状态总览">
          <button
            type="button"
            className={`wi-status-card wi-status-card-all ${allLit ? 'lit tone-all' : 'dim'}`}
            data-status-card="all_open"
            data-enter-all-open="true"
            data-status-count={openOverviewCard.count}
            onClick={() => onEnterScope('all_open')}
          >
            <span className="wi-sc-head">
              <span className="wi-sc-label">
                <i className={`led ${allLit ? 'all-open' : 'idle'}`} aria-hidden="true" />
                <span>全部未结</span>
              </span>
              <span className="wi-sc-badges">
                {openOverviewCard.failedItems > 0 && <span className="wi-mini-badge error">异常 {openOverviewCard.failedItems}</span>}
                {openOverviewCard.staleItems > 0 && <span className="wi-mini-badge stall">&gt;24h · {openOverviewCard.staleItems}</span>}
              </span>
            </span>
            <span className="wi-sc-count-row">
              <strong className="wi-sc-count" data-work-open-count={openOverviewCard.count}>{openOverviewCard.count}</strong>
              <span className="wi-sc-unit">{allLit ? '项 · 去重 ›' : '项'}</span>
            </span>
            <span className="wi-sc-previews">
              {openOverviewCard.previews.length > 0 ? (
                openOverviewCard.previews.map(prev => (
                  <span key={prev.uid} className="wi-sc-preview-line sensitive">
                    {prev.pinned && <span className="wi-pin-dot" aria-label="已置顶">★</span>}
                    <span className="wi-sc-num">#{prev.number}</span>
                    <span className="wi-sc-title">{prev.title}</span>
                  </span>
                ))
              ) : (
                <span className="wi-sc-empty">当前无未结工作事项</span>
              )}
            </span>
          </button>

          {tagCards.map(card => {
            const lit = card.count > 0
            return (
              <button
                key={card.tag}
                type="button"
                className={`wi-status-card ${lit ? `lit tone-${card.meta.tone}` : 'dim'}`}
                data-status-card={card.tag}
                data-status-count={card.count}
                onClick={() => onEnterScope(card.tag)}
              >
                <span className="wi-sc-head">
                  <span className="wi-sc-label">
                    <i className={`led ${lit ? card.meta.tone : 'idle'}`} aria-hidden="true" />
                    <span>{card.meta.label}</span>
                  </span>
                  <span className="wi-sc-badges">
                    {card.failedItems > 0 && <span className="wi-mini-badge error">异常 {card.failedItems}</span>}
                    {card.staleItems > 0 && <span className="wi-mini-badge stall">&gt;24h · {card.staleItems}</span>}
                  </span>
                </span>
                <span className="wi-sc-count-row">
                  <strong className="wi-sc-count">{card.count}</strong>
                  <span className="wi-sc-unit">{card.count > 0 ? '项 ›' : '项'}</span>
                </span>
                <span className="wi-sc-previews">
                  {card.previews.length > 0 ? (
                    card.previews.map(prev => (
                      <span key={prev.uid} className="wi-sc-preview-line sensitive">
                        {prev.pinned && <span className="wi-pin-dot" aria-label="已置顶">★</span>}
                        <span className="wi-sc-num">#{prev.number}</span>
                        <span className="wi-sc-title">{prev.title}</span>
                      </span>
                    ))
                  ) : (
                    <span className="wi-sc-empty">当前无此状态事项</span>
                  )}
                </span>
              </button>
            )
          })}
        </section>
      </div>
    )
  }

  const scopeLabel = activeScope === 'all_open' ? '全部未结' : workItemTagMeta[activeScope].label

  const tagRail = (
    <div className="wi-tag-rail" role="tablist" aria-label="快捷切换事项状态">
      <button
        type="button"
        role="tab"
        className={`wi-rail-pill ${activeScope === 'all_open' ? 'active' : ''}`}
        aria-selected={activeScope === 'all_open'}
        data-rail-tag="all_open"
        onClick={() => onEnterScope('all_open')}
      >
        <span>全部未结</span>
        <b>{summary.openCount}</b>
      </button>
      {WORK_ITEM_BOARD_TAGS.map(tag => {
        const count = summary.byTag[tag] ?? 0
        const info = workItemTagMeta[tag]
        return (
          <button
            key={tag}
            type="button"
            role="tab"
            className={`wi-rail-pill ${activeScope === tag ? 'active' : ''} ${count === 0 ? 'zero' : `tone-${info.tone}`}`}
            aria-selected={activeScope === tag}
            data-rail-tag={tag}
            onClick={() => onEnterScope(tag)}
          >
            <i className={`led ${count > 0 ? info.tone : 'idle'}`} aria-hidden="true" />
            <span>{info.short}</span>
            <b>{count}</b>
          </button>
        )
      })}
    </div>
  )

  return (
    <div className="work-stage list-mode" data-work-view="list">
      {mobileLayout ? (
        <div
          id="wi-mobile-filter-drawer"
          className={`wi-filter-drawer ${filtersOpen ? 'open' : ''}`}
          data-work-filters-drawer="true"
          data-open={filtersOpen ? 'true' : 'false'}
          hidden={!filtersOpen}
          aria-hidden={!filtersOpen}
        >
          <div className="wi-filter-drawer-inner">
            <label className="wi-search-box wi-drawer-search" aria-label="关键词搜索工作事项">
              <SearchIcon />
              <input
                type="search"
                value={query}
                placeholder="搜索事项 / Bot…"
                data-work-search="true"
                onChange={event => onQueryChange(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') onCloseFilters()
                }}
              />
              {query && (
                <button
                  type="button"
                  className="btn-ghost wi-search-clear"
                  aria-label="清除搜索"
                  onClick={onClearQuery}
                >
                  ✕
                </button>
              )}
            </label>
            {tagRail}
          </div>
        </div>
      ) : tagRail}

      <div className="wi-card-scroll">
        {filteredItems.length === 0 ? (
          <div className="wi-empty-state">
            <p>{query.trim() ? `未找到匹配「${query.trim()}」的工作事项` : `「${scopeLabel}」当前暂无事项`}</p>
            <div className="wi-empty-actions">
              {query.trim() && <button type="button" className="btn-secondary" onClick={onClearQuery}>清除搜索</button>}
              <button type="button" className="btn-secondary" disabled={offline} onClick={onRefresh}>重新刷新</button>
              <button type="button" className="btn-secondary" onClick={onBackToOverview}>返回状态看板</button>
            </div>
          </div>
        ) : (
          <div className="wi-card-grid">
            {filteredItems.map(entry => {
              const tone = primaryCardTone(entry)
              const isSelected = selectedNumber === entry.number
              return (
                <article
                  key={entry.uid}
                  className={`wi-item-card tone-${tone} ${isSelected ? 'selected' : ''} ${entry.pinned ? 'pinned' : ''}`}
                  data-work-item-number={entry.number}
                  data-pinned={entry.pinned ? 'true' : 'false'}
                >
                  <div className="wi-card-top" onClick={() => onSelectItem(entry.number)}>
                    <div className="wi-card-ident">
                      <span className="wi-num mono-inline">#{entry.number}</span>
                      <span className="wi-bot-badge sensitive">{entry.botName}</span>
                      {entry.staleOver24h && <span className="wi-mini-badge stall" data-stale-badge="true">&gt;24h 未更新</span>}
                    </div>
                    <button
                      type="button"
                      className={`btn-ghost wi-pin-btn ${entry.pinned ? 'pinned' : ''}`}
                      aria-label={entry.pinned ? `取消置顶 #${entry.number}` : `置顶 #${entry.number}`}
                      aria-pressed={entry.pinned}
                      disabled={offline}
                      onClick={event => {
                        event.stopPropagation()
                        onTogglePin(entry)
                      }}
                    >
                      <PinIcon pinned={entry.pinned} />
                    </button>
                  </div>
                  <button
                    type="button"
                    className="wi-card-body-btn"
                    aria-pressed={isSelected}
                    onClick={() => onSelectItem(entry.number)}
                  >
                    <strong className="wi-item-title sensitive">{entry.title}</strong>
                    <div className="wi-card-tags">
                      {entry.tags.map(tag => (
                        <span key={tag} className={`wi-tag-chip tone-${workItemTagMeta[tag].tone}`}>
                          {workItemTagMeta[tag].label}
                        </span>
                      ))}
                    </div>
                    <div className="wi-card-progress">
                      <span className="wi-stage-text">{entry.stage}</span>
                      <span className="wi-next-text sensitive">{entry.nextStep}</span>
                    </div>
                    <div className="wi-card-foot">
                      <div className="wi-exec-summary">
                        {entry.stepProgress && (
                          <span className="wi-mini-badge neutral">
                            步骤 {entry.stepProgress.completed}/{entry.stepProgress.total}
                          </span>
                        )}
                        {entry.executions.length > 0 && (
                          <span className="wi-mini-badge neutral">
                            {entry.executions.length} 次执行
                          </span>
                        )}
                        {entry.failedCount > 0 && (
                          <span className="wi-mini-badge error">失败 {entry.failedCount}</span>
                        )}
                        {entry.blockedCount > 0 && (
                          <span className="wi-mini-badge stall">阻塞 {entry.blockedCount}</span>
                        )}
                      </div>
                      <small className="wi-time mono-inline">
                        {formatRelativeAge(now, entry.updatedAt)} 前
                      </small>
                    </div>
                  </button>
                </article>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
})

function BriefingItemGroup({
  id,
  eyebrow,
  emptyText,
  items,
  selectedNumber,
  now,
  showClosedTime,
  onSelectItem
}: {
  id: string
  eyebrow: string
  emptyText: string
  items: WorkItemRecord[]
  selectedNumber: number | null
  now: number
  showClosedTime?: boolean
  onSelectItem: (itemNumber: number) => void
}) {
  return (
    <section className="wi-bgroup" data-briefing-group={id}>
      <div className="wi-bgroup-head">
        <span className="eyebrow">{eyebrow}</span>
        <span className="wi-bgroup-count">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <div className="wi-bgroup-empty">{emptyText}</div>
      ) : (
        <div className="wi-blist">
          {items.map(entry => (
            <button
              key={entry.uid}
              type="button"
              className={`wi-brow ${selectedNumber === entry.number ? 'selected' : ''}`}
              aria-pressed={selectedNumber === entry.number}
              data-briefing-item={entry.number}
              onClick={() => onSelectItem(entry.number)}
            >
              <div className="wi-brow-main">
                <div className="wi-brow-title-row">
                  <span className="wi-num mono-inline">#{entry.number}</span>
                  <strong className="sensitive">{entry.title}</strong>
                </div>
                <div className="wi-brow-meta">
                  <span className="sensitive">{entry.botName}</span>
                  <span>·</span>
                  <span>{entry.stage}</span>
                  {entry.failedCount > 0 && <span className="wi-mini-badge error">失败 {entry.failedCount}</span>}
                  {entry.staleOver24h && <span className="wi-mini-badge stall">&gt;24h</span>}
                </div>
              </div>
              <div className="wi-brow-right">
                <small className="mono-inline">
                  {showClosedTime && entry.closedAt
                    ? formatBeijingDateTime(entry.closedAt)
                    : `${formatRelativeAge(now, entry.updatedAt)} 前`}
                </small>
                <span className="row-chev" aria-hidden="true">›</span>
              </div>
            </button>
          ))}
        </div>
      )}
    </section>
  )
}

export const WorkItemInspector = React.memo(function WorkItemInspector({
  workItem,
  snapshot,
  csrf,
  offline,
  privacy,
  focusTarget,
  onFocusMac,
  onTogglePin,
  accept,
  flash,
  pauseReturn,
  scrollRef,
  apiCall
}: {
  workItem?: WorkItemRecord
  snapshot?: Snapshot
  csrf: string
  offline: boolean
  privacy: boolean
  focusTarget?: string
  onFocusMac: () => void
  onTogglePin: (item: WorkItemRecord) => void
  accept: (state: Snapshot) => void
  flash: (message: string) => void
  pauseReturn: (paused: boolean) => void
  scrollRef: React.RefObject<HTMLDivElement | null>
  apiCall: WorkItemsApiFn
}) {
  const number = workItem?.number ?? 0
  const [detail, setDetail] = useState<Detail>()
  const [loading, setLoading] = useState(false)
  const [issue, setIssue] = useState('')
  const [conflictNotice, setConflictNotice] = useState('')
  const [preservedDraftNote, setPreservedDraftNote] = useState('')
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [review, setReview] = useState(false)
  const [pending, setPending] = useState(false)
  const [retry, setRetry] = useState(0)
  const [fence, setFence] = useState(() => stored<Record<string, boolean>>('deck:pending', {}))
  const [composing, setComposing] = useState(false)
  const compose = useRef(false)
  const reviewRef = useRef<HTMLDivElement>(null)

  const currentKey = workItem ? eventKey(workItem) : undefined
  const detailMatches = Boolean(detail && workItem && detail.uid === workItem.uid)
  const shown = detailMatches ? detail : undefined
  const delivery = snapshot?.deliveries.find(d => currentKey === eventKey(d))

  useEffect(() => {
    setReview(false)
    setIssue('')
    setDetail(undefined)
    if (!workItem) return
    setLoading(true)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    apiCall<Detail>(`items/${workItem.number}`, undefined, undefined, controller.signal)
      .then(current => {
        setDetail(current)
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          setIssue(error instanceof Error ? error.message : '事项详情暂不可用')
        }
      })
      .finally(() => {
        clearTimeout(timer)
        setLoading(false)
      })
    return () => { controller.abort(); clearTimeout(timer) }
  }, [workItem?.number, workItem?.version, workItem?.lastEventId, retry, apiCall])

  useEffect(() => {
    setDrafts([])
    setConflictNotice('')
    setPreservedDraftNote('')
  }, [workItem?.number])

  useEffect(() => {
    if (review) reviewRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [review])

  const setDraft = (index: number, draft: Draft) => {
    setReview(false)
    setDrafts(old => Object.assign([...old], { [index]: draft }))
  }

  const isNeedsYou = Boolean(shown && shown.status === 'needs-you')
  const resultAnswers = shown && isNeedsYou ? answers(shown, drafts) : []
  const preview = shown && isNeedsYou ? makeBody(shown, resultAnswers) : null
  const locked = pending || (!!currentKey && !!fence[currentKey] && !delivery) || (!!delivery && delivery.state !== 'failed')
  const editing = isNeedsYou && !locked && (composing || drafts.some(d => d.picks.length || d.text.length))
  const holdReturn = pending || delivery?.state === 'sending' || (review && !!preview && !locked) || editing

  useLayoutEffect(() => {
    pauseReturn(holdReturn)
    return () => pauseReturn(false)
  }, [holdReturn, pauseReturn])

  async function send() {
    if (!shown || !isNeedsYou || !preview || !review || !currentKey || locked || compose.current || offline) return
    setPending(true)
    setIssue('')
    setConflictNotice('')
    const mark = { ...stored<Record<string, boolean>>('deck:pending', {}), [currentKey]: true }
    store('deck:pending', mark)
    setFence(mark)
    const fp = shown.questionFingerprint ?? computeQuestionFingerprint(shown)
    try {
      const outcome = await apiCall(`items/${number}/decide`, csrf, {
        version: shown.version,
        expectedVersion: shown.version,
        lastEventId: shown.lastEventId,
        questionEvent: shown.questionEvent,
        questionFingerprint: fp,
        answers: resultAnswers
      })
      const result = outcome.delivery
      flash(deliveryText[result.state as keyof typeof deliveryText])
      if (result.state === 'failed') {
        delete mark[currentKey]
        store('deck:pending', mark)
        setFence(mark)
        setIssue('投递被拒绝，可核对后重新确认')
      }
    } catch (error: any) {
      const status = typeof error?.status === 'number' ? error.status : 0
      if (status > 0 && status < 500) {
        delete mark[currentKey]
        store('deck:pending', mark)
        setFence(mark)
        if (error.data?.snapshot) accept(error.data.snapshot)
        if (status === 409) {
          const msg = error.data?.message || error.message || '事项问题已更新或已处理，已拦截旧答复，请核对最新内容'
          const draftTexts = drafts.map(d => d.text.trim()).filter(Boolean)
          if (draftTexts.length) setPreservedDraftNote(draftTexts.join(' / '))
          setConflictNotice(msg)
          flash(msg)
          if (error.data?.latest) {
            setDetail(error.data.latest)
          } else {
            setRetry(v => v + 1)
          }
        } else {
          setIssue(error.message || '提交失败')
        }
      } else {
        setIssue('回执未知 · 请到 Mac 核对')
      }
    } finally {
      setReview(false)
      setPending(false)
    }
  }

  if (!workItem) {
    return (
      <div className="inspector-scroll" ref={scrollRef}>
        <p className="muted empty-hint">该事项已不在当前快照中</p>
      </div>
    )
  }

  const showSticky = Boolean(isNeedsYou && shown && !locked)
  const doneMeans = shown?.doneMeans || workItem.doneMeans
  const description = shown?.description || workItem.description
  const waitText = shown?.waitText || ''
  const links = (shown?.links ?? workItem.links).filter(l => l.kind !== 'dispatch')

  return (
    <div className="item-pane work-item-inspector">
      <div className="inspector-scroll" ref={scrollRef}>
        <div className="inspector-view">
          <div className="wi-insp-meta-row">
            <p className="item-meta sensitive">
              事项 #{workItem.number} · v{shown?.version ?? workItem.version} · {workItem.botName}
              {workItem.chatTitle ? ` · ${workItem.chatTitle}` : ''}
            </p>
            <button
              type="button"
              className={`btn-secondary wi-insp-pin ${workItem.pinned ? 'pinned' : ''}`}
              aria-pressed={workItem.pinned}
              disabled={offline}
              onClick={() => onTogglePin(workItem)}
            >
              <PinIcon pinned={workItem.pinned} />
              <span>{workItem.pinned ? '已置顶' : '置顶'}</span>
            </button>
          </div>

          <div className="wi-card-tags">
            {workItem.tags.map(tag => (
              <span key={tag} className={`wi-tag-chip tone-${workItemTagMeta[tag].tone}`}>
                {workItemTagMeta[tag].label}
              </span>
            ))}
            {workItem.staleOver24h && <span className="wi-mini-badge stall">&gt;24h 未更新</span>}
          </div>

          {conflictNotice && (
            <div className="wi-conflict-banner" role="alert" data-conflict-banner="true">
              <div className="wi-conflict-head">
                <i className="led needs" aria-hidden="true" />
                <strong>已拦截旧答复（问题已变更）</strong>
              </div>
              <p>{conflictNotice}</p>
              {preservedDraftNote && (
                <small className="sensitive">保留的草稿文字：{preservedDraftNote}</small>
              )}
            </div>
          )}

          {(pending || delivery || (isNeedsYou && locked)) && (
            <div className="status-banner" role="status">
              <i className={`led ${pending || delivery?.state === 'sending' ? 'needs' : delivery?.state === 'processed' ? 'ok' : delivery?.state === 'failed' ? 'error' : 'waiting'}`} />
              <span>{pending ? '发送中' : delivery ? deliveryText[delivery.state] : '回执未知 · 请到 Mac 核对'}</span>
            </div>
          )}

          {issue && (
            <div className="wi-issue-wrap">
              <p className="issue-alert" role="alert">{issue}</p>
              <button type="button" className="btn-secondary" onClick={() => setRetry(v => v + 1)}>重新读取详情</button>
            </div>
          )}

          {isNeedsYou && shown && (
            <section className="wi-decision-section" data-work-decision="true">
              <div className="wi-sec-head">
                <span className="eyebrow">DECISION · 待你拍板</span>
                <span className="mono-inline">v{shown.version}</span>
              </div>
              {shown.context && <div className="surface-block original sensitive">{shown.context}</div>}
              {!shown.answerable && (
                <p className="muted empty-hint">
                  {snapshot?.mode === 'browser' ? '当前视图无法确认题目结构，请切到 Orca 主窗口回答。' : '平板无法确认题目结构，请在 Mac 回答。'}
                </p>
              )}
              {(shown.asks.length ? shown.asks : [{ text: shown.question, options: [], multi: false }]).map((ask, index) => {
                const draft = drafts[index] ?? emptyDraft
                const hasCustom = draft.custom && draft.text.trim().length > 0
                return (
                  <section className="question" key={`${shown.questionEvent}-${index}`}>
                    <div className="question-head">
                      <h2 className="sensitive">{shown.asks.length > 1 && `${index + 1}. `}{ask.text}</h2>
                      <span className="question-mode">{ask.options.length ? (ask.multi ? '多选' : '单选') : '文字答复'}</span>
                    </div>
                    {ask.options.length > 0 && (
                      <div className={`option-list ${hasCustom ? 'superseded' : ''}`}>
                        {ask.options.map((option, optionIndex) => {
                          const active = draft.picks.includes(optionIndex)
                          return (
                            <button
                              key={optionIndex}
                              type="button"
                              className="option"
                              aria-pressed={active}
                              disabled={locked || !shown.answerable}
                              onClick={() => setDraft(index, pickDraft(draft, optionIndex, ask.multi))}
                            >
                              <span className={`opt-indicator ${ask.multi ? 'check' : 'radio'} ${active ? 'on' : ''}`} aria-hidden="true" />
                              <span className="opt-copy">
                                <strong className="sensitive">{option.label}</strong>
                                {option.detail && <small className="sensitive">{option.detail}</small>}
                              </span>
                              {option.recommended && <span className="recommend">推荐</span>}
                            </button>
                          )
                        })}
                      </div>
                    )}
                    <label className={`custom ${hasCustom ? 'active' : ''}`}>
                      <span className="custom-head">
                        <span>自定义答复</span>
                        {ask.options.length > 0 && <small className="custom-hint">填写后将替代上方预设选项</small>}
                      </span>
                      <textarea
                        value={draft.text}
                        maxLength={2500}
                        placeholder={ask.options.length > 0 ? '或直接输入补充说明…' : '输入答复内容…'}
                        disabled={locked || !shown.answerable}
                        onCompositionStart={() => { compose.current = true; setComposing(true) }}
                        onCompositionEnd={event => {
                          compose.current = false
                          setComposing(false)
                          setDraft(index, editDraft(event.currentTarget.value))
                        }}
                        onChange={event => setDraft(index, editDraft(event.currentTarget.value))}
                      />
                    </label>
                  </section>
                )
              })}
              {review && preview && !locked && (
                <div className="review" ref={reviewRef}>
                  <div className="review-head">
                    <span className="eyebrow">REVIEW · 发送前核对</span>
                    <h2 className="sensitive">发送给 {shown.owner} · #{number}</h2>
                  </div>
                  <pre className="sensitive">{preview}</pre>
                </div>
              )}
            </section>
          )}

          <section className="wi-insp-card">
            <span className="eyebrow">STAGE &amp; NEXT · 阶段与下一步</span>
            <div className="wi-insp-kv">
              <strong>{workItem.stage}</strong>
              <p className="sensitive">{waitText || workItem.nextStep}</p>
            </div>
            {workItem.stepProgress && (
              <div className="wi-insp-prog">
                <div className="wi-insp-prog-head">
                  <small>步骤进度</small>
                  <strong className="mono-inline">{workItem.stepProgress.completed}/{workItem.stepProgress.total}</strong>
                </div>
                <div className="wi-prog-track" aria-hidden="true">
                  <i
                    className={workItem.failedCount > 0 ? 'error' : workItem.stepProgress.completed >= workItem.stepProgress.total ? 'ok' : 'running'}
                    style={{ width: `${workItem.stepProgress.total > 0 ? Math.round((workItem.stepProgress.completed / workItem.stepProgress.total) * 100) : 0}%` }}
                  />
                </div>
              </div>
            )}
          </section>

          {doneMeans && (
            <section className="wi-insp-card">
              <span className="eyebrow">DONE MEANS · 完成标准</span>
              <p className="wi-insp-copy sensitive">{doneMeans}</p>
            </section>
          )}

          {description && (
            <section className="wi-insp-card">
              <span className="eyebrow">BACKGROUND · 背景与影响范围</span>
              <p className="wi-insp-copy sensitive">{description}</p>
            </section>
          )}

          <section className="wi-insp-card">
            <div className="wi-sec-head">
              <span className="eyebrow">EXECUTIONS · 关联执行记录</span>
              <span className="mono-inline">{workItem.executions.length}</span>
            </div>
            {workItem.executions.length === 0 ? (
              <p className="muted">暂无关联执行记录</p>
            ) : (
              <div className="wi-exec-list">
                {workItem.executions.map(exec => {
                  const tone = exec.failed ? 'error' : exec.blocked ? 'stall' : exec.active ? 'running' : exec.completed ? 'ok' : 'idle'
                  return (
                    <div key={exec.id} className={`wi-exec-row tone-${tone}`}>
                      <i className={`led ${tone}`} aria-hidden="true" />
                      <div className="wi-exec-body">
                        <strong className="sensitive">{exec.title}</strong>
                        <small>
                          <span>{exec.state}</span>
                          {exec.agent && <span> · {exec.agent}</span>}
                          {exec.updatedAt && <span> · {formatBeijingDateTime(exec.updatedAt)}</span>}
                        </small>
                        {exec.summary && <small className="wi-exec-summary-text sensitive">{exec.summary}</small>}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>

          {links.length > 0 && (
            <section className="wi-insp-card">
              <span className="eyebrow">LINKS · 关联链接</span>
              <div className="wi-link-list">
                {links.map((link, idx) => (
                  <div key={`${link.kind}-${link.ref}-${idx}`} className="wi-link-row sensitive">
                    <span className="wi-mini-badge neutral">{link.kind}</span>
                    <span className="wi-link-ref">{link.title || link.ref}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {loading && !shown && <p className="muted empty-hint">正在读取完整事项详情…</p>}

          {shown?.events && shown.events.length > 0 && (
            <section className="wi-insp-card">
              <span className="eyebrow">TIMELINE · 最近动态</span>
              <ol className="wi-event-list">
                {shown.events.slice(0, 6).map((ev, idx) => (
                  <li key={`${ev.id}-${idx}`} className="wi-event-item">
                    <span className="mono-inline wi-ev-id">{ev.id || ev.kind}</span>
                    <span className="wi-ev-text sensitive">{ev.text || ev.kind}</span>
                    {ev.at && <small className="mono-inline">{formatBeijingDateTime(ev.at)}</small>}
                  </li>
                ))}
              </ol>
            </section>
          )}
        </div>
      </div>

      {showSticky && shown && (
        <div className="inspector-sticky">
          {!shown.answerable ? remote ? null : (
            <button
              type="button"
              className="primary amber sticky-main"
              disabled={!focusTarget || offline || privacy}
              onClick={onFocusMac}
            >
              到 Mac 确认 ↗
            </button>
          ) : review && preview ? (
            <div className="sticky-pair">
              <button type="button" className="btn-secondary" onClick={() => setReview(false)}>返回编辑</button>
              <button type="button" className="primary amber sticky-main" disabled={offline || composing} onClick={() => void send()}>确认转交 Bot</button>
            </div>
          ) : (
            <button
              type="button"
              className="primary amber sticky-main"
              disabled={!preview || offline || composing}
              onClick={() => setReview(true)}
            >
              核对发送正文
            </button>
          )}
        </div>
      )}
    </div>
  )
})
