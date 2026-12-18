import { compareWorkItems, isBeijingToday, STALE_24H_MS, summarizeWorkItems } from '../shared/briefing.ts'
import type {
  OrchestrationGoal,
  WorkItemExecution,
  WorkItemLink,
  WorkItemRecord,
  WorkItemStatus,
  WorkItemStepProgress,
  WorkItemsSummary,
  WorkItemTag
} from '../shared/types.ts'
import { objectId, rawChat, register, type Target } from './model.ts'

const str = (v: unknown) => typeof v === 'string' ? v.trim() : ''
const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null

export function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const raw = value.trim()
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(raw)
      ? raw.replace(' ', 'T') + (/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? '' : 'Z')
      : raw
    const parsed = Date.parse(normalized)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

export function normalizeWorkStatus(raw: unknown): WorkItemStatus {
  const s = str(raw).toLowerCase().replaceAll('_', '-')
  switch (s) {
    case 'needs-you': return 'needs-you'
    case 'in-progress': return 'in-progress'
    case 'waiting': return 'waiting'
    case 'planned': return 'planned'
    case 'done': return 'done'
    case 'canceled':
    case 'cancelled': return 'canceled'
    default: return 'planned'
  }
}

const ACTIVE_EXEC_STATES = new Set(['working', 'running', 'starting', 'dispatched', 'in_progress', 'in-progress', 'active', 'pending'])
const COMPLETED_EXEC_STATES = new Set(['completed', 'done', 'succeeded', 'success'])
const FAILED_EXEC_STATES = new Set(['failed', 'failure', 'error', 'crashed', 'abandoned', 'missing', 'timed_out', 'timeout'])
const BLOCKED_EXEC_STATES = new Set(['blocked', 'escalated', 'stalled', 'needs_attention'])

export function classifyExecutionState(stateRaw: string) {
  const s = stateRaw.trim().toLowerCase().replaceAll('-', '_')
  const failed = FAILED_EXEC_STATES.has(s)
  const blocked = BLOCKED_EXEC_STATES.has(s)
  const active = ACTIVE_EXEC_STATES.has(s)
  const completed = COMPLETED_EXEC_STATES.has(s)
  return { active, completed, failed, blocked }
}

export function extractItemNumbersFromText(text: string): number[] {
  const found = new Set<number>()
  const re = /(?:item[:#]\s*|事项\s*#?)(\d{1,12})/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const n = Number(m[1])
    if (Number.isSafeInteger(n) && n > 0) found.add(n)
  }
  return [...found]
}

const BLOCKED_TEXT_ZH_RE = /(?<![无未没不非0零]\s*)(?:受阻|阻塞|卡住)/
const BLOCKED_TEXT_EN_RE = /(?<!\b(?:not|no|0)\s+)\bblocked\b/i
const VERIFY_TEXT_RE = /(?:待核|待验|核实|核对|验收|复核|待复核|回执待核|送\s*PR\s*评审|送评审|待评审|验活|待确认结果|verify|review)/i

export function isBlockedWaitText(waitText: string): boolean {
  const s = waitText.trim()
  if (!s) return false
  return BLOCKED_TEXT_ZH_RE.test(s) || BLOCKED_TEXT_EN_RE.test(s)
}

export function classifyWorkItemTags(input: {
  status: WorkItemStatus
  hasDecisionChoices: boolean
  questionText: string
  waitText: string
  title: string
  executions: readonly WorkItemExecution[]
  closedAt: number | null
  now: number
}): WorkItemTag[] {
  const { status, hasDecisionChoices, waitText, title, executions, closedAt, now } = input
  if (status === 'done') {
    const tags: WorkItemTag[] = ['done']
    if (isBeijingToday(closedAt, now)) tags.unshift('done_today')
    return tags
  }
  if (status === 'canceled') return []

  const tags: WorkItemTag[] = []
  const hasActive = executions.some(e => e.active)
  const hasDispatched = executions.length > 0
  const hasBlockedOrFailed = executions.some(e => e.failed || e.blocked)
  const allCompleted = hasDispatched && executions.every(e => e.completed)

  if (status === 'needs-you') {
    if (hasDecisionChoices) {
      tags.push('needs_decision')
    } else {
      tags.push('needs_confirm')
    }
  }

  if (hasBlockedOrFailed || isBlockedWaitText(waitText)) {
    tags.push('blocked')
  }

  if (status === 'in-progress' || hasActive) {
    tags.push('in_progress')
  }

  if (status === 'waiting') {
    tags.push('waiting_external')
  }

  if (status === 'planned' && !hasActive && !hasDispatched) {
    tags.push('unhandled')
  }

  if (hasDispatched) {
    tags.push('dispatched')
  }

  if (VERIFY_TEXT_RE.test(`${waitText} ${title}`) || (allCompleted && (status === 'waiting' || status === 'in-progress'))) {
    tags.push('needs_verify')
  }

  return tags
}

export type RawWorkEntry = {
  botId: string
  botName: string
  id?: string
  dispatchId?: string
  title?: string
  state?: string
  agent?: string
  startedAt?: unknown
  updatedAt?: unknown
  settledAt?: unknown
  summary?: string
  reason?: string
}

export type RawOrchestrationRun = {
  id: string
  objective: string
  createdAt: number | null
  updatedAt: number | null
  tasks: {
    id: string
    title: string
    status: string
    dispatchId?: string
    createdAt?: number | null
    completedAt?: number | null
    result?: string
  }[]
}

function deriveStage(
  status: WorkItemStatus,
  hasDecisionChoices: boolean,
  executions: readonly WorkItemExecution[],
  failedCount: number,
  blockedCount: number
): string {
  if (status === 'done') return '已结项'
  if (status === 'canceled') return '已取消'
  if (status === 'needs-you') return hasDecisionChoices ? '等待决策拍板' : '等待确认查看'
  const activeCount = executions.filter(e => e.active).length
  const allCompleted = executions.length > 0 && executions.every(e => e.completed)
  if (failedCount > 0 || blockedCount > 0) {
    return activeCount > 0 ? `执行受阻（${activeCount} 路仍在运行）` : '执行异常受阻'
  }
  if (status === 'in-progress') {
    return activeCount > 1 ? `并行推进中（${activeCount} 路）` : activeCount === 1 ? '执行推进中' : '处理推进中'
  }
  if (status === 'waiting') {
    if (activeCount > 0) return `等待执行回传（${activeCount} 路）`
    if (allCompleted) return '执行已回传 · 待核验'
    return '等待外部条件'
  }
  return executions.length > 0 ? '已派发待推进' : '规划待启动'
}

function deriveNextStep(
  status: WorkItemStatus,
  questionText: string,
  waitText: string,
  closeNote: string,
  doneMeans: string,
  description: string,
  executions: readonly WorkItemExecution[]
): string {
  if (status === 'needs-you' && questionText) return questionText
  if (waitText) return waitText
  const problem = executions.find(e => e.failed || e.blocked)
  if (problem) return problem.summary ? `${problem.title}：${problem.summary}` : `需处理异常执行：${problem.title}`
  const active = executions.find(e => e.active)
  if (active) return `正在执行：${active.title}`
  if (status === 'done' || status === 'canceled') return closeNote || doneMeans || '已结束'
  return doneMeans || description || '等待下一步推进'
}

function mergeExecution(existing: WorkItemExecution | undefined, incoming: WorkItemExecution): WorkItemExecution {
  if (!existing) return incoming
  const existingUpdated = existing.updatedAt ?? existing.settledAt ?? existing.startedAt ?? 0
  const incomingUpdated = incoming.updatedAt ?? incoming.settledAt ?? incoming.startedAt ?? 0
  const preferIncoming = incomingUpdated > existingUpdated
    || (!existing.failed && incoming.failed)
    || (!existing.blocked && incoming.blocked)
    || (existing.source === 'link' && incoming.source === 'orchestration' && incoming.state !== '')
  const primary = preferIncoming ? incoming : existing
  const secondary = preferIncoming ? existing : incoming
  return {
    id: primary.id || secondary.id,
    dispatchId: primary.dispatchId || secondary.dispatchId,
    title: primary.title || secondary.title,
    state: primary.state || secondary.state,
    agent: primary.agent || secondary.agent,
    failed: primary.failed || secondary.failed,
    blocked: primary.blocked || secondary.blocked,
    active: primary.active,
    completed: primary.completed && !primary.failed && !primary.blocked,
    startedAt: primary.startedAt ?? secondary.startedAt,
    updatedAt: Math.max(existingUpdated, incomingUpdated) || null,
    settledAt: primary.settledAt ?? secondary.settledAt,
    summary: primary.summary || secondary.summary,
    source: primary.source,
    runId: primary.runId || secondary.runId
  }
}

export function parseRawItemLinks(rawLinks: unknown): WorkItemLink[] {
  if (!Array.isArray(rawLinks)) return []
  const links: WorkItemLink[] = []
  for (const l of rawLinks) {
    if (!l || typeof l !== 'object') continue
    const kind = str((l as any).kind)
    const ref = str((l as any).ref)
    if (!kind || !ref) continue
    const title = str((l as any).title) || undefined
    const state = str((l as any).state) || undefined
    links.push({ kind, ref, ...(title ? { title } : {}), ...(state ? { state } : {}) })
  }
  return links
}

export function aggregateWorkItems(input: {
  rawItems: readonly any[]
  rawWorks?: readonly RawWorkEntry[]
  rawRuns?: readonly RawOrchestrationRun[]
  pinnedIds?: ReadonlySet<string>
  targets?: Map<string, Target>
  now?: number
}): {
  workItems: WorkItemRecord[]
  summary: WorkItemsSummary
  orchestrationGoals: OrchestrationGoal[]
} {
  const now = input.now ?? Date.now()
  const pinnedIds = input.pinnedIds ?? new Set<string>()
  const targets = input.targets

  // 1. Deduplicate raw items by uid (keep latest version / updatedAt)
  const dedupedRaw = new Map<string, any>()
  for (const row of input.rawItems) {
    if (!row || typeof row !== 'object') continue
    const uid = str(row.uid)
    const number = num(row.number)
    if (!uid || number === null || !Number.isSafeInteger(number)) continue
    const prev = dedupedRaw.get(uid)
    if (!prev) {
      dedupedRaw.set(uid, row)
      continue
    }
    const prevVer = num(prev.version) ?? 0
    const nextVer = num(row.version) ?? 0
    const prevUpd = parseTimestamp(prev.lastActivityAt) ?? parseTimestamp(prev.updatedAt) ?? 0
    const nextUpd = parseTimestamp(row.lastActivityAt) ?? parseTimestamp(row.updatedAt) ?? 0
    if (nextVer > prevVer || (nextVer === prevVer && nextUpd >= prevUpd)) {
      dedupedRaw.set(uid, row)
    }
  }

  // Index work entries by dispatchId
  const workByDispatch = new Map<string, RawWorkEntry>()
  for (const w of input.rawWorks ?? []) {
    const dId = str(w.dispatchId)
    if (dId) workByDispatch.set(dId, w)
  }

  // Map dispatchId -> uid and itemNumber -> uid
  const dispatchToUid = new Map<string, string>()
  const numberToUid = new Map<number, string>()
  for (const [uid, row] of dedupedRaw) {
    numberToUid.set(row.number, uid)
    if (Array.isArray(row.links)) {
      for (const link of row.links) {
        if (link && typeof link === 'object' && str(link.kind) === 'dispatch' && str(link.ref)) {
          dispatchToUid.set(str(link.ref), uid)
        }
      }
    }
  }

  // Index orchestration runs and tasks linked to items
  const tasksByUid = new Map<string, { runId: string; task: RawOrchestrationRun['tasks'][number] }[]>()
  const orchestrationGoals: OrchestrationGoal[] = []

  for (const run of input.rawRuns ?? []) {
    let linkedUid: string | null = null
    for (const task of run.tasks) {
      const dId = str(task.dispatchId)
      if (dId && dispatchToUid.has(dId)) {
        linkedUid = dispatchToUid.get(dId)!
        break
      }
    }
    if (!linkedUid) {
      const nums = [
        ...extractItemNumbersFromText(run.objective),
        ...run.tasks.flatMap(t => extractItemNumbersFromText(t.title))
      ]
      for (const n of nums) {
        if (numberToUid.has(n)) {
          linkedUid = numberToUid.get(n)!
          break
        }
      }
    }

    let completed = 0
    let failedCount = 0
    let blockedCount = 0
    let runningCount = 0
    let latestTaskTs = run.updatedAt ?? run.createdAt ?? 0

    for (const task of run.tasks) {
      const cls = classifyExecutionState(task.status)
      if (cls.completed) completed++
      if (cls.failed) failedCount++
      if (cls.blocked) blockedCount++
      if (cls.active) runningCount++
      const ts = task.completedAt ?? task.createdAt ?? 0
      if (ts > latestTaskTs) latestTaskTs = ts
      if (linkedUid) {
        const list = tasksByUid.get(linkedUid) ?? []
        list.push({ runId: run.id, task })
        tasksByUid.set(linkedUid, list)
      }
    }

    const linkedRow = linkedUid ? dedupedRaw.get(linkedUid) : undefined
    orchestrationGoals.push({
      id: run.id,
      objective: run.objective || run.id,
      completed,
      total: run.tasks.length,
      failedCount,
      blockedCount,
      runningCount,
      updatedAt: latestTaskTs || run.updatedAt || run.createdAt || now,
      createdAt: run.createdAt ?? latestTaskTs ?? now,
      linkedItemNumber: linkedRow ? linkedRow.number : null,
      linkedItemUid: linkedUid,
      linkedItemTitle: linkedRow ? str(linkedRow.title) : null
    })
  }

  // 2. Build WorkItemRecord list
  const records: WorkItemRecord[] = []
  for (const [uid, row] of dedupedRaw) {
    const botId = str(row.owner?.botId) || str(row.botId)
    const botName = str(row.owner?.name) || str(row.botName)
    if (!botId || !objectId(botName)) continue
    const chatId = rawChat(row.chat?.id ?? row.chatId)
    const chatTitle = str(row.chat?.title)
    const status = normalizeWorkStatus(row.status)
    const isOpen = status !== 'done' && status !== 'canceled'
    const links = parseRawItemLinks(row.links)

    // Merge executions from links + bot work + orchestration tasks (deduped by dispatchId || id)
    const execMap = new Map<string, WorkItemExecution>()

    if (Array.isArray(row.links)) {
      for (const link of row.links) {
        if (!link || typeof link !== 'object' || str(link.kind) !== 'dispatch') continue
        const dispatchId = str(link.ref)
        if (!dispatchId) continue
        const state = str(link.state) || 'dispatched'
        const cls = classifyExecutionState(state)
        const startedAt = parseTimestamp(link.startedAt)
        const settledAt = parseTimestamp(link.settledAt)
        const summary = str(link.reason) || str(link.report) || undefined
        const entry: WorkItemExecution = {
          id: dispatchId,
          dispatchId,
          title: str(link.title) || dispatchId,
          state,
          agent: str(link.agent) || undefined,
          ...cls,
          startedAt,
          updatedAt: settledAt ?? startedAt,
          settledAt,
          summary,
          source: 'link'
        }
        execMap.set(dispatchId, mergeExecution(execMap.get(dispatchId), entry))

        const work = workByDispatch.get(dispatchId)
        if (work) {
          const wState = str(work.state) || state
          const wCls = classifyExecutionState(wState)
          const wStarted = parseTimestamp(work.startedAt)
          const wSettled = parseTimestamp(work.settledAt)
          const wUpdated = parseTimestamp(work.updatedAt) ?? wSettled ?? wStarted
          const wEntry: WorkItemExecution = {
            id: dispatchId,
            dispatchId,
            title: str(work.title) || entry.title,
            state: wState,
            agent: str(work.agent) || entry.agent,
            ...wCls,
            startedAt: wStarted,
            updatedAt: wUpdated,
            settledAt: wSettled,
            summary: str(work.reason) || str(work.summary) || undefined,
            source: 'work'
          }
          execMap.set(dispatchId, mergeExecution(execMap.get(dispatchId), wEntry))
        }
      }
    }

    const linkedTasks = tasksByUid.get(uid) ?? []
    for (const { runId, task } of linkedTasks) {
      const key = str(task.dispatchId) || task.id
      const cls = classifyExecutionState(task.status)
      const tEntry: WorkItemExecution = {
        id: key,
        dispatchId: str(task.dispatchId) || undefined,
        title: task.title || key,
        state: task.status,
        ...cls,
        startedAt: task.createdAt ?? null,
        updatedAt: task.completedAt ?? task.createdAt ?? null,
        settledAt: task.completedAt ?? null,
        summary: task.result || undefined,
        source: 'orchestration',
        runId
      }
      execMap.set(key, mergeExecution(execMap.get(key), tEntry))
    }

    const executions = [...execMap.values()].sort((a, b) =>
      (Number(b.active) - Number(a.active))
      || (Number(b.failed || b.blocked) - Number(a.failed || a.blocked))
      || ((b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    )

    const failedCount = executions.filter(e => e.failed).length
    const blockedCount = executions.filter(e => e.blocked).length

    let stepProgress: WorkItemStepProgress | null = null
    if (linkedTasks.length > 0) {
      stepProgress = {
        completed: linkedTasks.filter(({ task }) => classifyExecutionState(task.status).completed).length,
        total: linkedTasks.length
      }
    } else if (executions.length > 0) {
      stepProgress = {
        completed: executions.filter(e => e.completed).length,
        total: executions.length
      }
    }

    const q = row.question
    const rawDecisions = q?.decisions ?? q?.asks ?? q?.questions
    const hasDecisionChoices = Array.isArray(rawDecisions) && rawDecisions.length > 0
    const questionText = str(q?.text) || (hasDecisionChoices ? str(rawDecisions[0]?.question ?? rawDecisions[0]?.prompt ?? rawDecisions[0]?.text) : '')
    const waitText = str(row.wait?.text)
    const doneMeans = str(row.doneMeans)
    const description = str(row.description)
    const closeNote = str(row.closeNote)
    const createdAt = parseTimestamp(row.createdAt) ?? 0
    const updatedAt = parseTimestamp(row.lastActivityAt) ?? parseTimestamp(row.updatedAt) ?? createdAt
    const closedAt = parseTimestamp(row.closedAt)
    const staleOver24h = isOpen && updatedAt > 0 && (now - updatedAt) > STALE_24H_MS
    const pinned = pinnedIds.has(uid) || pinnedIds.has(String(row.number))

    const tags = classifyWorkItemTags({
      status,
      hasDecisionChoices,
      questionText,
      waitText,
      title: str(row.title),
      executions,
      closedAt,
      now
    })

    const stage = deriveStage(status, hasDecisionChoices, executions, failedCount, blockedCount)
    const nextStep = deriveNextStep(status, questionText, waitText, closeNote, doneMeans, description, executions)
    const focus = targets && chatId ? register(targets, { kind: 'chat', id: chatId, bot: botName }) : undefined

    records.push({
      id: uid,
      uid,
      number: row.number,
      version: num(row.version) ?? 1,
      lastEventId: str(row.lastEventId) || 'e0',
      title: str(row.title) || `事项 #${row.number}`,
      botId,
      botName,
      chatId,
      chatTitle,
      ...(focus ? { focus } : {}),
      status,
      isOpen,
      stage,
      nextStep,
      doneMeans,
      description,
      closeNote,
      hasQuestion: status === 'needs-you' && (Boolean(questionText) || hasDecisionChoices),
      hasDecisionChoices,
      questionText,
      links,
      tags,
      executions,
      stepProgress,
      failedCount,
      blockedCount,
      createdAt,
      updatedAt,
      closedAt,
      staleOver24h,
      pinned
    })
  }

  records.sort(compareWorkItems)
  const summary = summarizeWorkItems(records)
  return { workItems: records, summary, orchestrationGoals }
}
