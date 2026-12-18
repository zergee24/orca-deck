import type { OrchestrationGoal, WorkItemRecord, WorkItemsSummary, WorkItemTag } from './types.ts'

export const BEIJING_OFFSET_MS = 8 * 3_600_000
export const DAY_MS = 86_400_000
export const STALE_24H_MS = 24 * 3_600_000

export type BriefingPeriod = 'today' | 'yesterday' | 'week' | 'date'

export type BriefingWindow = {
  period: BriefingPeriod
  start: number
  end: number
  startDate: string
  endDate: string
  label: string
  dateLabel: string
}

export type WorkBriefing = {
  window: BriefingWindow
  completed: WorkItemRecord[]
  updatedOpen: WorkItemRecord[]
  carriedOver: WorkItemRecord[]
  orchestrations: OrchestrationGoal[]
}

const pad2 = (n: number) => String(n).padStart(2, '0')

export function formatBeijingDate(ts: number): string {
  const d = new Date(ts + BEIJING_OFFSET_MS)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

export function formatBeijingDateTime(ts: number): string {
  const d = new Date(ts + BEIJING_OFFSET_MS)
  return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
}

export function parseBeijingDate(dateStr: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim())
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const check = new Date(Date.UTC(year, month - 1, day))
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) return null
  return { year, month, day }
}

export function beijingDayRange(dateStr: string): { start: number; end: number; date: string } {
  const parsed = parseBeijingDate(dateStr)
  if (!parsed) throw new Error(`无效北京时间日期: ${dateStr}`)
  const start = Date.UTC(parsed.year, parsed.month - 1, parsed.day, 0, 0, 0, 0) - BEIJING_OFFSET_MS
  return {
    start,
    end: start + DAY_MS - 1,
    date: `${parsed.year}-${pad2(parsed.month)}-${pad2(parsed.day)}`
  }
}

export function isBeijingToday(ts: number | null | undefined, now = Date.now()): boolean {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return false
  const { start, end } = beijingDayRange(formatBeijingDate(now))
  return ts >= start && ts <= end
}

export function beijingPeriodRange(
  period: BriefingPeriod,
  now = Date.now(),
  customDate?: string
): BriefingWindow {
  const todayStr = formatBeijingDate(now)
  if (period === 'today') {
    const day = beijingDayRange(todayStr)
    return {
      period,
      start: day.start,
      end: day.end,
      startDate: day.date,
      endDate: day.date,
      label: '今天',
      dateLabel: day.date
    }
  }
  if (period === 'yesterday') {
    const yStr = formatBeijingDate(now - DAY_MS)
    const day = beijingDayRange(yStr)
    return {
      period,
      start: day.start,
      end: day.end,
      startDate: day.date,
      endDate: day.date,
      label: '昨天',
      dateLabel: day.date
    }
  }
  if (period === 'week') {
    const shifted = new Date(now + BEIJING_OFFSET_MS)
    const mondayOffset = (shifted.getUTCDay() + 6) % 7
    const mondayStr = formatBeijingDate(now - mondayOffset * DAY_MS)
    const start = beijingDayRange(mondayStr).start
    const end = beijingDayRange(todayStr).end
    return {
      period,
      start,
      end,
      startDate: mondayStr,
      endDate: todayStr,
      label: '本周',
      dateLabel: mondayStr === todayStr ? todayStr : `${mondayStr} ~ ${todayStr}`
    }
  }
  const targetStr = customDate && parseBeijingDate(customDate) ? customDate.trim() : todayStr
  const day = beijingDayRange(targetStr)
  return {
    period: 'date',
    start: day.start,
    end: day.end,
    startDate: day.date,
    endDate: day.date,
    label: '指定日期',
    dateLabel: day.date
  }
}

export function compareWorkItems(a: WorkItemRecord, b: WorkItemRecord): number {
  return (Number(b.pinned) - Number(a.pinned))
    || (b.updatedAt - a.updatedAt)
    || (b.number - a.number)
}

export function summarizeWorkItems(items: readonly WorkItemRecord[]): WorkItemsSummary {
  const byTag: Record<WorkItemTag, number> = {
    needs_confirm: 0,
    needs_decision: 0,
    blocked: 0,
    in_progress: 0,
    waiting_external: 0,
    unhandled: 0,
    dispatched: 0,
    needs_verify: 0,
    done_today: 0,
    done: 0
  }
  let openCount = 0
  let todayCompletedCount = 0
  for (const item of items) {
    if (item.isOpen) openCount++
    for (const tag of item.tags) {
      byTag[tag] = (byTag[tag] ?? 0) + 1
    }
    if (item.tags.includes('done_today')) todayCompletedCount++
  }
  return { openCount, todayCompletedCount, byTag }
}

export type WorkItemFilter = {
  tag?: WorkItemTag | 'all_open' | 'all'
  query?: string
}

export function filterWorkItems(items: readonly WorkItemRecord[], filter: WorkItemFilter): WorkItemRecord[] {
  const q = (filter.query ?? '').trim().toLowerCase()
  const tag = filter.tag ?? 'all_open'
  return items
    .filter(item => {
      if (tag === 'all_open') {
        if (!item.isOpen) return false
      } else if (tag !== 'all') {
        if (!item.tags.includes(tag)) return false
      }
      if (!q) return true
      const haystack = [
        `#${item.number}`,
        String(item.number),
        item.title,
        item.botName,
        item.stage,
        item.nextStep,
        item.doneMeans,
        item.description,
        item.chatTitle,
        ...item.executions.map(e => e.title)
      ].join('\n').toLowerCase()
      return haystack.includes(q)
    })
    .sort(compareWorkItems)
}

export function computeWorkBriefing(
  items: readonly WorkItemRecord[],
  orchestrations: readonly OrchestrationGoal[],
  period: BriefingPeriod,
  now = Date.now(),
  customDate?: string
): WorkBriefing {
  const window = beijingPeriodRange(period, now, customDate)
  const { start, end } = window

  const completed: WorkItemRecord[] = []
  const updatedOpen: WorkItemRecord[] = []
  const carriedOver: WorkItemRecord[] = []

  for (const item of items) {
    const closedAt = item.closedAt
    if (item.status === 'done' && closedAt !== null && closedAt >= start && closedAt <= end) {
      completed.push(item)
      continue
    }
    const openAtWindowEnd = item.isOpen || (item.status === 'done' && closedAt !== null && closedAt > end)
    if (openAtWindowEnd && item.updatedAt >= start && item.updatedAt <= end) {
      updatedOpen.push(item)
      continue
    }
    if (item.isOpen && item.updatedAt < start) {
      carriedOver.push(item)
    }
  }

  completed.sort((a, b) => ((b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt)) || (b.number - a.number))
  updatedOpen.sort(compareWorkItems)
  carriedOver.sort(compareWorkItems)

  const filteredOrch = orchestrations.filter(goal => {
    const inUpdated = goal.updatedAt >= start && goal.updatedAt <= end
    const inCreated = goal.createdAt >= start && goal.createdAt <= end
    if (period === 'today' || period === 'week') {
      const stillUnfinished = goal.completed < goal.total || goal.failedCount > 0 || goal.blockedCount > 0
      return inUpdated || inCreated || (goal.createdAt <= end && stillUnfinished)
    }
    return inUpdated || inCreated
  }).sort((a, b) =>
    (Number(b.failedCount + b.blockedCount > 0) - Number(a.failedCount + a.blockedCount > 0))
    || (Number(b.completed < b.total) - Number(a.completed < a.total))
    || (b.updatedAt - a.updatedAt)
  )

  return {
    window,
    completed,
    updatedOpen,
    carriedOver,
    orchestrations: filteredOrch
  }
}
