import { join } from 'node:path'
import { summarizeWorkItems } from '../shared/briefing.ts'
import { compareSessions, emptyContextLensSnapshot, emptySignalsSnapshot, emptyTelemetry, eventKey, type Bot, type ContextLensSnapshot, type Decision, type Delivery, type Item, type Snapshot, type Source } from '../shared/types.ts'
import { makeBody, matches } from '../shared/decision.ts'
import { AvatarStore, type AvatarFile } from './avatars.ts'
import { envelope, Orca, type Run } from './cli.ts'
import type { ContextLensEngine } from './context-lens.ts'
import { readJson, saveJson } from './files.ts'
import { aggregateWorkItems, parseTimestamp, type RawOrchestrationRun, type RawWorkEntry } from './items.ts'
import { automationsFrom, detailFrom, itemFrom, objectId, quotasFrom, rawChat, rows, targetArgs, worktreesFrom, type Target } from './model.ts'
import { readBotSidebarOrder, sortBotsBySidebarOrder } from './sidebar-order.ts'
import { sanitizeDeepLink, SignalsEngine } from './signals.ts'
import { TelemetrySampler } from './telemetry.ts'

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

const intervals: Record<Source, number> = { worktrees: 12_000, items: 60_000, automations: 120_000, quota: 300_000, bots: 30_000 }

export function receipt(run: Run): Pick<Delivery, 'state' | 'requestId' | 'messageId'> {
  const json = envelope(run)
  const result = json?.result
  const requestId = result?.orchestrationRequestId ?? json?.error?.data?.orchestrationRequestId
  const messageId = result?.messageId ?? result?.message?.id
  if (run.code === 0 && json?.ok === true && !result?.queuedFor && typeof messageId === 'string' && messageId) {
    return { state: 'delivered', requestId, messageId }
  }
  if (run.code === 1 && json?.ok === false &&
      /^(There is no bot named |Usage:|Unknown option |No item |Item \d+ (?:was not found|does not belong))/i.test(json.error?.message ?? '')) {
    return { state: 'failed', requestId }
  }
  return { state: 'unknown', requestId }
}

export class Deck {
  private cli: Orca
  private notify: (kind?: 'full' | 'telemetry' | 'lens') => void
  private storage: string
  private pinnedStorage: string
  private avatars: AvatarStore
  private readSidebarOrder: () => ReadonlyMap<string, number>
  private telemetry: TelemetrySampler
  private signals: SignalsEngine
  private contextLens?: ContextLensEngine
  private lastTelemetryAt = 0
  private lastTelemetrySig = ''
  private lastAvatarRefresh = 0
  private registry: Bot[] = []
  private knownWorktreeBots = new Set<string>()
  private lastOtherBotsSig?: string
  private worktreeTargets = new Map<string, Target>()
  private itemTargets = new Map<string, Map<string, Target>>()
  private workItemTargets = new Map<string, Target>()
  private projected = worktreesFrom({ worktrees: [], truncated: false }, new Map())
  private perBot = new Map<string, Item[]>()
  private perBotAllItems = new Map<string, any[]>()
  private perBotWorks = new Map<string, RawWorkEntry[]>()
  private cachedRuns: RawOrchestrationRun[] = []
  private pinnedIds = new Set<string>()
  private lastWorkItemsTry = 0
  private workItemsRefreshing = false
  private workItemsErrors: string[] = []
  private workItemsSyncedAt: number | null = null
  private workItemsPartial = false
  private botFailures = new Set<string>()
  private changedBots = new Set<string>()
  private lastTry = new Map<Source, number>()
  private inFlight = new Set<string>()
  private ledger: Delivery[]
  private lastIdleCheck = 0
  private timer?: NodeJS.Timeout
  private telemetryTimer?: NodeJS.Timeout
  private busy = false
  private connected = false
  private local = false
  private remote = false
  readonly snapshot: Snapshot = {
    bots: [], standalone: [], automations: [], items: [], quota: [], deliveries: [], idle: false,
    sources: Object.fromEntries(Object.keys(intervals).map(key => [key, { at: null, failed: false }])) as Snapshot['sources'],
    telemetry: emptyTelemetry(),
    workItems: [],
    workItemsSummary: summarizeWorkItems([]),
    workItemsMeta: { syncedAt: null, refreshing: false, errors: [], partial: false },
    orchestrationGoals: [],
    signals: emptySignalsSnapshot(),
    contextLens: emptyContextLensSnapshot()
  }

  constructor(
    cli: Orca,
    dir: string,
    notify: (kind?: 'full' | 'telemetry' | 'lens') => void,
    avatars = new AvatarStore(),
    readSidebarOrder: () => ReadonlyMap<string, number> = () => readBotSidebarOrder(),
    telemetry = new TelemetrySampler(),
    signals?: SignalsEngine,
  ) {
    this.cli = cli; this.notify = notify; this.avatars = avatars; this.readSidebarOrder = readSidebarOrder; this.telemetry = telemetry
    this.signals = signals ?? new SignalsEngine({
      configDir: dir,
      onChange: () => this.syncSignals()
    })
    this.snapshot.signals = this.signals.current()
    this.storage = join(dir, 'deliveries.json')
    this.pinnedStorage = join(dir, 'pinned-items.json')
    this.ledger = readJson<Delivery[]>(this.storage, []).map(d => d.state === 'sending' ? { ...d, state: 'unknown' } : d)
    const savedPins = readJson<{ pinned?: unknown }>(this.pinnedStorage, { pinned: [] })
    if (Array.isArray(savedPins?.pinned)) {
      for (const id of savedPins.pinned) {
        if (typeof id === 'string' && id.trim()) this.pinnedIds.add(id.trim())
      }
    }
    this.snapshot.deliveries = this.ledger
    this.avatars.refresh()
    this.lastAvatarRefresh = Date.now()
  }

  avatar(botId: string): AvatarFile | undefined {
    if (!this.registry.some(bot => bot.id === botId)) return undefined
    return this.avatars.get(botId)
  }

  attachContextLens(engine: ContextLensEngine) {
    this.contextLens = engine
    this.snapshot.contextLens = engine.current()
    this.contextLens.setClientsActive(this.local)
  }

  start() {
    this.refreshTelemetry(true)
    this.signals.start()
    this.contextLens?.start()
    this.telemetryTimer = setInterval(() => this.refreshTelemetry(), 2_000)
    this.timer = setInterval(() => void this.tick(), 1000)
    void this.tick()
  }

  stop() {
    clearInterval(this.timer)
    clearInterval(this.telemetryTimer)
    this.signals.stop()
    void this.contextLens?.stop()
  }

  syncSignals() {
    this.snapshot.signals = this.signals.current()
    this.publish()
  }

  syncContextLens(next?: ContextLensSnapshot) {
    this.snapshot.contextLens = next ?? this.contextLens?.current() ?? emptyContextLensSnapshot()
    this.notify('lens')
  }

  private refreshTelemetry(force = false) {
    const telemetryPeriod = !this.connected ? 60_000 : this.snapshot.idle ? 15_000 : 2_000
    const now = Date.now()
    if (!force && this.lastTelemetryAt !== 0 && now - this.lastTelemetryAt < telemetryPeriod) return
    this.lastTelemetryAt = now
    const hasRunning = this.snapshot.bots.some(b => b.sessions.some(s => s.light === 'running'))
      || this.snapshot.standalone.some(s => s.light === 'running')
    const nextTelemetry = this.telemetry.sample(now, hasRunning)
    this.snapshot.telemetry = nextTelemetry
    const sig = JSON.stringify([
      nextTelemetry.phase,
      nextTelemetry.totalTokPerSec,
      nextTelemetry.byProvider.codex.tokPerSec,
      nextTelemetry.byProvider.agy.tokPerSec,
      nextTelemetry.byProvider.claude.tokPerSec,
      nextTelemetry.today.outputTokens,
      nextTelemetry.today.inputTokens,
      nextTelemetry.today.cacheReadTokens,
      nextTelemetry.today.history.at(-1)?.at,
      nextTelemetry.today.history.at(-1)?.tokPerSec
    ])
    if (sig !== this.lastTelemetrySig) {
      this.lastTelemetrySig = sig
      this.notify('telemetry')
    }
  }

  clients(active: boolean, channel: 'local' | 'relay' = 'local') {
    if (channel === 'local') {
      this.local = active
      this.contextLens?.setClientsActive(active)
    } else this.remote = active
    const connected = this.local || this.remote
    if (connected) {
      if (!this.connected) {
        this.lastTry.delete('worktrees')
        this.lastTry.delete('bots')
        this.lastTry.delete('items')
        this.lastWorkItemsTry = 0
      } else if (Date.now() - (this.lastTry.get('bots') ?? 0) >= 2_000) {
        this.lastTry.delete('bots')
      }
    }
    this.connected = connected
    if (connected) this.lastTelemetryAt = 0
  }

  requestRefresh(sources: readonly Source[] = ['worktrees', 'bots', 'items']) {
    for (const source of sources) this.lastTry.delete(source)
  }

  private rebuildWorkItems(now = Date.now()) {
    const targets = new Map<string, Target>()
    const rawItems = [...this.perBotAllItems.values()].flat()
    const rawWorks = [...this.perBotWorks.values()].flat()
    const aggregated = aggregateWorkItems({
      rawItems,
      rawWorks,
      rawRuns: this.cachedRuns,
      pinnedIds: this.pinnedIds,
      targets,
      now
    })
    this.workItemTargets = targets
    this.snapshot.workItems = aggregated.workItems
    this.snapshot.workItemsSummary = aggregated.summary
    this.snapshot.orchestrationGoals = aggregated.orchestrationGoals
    this.snapshot.workItemsMeta = {
      syncedAt: this.workItemsSyncedAt,
      refreshing: this.workItemsRefreshing,
      errors: [...this.workItemsErrors],
      partial: this.workItemsPartial
    }
  }

  private done(source: Source, partial = false) {
    const status = this.snapshot.sources[source]
    status.failed = partial
    if (!partial) status.at = Date.now()
    this.publish()
  }

  private publish() {
    const primary = this.registry.map((bot, index) => ({
      ...bot,
      slot: index,
      avatar: this.avatars.describe(bot.id, bot.name),
      sessions: this.projected.grouped.get(bot.name) ?? this.projected.grouped.get(bot.id) ?? []
    }))
    const fallback = [...this.projected.grouped.entries()]
      .filter(([owner, sessions]) => sessions.length > 0 && !this.registry.some(bot => bot.id === owner || bot.name === owner))
      .sort(([a], [b]) => a.localeCompare(b, 'zh-Hans-CN') || (a < b ? -1 : a > b ? 1 : 0))
      .map(([owner, sessions], offset) => {
        const id = `worktree:${owner}`
        return {
          id,
          name: owner,
          slot: primary.length + offset,
          avatar: this.avatars.describe(id, owner),
          sessions
        }
      })
    this.snapshot.bots = [...primary, ...fallback]
    this.snapshot.standalone = [...this.projected.standalone].sort(compareSessions)
    this.snapshot.items = [...this.perBot.values()].flat().sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number)
    this.snapshot.deliveries = this.ledger
    this.notify()
  }

  async tick() {
    if (this.busy) return
    this.busy = true
    try {
      if (Date.now() - this.lastIdleCheck >= 30_000) {
        this.lastIdleCheck = Date.now()
        const run = await this.cli.system('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4'])
        const ns = Number(run.stdout.match(/"HIDIdleTime"\s*=\s*(\d+)/)?.[1])
        this.snapshot.idle = Number.isFinite(ns) && ns >= 300e9
      }
      if (Date.now() - this.lastAvatarRefresh >= 60_000) {
        this.lastAvatarRefresh = Date.now()
        this.avatars.refresh()
      }
      for (const source of ['worktrees', 'bots', 'items', 'automations', 'quota'] as const) {
        const period = !this.connected ? Math.max(intervals[source], 300_000)
          : this.snapshot.idle ? Math.max(intervals[source], 60_000) : intervals[source]
        const due = Date.now() - (this.lastTry.get(source) ?? 0) >= period
        if (!due && !(source === 'items' && this.connected && this.changedBots.size)) continue
        if (due) this.lastTry.set(source, Date.now())
        try {
          if (source === 'worktrees') await this.refreshWorktrees()
          if (source === 'bots') await this.refreshBots()
          if (source === 'items') await this.refreshItems(due)
          if (source === 'automations') this.snapshot.automations = automationsFrom(await this.cli.read(['automations', 'list']))
          if (source === 'quota') this.snapshot.quota = quotasFrom(await this.cli.read(['account', 'list']))
          if (source === 'automations' || source === 'quota') this.done(source)
        } catch { this.done(source, true) }
      }
      const workItemsPeriod = !this.connected ? 300_000 : 60_000
      if (Date.now() - this.lastWorkItemsTry >= workItemsPeriod) {
        await this.refreshWorkItems()
      }
      this.refreshTelemetry()
      this.signals.checkExpiry()
    } finally { this.busy = false }
  }

  private setBots(list: any[]) {
    const seen = new Set<string>()
    const deduped: { id: string; name: string }[] = []
    for (const bot of list) {
      if (!objectId(bot.name) || !objectId(bot.id)) throw new Error('Bot 清单结构变化')
      if (seen.has(bot.id)) continue
      seen.add(bot.id)
      deduped.push({ id: bot.id as string, name: bot.name as string })
    }
    const next = sortBotsBySidebarOrder(deduped, this.readSidebarOrder())
    const old = new Map(this.registry.map(bot => [bot.id, bot]))
    const names = new Map(next.map(bot => [bot.id, bot.name]))
    let removedAny = false
    for (const bot of this.registry) {
      if (names.get(bot.id) === bot.name) continue
      removedAny = true
      this.perBot.delete(bot.id)
      this.perBotAllItems.delete(bot.id)
      this.perBotWorks.delete(bot.id)
      this.itemTargets.delete(bot.id)
      this.botFailures.delete(bot.id)
      this.changedBots.delete(bot.name)
      this.changedBots.delete(bot.id)
    }
    this.registry = next.map((bot, index) => {
      const retained = old.get(bot.id)
      if (retained?.name === bot.name) {
        retained.slot = index
        return retained
      }
      this.changedBots.add(bot.name)
      return { ...bot, sessions: [], slot: index }
    })
    if (removedAny) this.rebuildWorkItems(Date.now())
  }

  private async refreshWorktrees() {
    const result = await this.cli.read(['worktree', 'ps', '--since', '6h', '--limit', '40', '--agent-wait'])
    const targets = new Map<string, Target>()
    const view = worktreesFrom(result, targets)
    if (!this.snapshot.sources.bots.at && !this.registry.length && result.otherBots) this.setBots(rows(result.otherBots))
    const observedBots = new Set<string>()
    for (const [owner, sessions] of view.grouped) {
      if (sessions.length > 0) observedBots.add(owner)
    }
    let otherBotsChanged = false
    if (Array.isArray(result.otherBots)) {
      const sigPairs: [string, string][] = []
      for (const entry of result.otherBots) {
        if (entry && typeof entry === 'object' && objectId(entry.id) && objectId(entry.name)) {
          observedBots.add(entry.id)
          observedBots.add(entry.name)
          sigPairs.push([entry.id, entry.name])
        }
      }
      const sig = JSON.stringify(sigPairs)
      if (this.lastOtherBotsSig !== undefined && this.lastOtherBotsSig !== sig) otherBotsChanged = true
      this.lastOtherBotsSig = sig
    }
    const hasUnknownBot = [...observedBots].some(owner =>
      !this.registry.some(bot => bot.id === owner || bot.name === owner) && !this.knownWorktreeBots.has(owner))
    this.knownWorktreeBots = observedBots
    if (hasUnknownBot || otherBotsChanged) this.lastTry.delete('bots')
    if (!view.partial || this.snapshot.sources.worktrees.at === null) {
      for (const [bot, activity] of view.activity) if (activity !== this.projected.activity.get(bot)) this.changedBots.add(bot)
      this.projected = view
      this.worktreeTargets = view.partial ? new Map() : targets
    }
    this.done('worktrees', view.partial)
  }

  private async refreshBots() {
    const result = await this.cli.read(['bot', 'list'])
    if (result.truncated || result.nextCursor || result.unreachable?.length) return this.done('bots', true)
    this.avatars.refresh()
    this.lastAvatarRefresh = Date.now()
    this.setBots(rows(result.bots))
    this.done('bots')
  }

  private async listItems(bot: Bot) {
    const collected = new Map<string, Item>()
    const targets = new Map<string, Target>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    let expected: number | undefined
    do {
      const args = ['bot', 'item', 'list', '--bot', bot.name, '--status', 'needs-you', '--limit', '100']
      const result = await this.cli.read(cursor ? [...args, '--cursor', cursor] : args)
      if (result.botId !== bot.id || result.truncated === true) throw new Error('清单不完整')
      const count = result.counts?.needs_you ?? result.counts?.['needs-you'] ?? 0
      if (!Number.isSafeInteger(count) || (expected !== undefined && expected !== count)) throw new Error('分页范围变化')
      expected = count
      for (const row of rows(result.items)) {
        const item = itemFrom(row, targets)
        if (item.botId !== bot.id || item.status !== 'needs-you' || collected.has(item.uid)) throw new Error('分页范围变化')
        collected.set(item.uid, item)
      }
      cursor = result.nextCursor
      if (cursor && (!objectId(cursor) || cursors.has(cursor) || cursors.size >= 40)) throw new Error('分页未完成')
      if (cursor) cursors.add(cursor)
    } while (cursor)
    if (expected !== collected.size) throw new Error('清单数量不完整')
    if (!this.registry.includes(bot)) return
    this.perBot.set(bot.id, [...collected.values()])
    this.itemTargets.set(bot.id, targets)
    for (const delivery of this.ledger.filter(d => d.botId === bot.id && ['delivered', 'unknown'].includes(d.state) && !collected.has(d.uid))) {
      try {
        const fresh = itemFrom((await this.cli.read(['bot', 'item', 'show', String(delivery.number)])).item)
        if (fresh.uid === delivery.uid && fresh.botId === bot.id && fresh.status !== 'needs-you') this.record({ ...delivery, state: 'processed' })
      } catch { /* A missing or unreadable item is not confirmation. */ }
    }
  }

  private async refreshItems(all: boolean) {
    if (!this.snapshot.sources.bots.at && !this.registry.length) return this.done('items', true)
    const changed = this.changedBots
    this.changedBots = new Set()
    const bots = this.registry.filter(bot => all || changed.has(bot.name) || changed.has(bot.id))
    for (const bot of bots) {
      if (!this.registry.includes(bot)) continue
      try {
        await this.listItems(bot)
        if (this.registry.includes(bot)) this.botFailures.delete(bot.id)
      } catch {
        if (this.registry.includes(bot)) this.botFailures.add(bot.id)
      }
    }
    const partial = this.snapshot.sources.bots.failed || this.registry.some(bot => this.botFailures.has(bot.id) || !this.perBot.has(bot.id))
    if (all || partial || !this.snapshot.sources.items.at) this.done('items', partial)
    else this.publish()
  }

  private async listBotAllItems(bot: Bot): Promise<any[]> {
    const collected = new Map<string, any>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    const horizonMs = 14 * 86_400_000
    const cutoff = Date.now() - horizonMs
    let page = 0
    let expectedOpen = 0
    do {
      const args = ['bot', 'item', 'list', '--bot', bot.name, '--all', '--limit', '100']
      const result = await this.cli.read(cursor ? [...args, '--cursor', cursor] : args)
      if (result.botId && result.botId !== bot.id) throw new Error('Bot 事项归属不匹配')
      if (result.truncated === true) throw new Error('事项清单被截断')
      if (page === 0 && result.counts && typeof result.counts === 'object') {
        const c = result.counts
        expectedOpen = (Number(c.needs_you ?? c['needs-you']) || 0)
          + (Number(c.in_progress ?? c['in-progress']) || 0)
          + (Number(c.waiting) || 0)
          + (Number(c.planned) || 0)
      }
      const list = rows(result.items ?? [])
      let oldestOnPage = Infinity
      for (const row of list) {
        if (!row.uid) continue
        collected.set(row.uid, row)
        const ts = parseTimestamp(row.lastActivityAt) ?? parseTimestamp(row.updatedAt) ?? parseTimestamp(row.createdAt) ?? 0
        if (ts > 0 && ts < oldestOnPage) oldestOnPage = ts
      }
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined
      page++
      const openFetched = [...collected.values()].filter(r => !['done', 'canceled', 'cancelled'].includes(String(r.status).toLowerCase())).length
      const needMoreForOpen = expectedOpen > 0 && openFetched < expectedOpen
      const needMoreForRecent = oldestOnPage >= cutoff && page < 2
      if (!cursor || cursors.has(cursor) || page >= 4 || (!needMoreForOpen && !needMoreForRecent)) break
      cursors.add(cursor)
    } while (cursor)
    return [...collected.values()]
  }

  private async listBotWorks(bot: Bot): Promise<RawWorkEntry[]> {
    const result = await this.cli.read(['bot', 'work', 'list', '--bot', bot.name])
    const rawList = Array.isArray(result.items) ? result.items
      : Array.isArray(result.works) ? result.works
      : Array.isArray(result.workers) ? result.workers
      : []
    return rows(rawList).map(entry => ({
      botId: bot.id,
      botName: bot.name,
      id: typeof entry.id === 'string' ? entry.id : undefined,
      dispatchId: typeof entry.dispatchId === 'string' ? entry.dispatchId : undefined,
      title: typeof entry.title === 'string' ? entry.title : undefined,
      state: typeof entry.state === 'string' ? entry.state : undefined,
      agent: typeof entry.agent === 'string' ? entry.agent : undefined,
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
      settledAt: entry.settledAt,
      summary: typeof entry.summary === 'string' ? entry.summary : undefined,
      reason: typeof entry.reason === 'string' ? entry.reason : undefined
    }))
  }

  private async listOrchestrationRuns(): Promise<RawOrchestrationRun[]> {
    const listRes = await this.cli.read(['orchestration', 'run-list', '--limit', '15', '--full'])
    const rawRuns = rows(listRes.runs ?? [])
    const runs: RawOrchestrationRun[] = []
    const cutoff = Date.now() - 14 * 86_400_000
    let fetchedTasks = 0
    for (const r of rawRuns) {
      const id = typeof r.id === 'string' ? r.id : ''
      if (!id) continue
      const createdAt = parseTimestamp(r.created_at ?? r.createdAt)
      const updatedAt = parseTimestamp(r.updated_at ?? r.updatedAt) ?? createdAt
      const tasks: RawOrchestrationRun['tasks'] = []
      if (fetchedTasks < 10 && (!updatedAt || updatedAt >= cutoff)) {
        fetchedTasks++
        const taskRes = await this.cli.read(['orchestration', 'task-list', '--run', id])
        for (const t of rows(taskRes.tasks ?? [])) {
          const tid = typeof t.id === 'string' ? t.id : ''
          if (!tid) continue
          tasks.push({
            id: tid,
            title: typeof t.title === 'string' ? t.title : (typeof t.task_title === 'string' ? t.task_title : tid),
            status: typeof t.status === 'string' ? t.status : 'dispatched',
            dispatchId: typeof t.dispatchId === 'string' ? t.dispatchId : (typeof t.dispatch_id === 'string' ? t.dispatch_id : undefined),
            createdAt: parseTimestamp(t.created_at ?? t.createdAt),
            completedAt: parseTimestamp(t.completed_at ?? t.completedAt),
            result: typeof t.result === 'string' ? t.result : undefined
          })
        }
      }
      runs.push({
        id,
        objective: typeof r.objective === 'string' ? r.objective : id,
        createdAt,
        updatedAt,
        tasks
      })
    }
    return runs
  }

  async refreshWorkItems() {
    if (this.workItemsRefreshing) return
    this.lastWorkItemsTry = Date.now()
    this.workItemsRefreshing = true
    this.snapshot.workItemsMeta = {
      syncedAt: this.workItemsSyncedAt,
      refreshing: true,
      errors: [...this.workItemsErrors],
      partial: this.workItemsPartial
    }
    this.publish()

    const errors: string[] = []
    let itemsSuccess = false
    let partial = false

    try {
      if (!this.registry.length) {
        errors.push('Bot 清单尚未就绪')
        partial = true
      } else {
        for (const bot of [...this.registry]) {
          if (!this.registry.includes(bot)) continue
          try {
            const list = await this.listBotAllItems(bot)
            if (this.registry.includes(bot)) {
              this.perBotAllItems.set(bot.id, list)
              itemsSuccess = true
            }
          } catch {
            partial = true
            errors.push(`事项读取异常（${bot.name}）`)
          }
          try {
            const works = await this.listBotWorks(bot)
            if (this.registry.includes(bot)) {
              this.perBotWorks.set(bot.id, works)
            }
          } catch {
            partial = true
            errors.push(`执行记录读取异常（${bot.name}）`)
          }
        }
      }

      try {
        this.cachedRuns = await this.listOrchestrationRuns()
      } catch {
        partial = true
        errors.push('编排目标读取异常，已保留上次快照')
      }

      if (itemsSuccess || !partial) {
        this.workItemsSyncedAt = Date.now()
      }
      this.workItemsErrors = errors
      this.workItemsPartial = partial
    } finally {
      this.workItemsRefreshing = false
      this.rebuildWorkItems(Date.now())
      this.publish()
    }
  }

  async refreshWorkItemsNow() {
    try {
      await this.refreshBots()
    } catch { /* Retain last bot registry on failure */ }
    try {
      await this.refreshItems(true)
    } catch { /* Retain last pending items on failure */ }
    await this.refreshWorkItems()
    return {
      workItemsMeta: this.snapshot.workItemsMeta,
      workItemsSummary: this.snapshot.workItemsSummary
    }
  }

  setPin(idOrNumber: string, pinned: boolean) {
    const clean = idOrNumber.trim()
    const target = (this.snapshot.workItems ?? []).find(it => it.uid === clean || String(it.number) === clean)
      ?? this.snapshot.items.find(it => it.uid === clean || String(it.number) === clean)
    if (!target) throw new HttpError(404, '当前快照里没有此事项')
    if (pinned) {
      this.pinnedIds.add(target.uid)
    } else {
      this.pinnedIds.delete(target.uid)
      this.pinnedIds.delete(String(target.number))
    }
    saveJson(this.pinnedStorage, { pinned: [...this.pinnedIds] })
    this.rebuildWorkItems(Date.now())
    this.publish()
    return { uid: target.uid, number: target.number, pinned }
  }

  async detail(number: number) {
    const listedItem = this.snapshot.items.find(item => item.number === number)
    const listedWork = (this.snapshot.workItems ?? []).find(item => item.number === number)
    const listed = listedItem
      ? { uid: listedItem.uid, botId: listedItem.botId, chatId: listedItem.chatId, focus: listedItem.focus }
      : listedWork
        ? { uid: listedWork.uid, botId: listedWork.botId, chatId: listedWork.chatId, focus: listedWork.focus }
        : undefined
    if (!listed) throw new HttpError(404, '当前快照里没有此事项')
    const detail = detailFrom(await this.cli.read(['bot', 'item', 'show', String(number)]))
    if (detail.uid !== listed.uid || detail.botId !== listed.botId) throw new HttpError(409, '事项归属已变化')
    return { ...detail, focus: detail.chatId === listed.chatId ? listed.focus : undefined }
  }

  async focus(key: unknown, valid: () => boolean) {
    if (typeof key !== 'string') throw new HttpError(400, '无效聚焦目标')
    return this.cli.queue.run(async () => {
      if (!valid()) throw new HttpError(401, '设备已撤销')
      const target = this.worktreeTargets.get(key)
        ?? [...this.itemTargets.values()].map(map => map.get(key)).find(Boolean)
        ?? this.workItemTargets.get(key)
      if (!target) throw new HttpError(404, '当前快照里没有此聚焦目标')
      const args = targetArgs(target)
      const wake = await this.cli.system('/usr/bin/caffeinate', ['-u', '-t', '2'])
      if (wake.code !== 0) throw new HttpError(502, 'Mac 唤屏请求失败')
      if (!valid()) throw new HttpError(401, '设备已撤销')
      await this.cli.result(args)
      const open = await this.cli.system('/usr/bin/open', ['-a', 'Orca'])
      if (open.code !== 0) throw new HttpError(502, 'Orca 内切换已请求，Mac 前台请求失败')
      return { message: '已请求 Mac 切换 · 锁屏时请在 Mac 解锁' }
    })
  }

  async openLink(rawUrl: unknown, valid: () => boolean) {
    const safeUrl = sanitizeDeepLink(rawUrl)
    if (!safeUrl) throw new HttpError(422, '仅支持 http(s):// 或 orca:// 安全链接')
    return this.cli.queue.run(async () => {
      if (!valid()) throw new HttpError(401, '设备已撤销')
      const wake = await this.cli.system('/usr/bin/caffeinate', ['-u', '-t', '2'])
      if (wake.code !== 0) throw new HttpError(502, 'Mac 唤屏请求失败')
      if (!valid()) throw new HttpError(401, '设备已撤销')
      const open = await this.cli.system('/usr/bin/open', [safeUrl])
      if (open.code !== 0) throw new HttpError(502, 'Mac 打开链接失败')
      return { message: '已请求 Mac 打开链接 · 锁屏时请在 Mac 解锁' }
    })
  }

  private record(delivery: Delivery) {
    const next = [...this.ledger.filter(d => eventKey(d) !== eventKey(delivery)), delivery]
    saveJson(this.storage, next)
    this.ledger = next
    this.publish()
  }

  async decide(number: number, decision: Decision, valid: () => boolean, remote = false) {
    const listedItem = this.snapshot.items.find(item => item.number === number)
    const listedWork = !listedItem ? (this.snapshot.workItems ?? []).find(item => item.number === number) : undefined
    const listed = listedItem
      ?? (listedWork ? {
        uid: listedWork.uid, number: listedWork.number, botId: listedWork.botId,
        owner: listedWork.botName, title: listedWork.title, status: listedWork.status,
        version: listedWork.version, lastEventId: listedWork.lastEventId,
        chatId: listedWork.chatId, focus: listedWork.focus, updatedAt: listedWork.updatedAt
      } : undefined)
    if (!listed) throw new HttpError(409, '待办已变化，请刷新后重新确认')
    const key = eventKey(listed)
    if (this.inFlight.has(key)) throw new HttpError(409, '同一版本正在发送')
    this.inFlight.add(key)
    try {
      return await this.cli.queue.run(async () => {
        if (!valid()) throw new HttpError(401, '设备已撤销')
        const current = detailFrom(await this.cli.result(['bot', 'item', 'show', String(number)]))
        if (current.uid !== listed.uid || current.botId !== listed.botId || current.owner !== listed.owner
          || current.chatId !== listed.chatId || !matches(current, decision)) {
          this.changedBots.add(listed.owner)
          return { conflict: true as const, latest: current.uid === listed.uid && current.botId === listed.botId ? current : undefined }
        }
        const prior = this.ledger.find(d => eventKey(d) === eventKey(current))
        if (prior && prior.state !== 'failed') return { delivery: prior }
        const body = makeBody(current, decision.answers)
        if (!body || Buffer.byteLength(body) > 48 * 1024) throw new HttpError(422, '答复、题序或选项无效')
        const chats = await this.cli.result(['bot', 'chats', '--bot', current.owner, '--all'])
        if (!rows(chats.chats).some(chat => rawChat(chat.id) === current.chatId && chat.closed !== true)) {
          throw new HttpError(409, '所属聊天无法确认，请到 Mac 核对')
        }
        const latest = detailFrom(await this.cli.result(['bot', 'item', 'show', String(number)]))
        if (latest.uid !== current.uid || latest.botId !== current.botId || latest.owner !== current.owner
          || latest.chatId !== current.chatId || !matches(latest, decision) || makeBody(latest, decision.answers) !== body) {
          this.changedBots.add(listed.owner)
          return { conflict: true as const, latest: latest.uid === current.uid && latest.botId === current.botId ? latest : undefined }
        }
        if (!valid()) throw new HttpError(401, '设备已撤销')
        const delivery: Delivery = {
          uid: latest.uid, number: latest.number, botId: latest.botId, version: latest.version,
          lastEventId: latest.lastEventId, at: Date.now(), state: 'sending'
        }
        this.record(delivery)
        const run = await this.cli.raw(['orchestration', 'send', '--to', 'bot:' + latest.owner, '--item',
          String(latest.number), '--type', 'handoff', '--from', 'orca-deck', '--subject',
          (remote ? 'ORCA DECK (Remote)' : 'ORCA DECK') + ' · 事项 #' + latest.number + ' 答复', '--body-file', '-'], remote ? 'ORCA DECK (Remote)\n' + body : body)
        const final = { ...delivery, ...receipt(run) }
        this.record(final)
        this.changedBots.add(listed.owner)
        this.lastWorkItemsTry = 0
        return { delivery: final }
      })
    } finally { this.inFlight.delete(key) }
  }
}
