import { createHash } from 'node:crypto'
import { toolActionLabel } from '../shared/activity.ts'
import { computeQuestionFingerprint } from '../shared/decision.ts'
import type { Ask, Automation, Detail, Item, ItemEventSummary, Light, Option, Quota, QuotaBucket, Session, Window, WorkItemLink } from '../shared/types.ts'
import { compareSessions, STALL_THRESHOLD_MS } from '../shared/types.ts'
export { STALL_THRESHOLD_MS, toolActionLabel }

export function rows(value: unknown): any[] {
  if (!Array.isArray(value) || value.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('CLI 集合结构变化')
  return value
}
const str = (value: unknown) => typeof value === 'string' ? value : ''
const num = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
export const objectId = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length < 512 && !/^[-\s]|[\x00-\x1f\x7f]/u.test(value)
export const rawChat = (value: unknown) => {
  const id = str(value).replace(/^chat:/, '').replace(/^orca_session_id:/, '')
  return uuid.test(id) ? id : ''
}
export type Target = { kind: 'chat'; id: string; bot: string } | { kind: 'worktree' | 'terminal'; id: string }

export function targetArgs(target: Target) {
  if (!objectId(target.id)) throw new Error('无效聚焦目标')
  switch (target.kind) {
    case 'chat':
      if (!rawChat(target.id) || !objectId(target.bot)) throw new Error('无效聊天目标')
      return ['bot', 'chats', 'open', rawChat(target.id), '--bot', target.bot, '--focus']
    case 'worktree':
      if (!/^[\da-f-]{36}::\//i.test(target.id)) throw new Error('工作树不可切换')
      return ['worktree', 'activate', '--worktree', 'id:' + target.id]
    case 'terminal':
      if (!/^term_[\w-]+$/.test(target.id)) throw new Error('无效终端目标')
      return ['terminal', 'switch', '--terminal', target.id]
  }
}

export function register(targets: Map<string, Target>, target: Target) {
  try { targetArgs(target) } catch { return undefined }
  const key = createHash('sha256').update(JSON.stringify(target)).digest('base64url')
  targets.set(key, target)
  return key
}

export function itemFrom(row: any, targets?: Map<string, Target>): Item {
  const botId = str(row.owner?.botId), owner = str(row.owner?.name), chatId = rawChat(row.chat?.id)
  if (!botId || !objectId(owner) || !str(row.uid) || !Number.isSafeInteger(row.number)
      || !Number.isSafeInteger(row.version) || !str(row.lastEventId) || !str(row.status)) throw new Error('CLI 事项结构变化')
  return {
    uid: row.uid, number: row.number, botId, owner, chatId,
    title: str(row.title), status: row.status.replaceAll('_', '-'),
    version: row.version, lastEventId: row.lastEventId, updatedAt: num(row.lastActivityAt) ?? num(row.updatedAt) ?? 0,
    focus: targets && chatId ? register(targets, { kind: 'chat', id: chatId, bot: owner }) : undefined
  }
}

export function detailFrom(result: any): Detail {
  const row = result.item
  const item = itemFrom(row)
  const events = rows(result.events)
  const q = row.question
  const event = q?.eventId ? events.find(e => e.id === q.eventId)
    : [...events].reverse().find(e => ['needs_you', 'needs-you'].includes(e.data?.status))
  const sources = q?.decisions ?? event?.data?.ask?.questions ?? q?.asks
  const question = str(q?.text) || str(event?.data?.text ?? event?.data?.comment)
  let valid = !q || (objectId(q.eventId) && typeof q.text === 'string')
  const asks: Ask[] = sources === undefined ? [] : rows(sources).map(ask => {
    const text = str(ask.question ?? ask.prompt ?? ask.text)
    if (!text) valid = false
    const recommended = ask.recommended
    const choices = ask.replies ?? ask.options
    if (!Array.isArray(choices)) throw new Error('CLI 选项结构变化')
    const options: Option[] = choices.map((option: any, index: number) => {
      const [label, ...details] = (typeof option === 'string' ? option : str(option?.label)).split('|')
      if (!label.trim()) valid = false
      return {
        label: label.trim(), detail: str(option?.detail) || details.join('|').trim(),
        recommended: option?.recommended === true || recommended === index
      }
    })
    return { text, options, multi: ask.multi === true }
  })
  const rawEvent = q?.eventId ?? event?.id
  const questionEvent = str(rawEvent) || item.lastEventId
  const resolvedQuestion = question || (!asks.length ? str(row.description) || item.title : '')
  const links: WorkItemLink[] = Array.isArray(row.links)
    ? row.links.flatMap((l: any) => {
      if (!l || typeof l !== 'object') return []
      const kind = str(l.kind), ref = str(l.ref)
      if (!kind || !ref) return []
      const title = str(l.title) || undefined, state = str(l.state) || undefined
      return [{ kind, ref, ...(title ? { title } : {}), ...(state ? { state } : {}) }]
    })
    : []
  const recentEvents: ItemEventSummary[] = events.slice(-12).reverse().map((ev: any) => {
    const kind = str(ev.kind ?? ev.type) || (ev.data?.status ? 'status' : ev.data?.links ? 'linked' : 'commented')
    const text = str(ev.data?.text ?? ev.data?.comment ?? ev.data?.note)
      || (ev.data?.status ? `状态变更为 ${str(ev.data.status).replaceAll('_', '-')}` : '')
      || (Array.isArray(ev.data?.links) ? `关联 ${ev.data.links.length} 条记录` : '')
    return {
      id: str(ev.id),
      kind,
      at: num(ev.at ?? ev.createdAt),
      text
    }
  }).filter(ev => ev.id || ev.text)
  const doneMeans = str(row.doneMeans) || undefined
  const description = str(row.description) || undefined
  const closeNote = str(row.closeNote) || undefined
  const waitText = str(row.wait?.text) || undefined
  const chatTitle = str(row.chat?.title) || undefined
  const createdAt = num(row.createdAt) ?? undefined
  const closedAt = num(row.closedAt)
  const questionFingerprint = computeQuestionFingerprint({
    status: item.status,
    questionEvent,
    question: resolvedQuestion,
    asks
  })
  return {
    ...item, asks, question: resolvedQuestion,
    context: str(event?.data?.ask?.context ?? q?.gist) || str(row.description),
    questionEvent, questionFingerprint, answerable: valid && item.status === 'needs-you' && !!item.chatId,
    ...(doneMeans ? { doneMeans } : {}),
    ...(description ? { description } : {}),
    ...(closeNote ? { closeNote } : {}),
    ...(waitText ? { waitText } : {}),
    ...(chatTitle ? { chatTitle } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(closedAt !== null ? { closedAt } : {}),
    ...(links.length ? { links } : {}),
    ...(recentEvents.length ? { events: recentEvents } : {})
  }
}

function quotaWindow(value: any): Window | null {
  const used = num(value?.usedPercent)
  return used === null ? null : {
    remaining: Math.max(0, Math.min(100, Math.round(100 - used))),
    minutes: num(value.windowMinutes),
    resetsAt: num(value.resetsAt)
  }
}

function quotaBucketLabel(bucket: any): string {
  const minutes = num(bucket?.windowMinutes)
  if (minutes !== null) {
    if (minutes <= 1440) return '短窗'
    if (minutes <= 10_080) return '周窗'
    return '月窗'
  }
  const text = str(bucket?.windowName || bucket?.name)
  if (/five hour|5h|session/i.test(text)) return '短窗'
  if (/weekly/i.test(text)) return '周窗'
  if (/monthly/i.test(text)) return '月窗'
  return text || str(bucket?.id)
}

function quotaBuckets(value: any): QuotaBucket[] | undefined {
  if (!Array.isArray(value)) return undefined
  const parsed = value.flatMap((entry: any) => {
    const window = quotaWindow(entry)
    if (!window) return []
    const id = str(entry?.id) || str(entry?.name)
    const group = str(entry?.group) || str(entry?.name) || id
    if (!id || !group) return []
    return [{ ...window, id, group, label: quotaBucketLabel(entry) }]
  })
  return parsed.length ? parsed : undefined
}

export function quotasFrom(result: any): Quota[] {
  if (!result.rateLimits || typeof result.rateLimits !== 'object' || Array.isArray(result.rateLimits)) throw new Error('CLI 额度结构变化')
  return Object.entries(result.rateLimits).flatMap(([name, value]: [string, any]) => {
    if (value?.status !== 'ok') return []
    const buckets = quotaBuckets(value.buckets)
    return [{
      name, updatedAt: num(value.updatedAt), session: quotaWindow(value.session),
      weekly: quotaWindow(value.weekly), monthly: quotaWindow(value.monthly),
      ...(buckets ? { buckets } : {})
    }]
  }).sort((a, b) => (quotaPriority.get(a.name) ?? 3) - (quotaPriority.get(b.name) ?? 3) || a.name.localeCompare(b.name))
}

const quotaPriority = new Map([['codex', 0], ['antigravity', 1], ['claude', 2]])

export function automationsFrom(result: any): Automation[] {
  return rows(result.automations).filter(row => row.enabled === true).map(row => {
    const events = rows(row.on ?? []).map(event => [event.source, event.event, event.subject].filter(Boolean).join(' / '))
    const schedule = row.once?.by ? '一次性定时' : row.rrule ? '周期定时' : ''
    return {
      id: str(row.id), name: str(row.name), next: num(row.nextRunAt),
      mode: [schedule, ...events].filter(Boolean).join(' · ') || '暂无已公布触发方式'
    }
  })
}

const failures = new Set(['failure', 'failed', 'error', 'crashed', 'blocked'])
const runningStates = new Set(['working', 'running', 'starting'])
const idleStates = new Set(['done', 'idle', 'inactive', 'stopped', 'canceled', 'interrupted'])
const nonRecoveryStates = new Set(['canceled', 'cancelled', 'interrupted', 'unknown'])
const nonRecoveryOutcomes = new Set(['failure', 'failed', 'error', 'crashed', 'blocked', 'canceled', 'cancelled', 'interrupted'])
const hour = 3_600_000
export const ERROR_ALERT_TTL_MS = 90 * 60_000
function light(state: string, unread: boolean, wait: unknown, error: boolean): Light {
  if (runningStates.has(state)) return 'running'
  if (error) return 'error'
  if (wait || ['waiting', 'waiting-external'].includes(state)) return 'waiting'
  if (unread) return 'unread'
  if (idleStates.has(state)) return 'idle'
  return 'unknown'
}

type ProjectedSession = { session: Session; isError?: boolean; running?: boolean; recovery?: boolean }
function sortProjection(entries: ProjectedSession[], now: number, errorTtlMs: number) {
  const hasRunning = entries.some(entry => entry.running)
  const recoveredAt = entries.reduce((latest, { session, recovery }) =>
    recovery && session.at !== undefined ? Math.max(latest, session.at) : latest, -Infinity)
  return entries.map(({ session, isError }) => {
    if (!isError) return session
    const expired = session.at !== undefined && now - session.at > errorTtlMs
    const recovered = hasRunning || (session.at !== undefined && recoveredAt > session.at)
    return expired || recovered
      ? { ...session, light: 'error' as const, historicalError: true }
      : { ...session, light: 'error' as const }
  }).sort(compareSessions)
}

function latestActiveChildUpdatedAt(children: unknown): number | null {
  if (!Array.isArray(children)) return null
  let latest: number | null = null
  for (const child of children) {
    if (!child || typeof child !== 'object') continue
    const entry = child as any
    const state = str(entry.mainAgent?.state ?? entry.state)
    if (runningStates.has(state)) {
      const ts = num(entry.updatedAt) ?? num(entry.mainAgent?.updatedAt)
        ?? num(entry.stateStartedAt) ?? num(entry.mainAgent?.stateStartedAt)
      if (ts !== null && (latest === null || ts > latest)) latest = ts
    }
    const nested = latestActiveChildUpdatedAt(entry.children)
    if (nested !== null && (latest === null || nested > latest)) latest = nested
  }
  return latest
}

export function worktreesFrom(
  result: any,
  targets: Map<string, Target>,
  now = Date.now(),
  errorTtlMs = ERROR_ALERT_TTL_MS,
  stallThresholdMs = STALL_THRESHOLD_MS
) {
  const worktrees = rows(result.worktrees)
  const byId = new Map(worktrees.map(w => [w.worktreeId, w]))
  const groups = new Map<string, ProjectedSession[]>()
  const standalone: ProjectedSession[][] = []
  const activity = new Map<string, string>()
  const seen = new Set<string>()
  for (const row of [...worktrees.filter(w => w.botHome), ...worktrees.filter(w => !w.botHome)]) {
    const agents = rows(row.agents ?? [])
    const owner = str(row.bot ?? byId.get(row.parentWorktreeId)?.bot)
    const id = str(row.worktreeId)
    const group = owner ? groups.get(owner) ?? [] : []
    if (owner) groups.set(owner, group)
    else standalone.push(group)
    const focus = row.workspaceKind === 'git' && !row.isArchived ? register(targets, { kind: 'worktree', id }) : undefined
    const signature = JSON.stringify([id, row.lastActivityAt, row.unread, row.sidebarStatus,
      agents.map(a => [a.address, a.updatedAt, a.state, a.activity?.listed, a.activity?.unread])])
    if (owner) activity.set(owner, (activity.get(owner) ?? '') + signature)
    if (!agents.length && !row.botHome) {
      const rowState = str(row.sidebarStatus)
      const rowLight = light(rowState, row.unread === true, row.agentWait, failures.has(rowState))
      const rowAt = num(row.lastActivityAt) ?? undefined
      const rowStartedAt = rowLight === 'running' ? (num(row.stateStartedAt) ?? undefined) : undefined
      const rowActivityAt = rowLight === 'running' ? (rowAt ?? rowStartedAt) : undefined
      const rowStalled = rowLight === 'running' && rowActivityAt !== undefined && now - rowActivityAt >= stallThresholdMs
      group.push({
        isError: rowLight === 'error',
        running: rowLight === 'running',
        recovery: rowLight === 'running' || rowLight === 'waiting' || rowLight === 'unread'
          || (rowLight === 'idle' && !nonRecoveryStates.has(rowState)),
        session: {
          key: id, title: str(row.displayName),
          light: rowLight,
          at: rowAt, unread: row.unread === true, revision: String(row.lastActivityAt ?? ''), focus,
          ...(rowStartedAt !== undefined ? { startedAt: rowStartedAt } : {}),
          ...(rowActivityAt !== undefined ? { activityAt: rowActivityAt } : {}),
          ...(rowStalled ? { stalled: true } : {}),
          ...(rowLight === 'running' ? { actionLabel: toolActionLabel(undefined) } : {})
        }
      })
    }
    for (const agent of agents) {
      const address = str(agent.address)
      const chatId = rawChat(agent.orcaSessionId ?? address)
      const terminal = str(agent.terminalHandle ?? (/^term_/.test(address) ? address : ''))
      const key = chatId || terminal || str(agent.paneKey) || id
      if (seen.has(key)) continue
      seen.add(key)
      const readable = agent.activity?.unread === true || (row.unread === true && agents.length === 1)
      const state = str(agent.mainAgent?.state ?? agent.state)
      const outcome = str(agent.mainAgent?.outcome)
      const wait = agent.agentWait?.source || agent.waitReason
      const at = num(agent.activity?.sortAt) ?? num(agent.updatedAt) ?? undefined
      const listed = agent.activity?.listed !== false
      const primary = light(state, readable, wait, failures.has(state))
      if (row.botHome && primary !== 'running' && primary !== 'waiting'
        && !(listed && at !== undefined && at >= now - 6 * hour)) continue
      // Failed sessions remain visible in the 6h session list with a red dot,
      // while card-level red alerting expires after 90m or once a running/newer healthy session recovers the bot.
      const failedOutcome = listed && primary !== 'running' && primary !== 'waiting' && failures.has(outcome)
      const isError = primary === 'error' || failedOutcome
      const recovery = primary === 'running' || (
        listed && !isError && !nonRecoveryStates.has(state) && !nonRecoveryOutcomes.has(outcome)
        && (outcome === 'success' || primary === 'waiting' || primary === 'unread' || primary === 'idle')
      )
      const startedAt = primary === 'running'
        ? (num(agent.mainAgent?.stateStartedAt) ?? num(agent.stateStartedAt) ?? undefined)
        : undefined
      const updatedAt = num(agent.updatedAt)
      const childUpdatedAt = primary === 'running' ? latestActiveChildUpdatedAt(agent.children) : null
      const activityAt = primary === 'running'
        ? (updatedAt !== null && childUpdatedAt !== null
          ? Math.max(updatedAt, childUpdatedAt)
          : updatedAt ?? childUpdatedAt ?? startedAt)
        : undefined
      const stalled = primary === 'running' && activityAt !== undefined && now - activityAt >= stallThresholdMs
      const toolName = primary === 'running'
        ? (str(agent.toolName) || str(agent.mainAgent?.toolName) || undefined)
        : undefined
      const actionLabel = primary === 'running' ? toolActionLabel(toolName) : undefined
      group.push({
        isError,
        running: primary === 'running',
        recovery,
        session: {
          key, title: str(agent.activity?.title || agent.conversationName || agent.displayName || row.displayName),
          light: isError ? 'error' : primary, at, unread: readable, revision: String(at ?? row.lastActivityAt ?? ''),
          focus: (owner && chatId && (row.botHome || agent.structuredHostOwned)
            ? register(targets, { kind: 'chat', id: chatId, bot: owner }) : undefined)
            ?? (terminal ? register(targets, { kind: 'terminal', id: terminal }) : undefined) ?? focus,
          ...(startedAt !== undefined ? { startedAt } : {}),
          ...(activityAt !== undefined ? { activityAt } : {}),
          ...(stalled ? { stalled: true } : {}),
          ...(toolName !== undefined ? { toolName } : {}),
          ...(actionLabel !== undefined ? { actionLabel } : {})
        }
      })
    }
  }
  return {
    grouped: new Map([...groups].map(([owner, sessions]) => [owner, sortProjection(sessions, now, errorTtlMs)])),
    standalone: standalone.flatMap(entries => sortProjection(entries, now, errorTtlMs)).sort(compareSessions),
    activity, partial: result.truncated !== false || !!result.hostScope?.omittedHostIds?.length
  }
}
