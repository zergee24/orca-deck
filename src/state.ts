import {
  botMaxRunningElapsedMs, botStalledSilentMs, classifyToolAction, formatDuration, isSessionStalled,
  sessionElapsedMs, sessionSilentMs, summarizeRunningBot, toolActionLabel, toolActionSessionLabel,
  type RunningBotSummary
} from '../shared/activity.ts'
import {
  lightOrder, STALL_THRESHOLD_MS, stateText,
  type Answer, type Bot, type ContextLensSnapshot, type DeckSignalView, type Detail, type Item, type Light, type Quota, type Session, type SignalsSnapshot, type Telemetry, type Window
} from '../shared/types.ts'

export {
  botMaxRunningElapsedMs, botStalledSilentMs, classifyToolAction, formatDuration, isSessionStalled,
  sessionElapsedMs, sessionSilentMs, STALL_THRESHOLD_MS, summarizeRunningBot, toolActionLabel, toolActionSessionLabel,
  type RunningBotSummary
}

export const ERROR_ALERT_TTL_MS = 90 * 60_000
export const ACKED_ERRORS_KEY = 'deck:acked-errors'
export const MOTION_PREF_KEY = 'deck:motion-pref'
export type AckedErrors = Record<string, number>
export type MotionPref = 'auto' | 'force'

export function normalizeMotionPref(raw: unknown): MotionPref {
  return raw === 'force' ? 'force' : 'auto'
}

export function nextMotionPref(current: MotionPref): MotionPref {
  return current === 'force' ? 'auto' : 'force'
}

export function readMotionPref(): MotionPref {
  try {
    const raw = localStorage.getItem(MOTION_PREF_KEY)
    if (raw === 'force') return 'force'
    if (raw === 'auto') return 'auto'
    return normalizeMotionPref(JSON.parse(raw ?? 'null'))
  } catch {
    return 'auto'
  }
}

export function isTelemetryEmpty(telemetry: Telemetry): boolean {
  const { codex, agy, claude } = telemetry.byProvider
  return (telemetry.totalTokPerSec ?? 0) === 0
    && codex.tokPerSec === 0
    && agy.tokPerSec === 0
    && claude.tokPerSec === 0
    && codex.samples === 0
    && agy.samples === 0
    && claude.samples === 0
    && telemetry.today.outputTokens === 0
    && telemetry.today.inputTokens === 0
    && telemetry.today.cacheReadTokens === 0
}

export function isAlertableErrorSession(session: Session, now?: number, ttlMs = ERROR_ALERT_TTL_MS): boolean {
  if (session.light !== 'error' || session.historicalError) return false
  if (now !== undefined && session.at !== undefined && now - session.at > ttlMs) return false
  return true
}

export function sessionsAlertErrorAt(sessions: readonly Session[], now?: number, ttlMs = ERROR_ALERT_TTL_MS): number | null {
  let latest: number | null = null
  for (const session of sessions) {
    if (!isAlertableErrorSession(session, now, ttlMs)) continue
    const ts = session.at ?? 0
    if (latest === null || ts > latest) latest = ts
  }
  return latest
}

export const botAlertErrorAt = (bot: Pick<Bot, 'sessions'>, now?: number, ttlMs = ERROR_ALERT_TTL_MS): number | null =>
  sessionsAlertErrorAt(bot.sessions, now, ttlMs)

export function isBotErrorAcked(
  bot: Pick<Bot, 'id' | 'sessions'>,
  ackedErrors?: AckedErrors,
  now?: number,
  ttlMs = ERROR_ALERT_TTL_MS
): boolean {
  if (!ackedErrors) return false
  const lastErrorAt = botAlertErrorAt(bot, now, ttlMs)
  if (lastErrorAt === null) return false
  const ackedAt = ackedErrors[bot.id]
  return typeof ackedAt === 'number' && Number.isFinite(ackedAt) && ackedAt >= lastErrorAt
}

export function acknowledgeBotError(
  ackedErrors: AckedErrors,
  botId: string,
  sessions: readonly Session[],
  now?: number,
  ttlMs = ERROR_ALERT_TTL_MS
): AckedErrors {
  const errAt = sessionsAlertErrorAt(sessions, now, ttlMs)
  if (errAt === null) return ackedErrors
  const prev = ackedErrors[botId]
  if (typeof prev === 'number' && Number.isFinite(prev) && prev >= errAt) return ackedErrors
  return { ...ackedErrors, [botId]: errAt }
}

export function botLight(
  bot: Bot,
  items: Item[],
  ackedErrors?: AckedErrors,
  now?: number,
  ttlMs = ERROR_ALERT_TTL_MS
): Light {
  if (items.some(item => item.botId === bot.id)) return 'needs'
  const errorActive = botAlertErrorAt(bot, now, ttlMs) !== null && !isBotErrorAcked(bot, ackedErrors, now, ttlMs)
  return lightOrder.find(color => {
    if (color === 'error') return errorActive
    return bot.sessions.some(session => session.light === color)
  }) ?? 'idle'
}

export const botRunningCount = (bot: Pick<Bot, 'sessions'>): number =>
  bot.sessions.filter(session => session.light === 'running').length

export type FaultSource =
  | { kind: 'bot'; bot: Bot; at: number | null }
  | { kind: 'signal'; signal: DeckSignalView; label: string }

export type FaultSummary = {
  total: number
  botCount: number
  signalCount: number
  sources: FaultSource[]
}

export function summarizeFaults(
  bots: readonly Bot[],
  items: Item[],
  signals: SignalsSnapshot | undefined,
  ackedErrors?: AckedErrors,
  now?: number,
  ttlMs = ERROR_ALERT_TTL_MS
): FaultSummary {
  const sources: FaultSource[] = []
  let botCount = 0
  for (const bot of bots) {
    if (botLight(bot, items, ackedErrors, now, ttlMs) === 'error') {
      botCount++
      sources.push({ kind: 'bot', bot, at: botAlertErrorAt(bot, now, ttlMs) })
    }
  }
  const signalErrors = (signals?.items ?? []).filter(sig => sig.effectiveStatus === 'error')
  for (const sig of signalErrors) {
    sources.push({ kind: 'signal', signal: sig, label: `态势 · ${sig.title}` })
  }
  const signalCount = signalErrors.length
  return {
    total: botCount + signalCount,
    botCount,
    signalCount,
    sources
  }
}

export type SignalTabBadge = {
  tone: 'silent' | 'warn' | 'error'
  count: number
}

export function signalTabBadge(signals: SignalsSnapshot | undefined): SignalTabBadge {
  if (!signals) return { tone: 'silent', count: 0 }
  if (signals.summary.error > 0) return { tone: 'error', count: signals.summary.error }
  const warnish = signals.summary.warn + signals.summary.stale + signals.summary.unknown
  if (warnish > 0) return { tone: 'warn', count: warnish }
  return { tone: 'silent', count: 0 }
}
export const tileTone = (light: Light, seen: boolean): Light => light === 'unread' && seen ? 'idle' : light
export const primaryText = (light: Light) => stateText[light === 'unread' ? 'idle' : light]
export const tileStateLabel = (light: Light, runningSessions: number, elapsedText?: string): string => {
  if (light === 'running') {
    if (runningSessions >= 2) return `${primaryText(light)} · ${runningSessions}`
    if (elapsedText) return `${primaryText(light)} · ${elapsedText}`
  }
  return primaryText(light)
}

export const MOBILE_LAYOUT_MAX_WIDTH = 760

export function isMobileViewport(viewportWidth: number): boolean {
  return viewportWidth <= MOBILE_LAYOUT_MAX_WIDTH
}

export type BotGridLayout = {
  cols: 1 | 2 | 3
  rows: 0 | 2 | 3
  pageSize: number
  stacked: boolean
}

export function resolveBotGridLayout(viewportWidth: number, viewportHeight: number, stageWidth?: number): BotGridLayout {
  if (viewportWidth > 920) return { cols: 3, rows: 2, pageSize: 6, stacked: false }
  if (isMobileViewport(viewportWidth) || (stageWidth !== undefined && stageWidth > 0 && stageWidth < 312)) {
    return { cols: 1, rows: 0, pageSize: Number.POSITIVE_INFINITY, stacked: true }
  }
  const rows: 2 | 3 = viewportHeight >= 640 ? 3 : 2
  return { cols: 2, rows, pageSize: 2 * rows, stacked: false }
}

export function formatChannelTag(channel: string, detail?: string | null): string {
  const head = channel.trim()
  const tail = detail?.trim() ?? ''
  if (!head) return tail
  return tail ? `${head} · ${tail}` : head
}

export type SpeedTier = 'idle' | 'waiting' | 'unavailable' | 'cool' | 'steady' | 'warm' | 'hot'
export type SpeedMotionDurations = {
  aurora: number
  auroraCounter: number
  sheen: number
  orb: number
  orbSwirl: number
}
export type SpeedDisplay = { text: string; tier: SpeedTier; active: boolean; animated: boolean }

export function speedDisplay(telemetry?: Telemetry): SpeedDisplay {
  if (!telemetry) return { text: '0', tier: 'idle', active: false, animated: false }
  if (telemetry.phase === 'unavailable') return { text: '—', tier: 'unavailable', active: false, animated: false }
  if (telemetry.phase === 'waiting') return { text: '···', tier: 'waiting', active: false, animated: true }
  const val = telemetry.totalTokPerSec
  if (val === null || !Number.isFinite(val)) return { text: '—', tier: 'unavailable', active: false, animated: false }
  const rounded = Math.max(0, Math.round(val))
  if (telemetry.phase === 'idle' || rounded === 0) return { text: '0', tier: 'idle', active: false, animated: false }
  if (rounded < 80) return { text: String(rounded), tier: 'cool', active: true, animated: true }
  if (rounded < 220) return { text: String(rounded), tier: 'steady', active: true, animated: true }
  if (rounded < 380) return { text: String(rounded), tier: 'warm', active: true, animated: true }
  return { text: String(rounded), tier: 'hot', active: true, animated: true }
}

export const DEEP_SEA_SPEED_MOTION: Readonly<SpeedMotionDurations> = {
  aurora: 18,
  auroraCounter: 24,
  sheen: 16,
  orb: 12,
  orbSwirl: 16
}

export function speedMotionDurations(tier: SpeedTier): SpeedMotionDurations {
  switch (tier) {
    case 'waiting':
    case 'cool':
    case 'steady':
    case 'warm':
    case 'hot':
      return { ...DEEP_SEA_SPEED_MOTION }
    default:
      return { aurora: 0, auroraCounter: 0, sheen: 0, orb: 0, orbSwirl: 0 }
  }
}

export function formatTokens(count: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(count) ? count : 0))
  if (safe >= 100_000_000) return `${(safe / 1_000_000).toFixed(0)}M`
  if (safe >= 10_000_000) return `${(safe / 1_000_000).toFixed(1)}M`
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(2)}M`
  if (safe >= 10_000) return `${(safe / 1_000).toFixed(1)}K`
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(2)}K`
  return String(safe)
}

export function formatCacheHitRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '—'
  const clamped = Math.min(100, Math.max(0, rate))
  return `${Number.isInteger(clamped) ? clamped : clamped.toFixed(1)}%`
}

export type RunningMotionDurations = {
  aurora: number
  sheen: number
  halo: number
  dot: number
}

export function runningMotionDurations(runningSessions: number): RunningMotionDurations {
  const count = Math.max(1, Math.floor(Number.isFinite(runningSessions) ? runningSessions : 1))
  if (count === 1) return { aurora: 5.4, sheen: 4.8, halo: 4.4, dot: 4.2 }
  if (count === 2) return { aurora: 4.3, sheen: 3.8, halo: 3.5, dot: 3.3 }
  if (count === 3) return { aurora: 3.5, sheen: 3.1, halo: 2.8, dot: 2.6 }
  return { aurora: 2.8, sheen: 2.4, halo: 2.2, dot: 2.0 }
}
export const isOffline = (now: number, last: number) => now - last >= 30_000
export type Draft = { picks: number[]; text: string; custom: boolean }
export const emptyDraft: Draft = { picks: [], text: '', custom: false }

export function editDraft(text: string): Draft { return { picks: [], text, custom: true } }

export function pickDraft(before: Draft, index: number, multi: boolean): Draft {
  const existing = before.picks.includes(index)
  const picks = existing ? before.picks.filter(pick => pick !== index) : multi ? [...before.picks, index] : [index]
  return { picks: picks.sort((a, b) => a - b), text: '', custom: false }
}

export function answers(detail: Detail, drafts: Draft[]): Answer[] {
  return Array.from({ length: detail.asks.length || 1 }, (_, index) => {
    const draft = drafts[index] ?? emptyDraft
    return draft.custom ? { index, text: draft.text } : { index, options: draft.picks }
  })
}

export type QuotaWindowKey = 'session' | 'weekly' | 'monthly'
export type QuotaLevel = 'ok' | 'warn' | 'low' | 'none'
export type TightestWindow = { key: QuotaWindowKey; label: '短窗' | '周窗' | '月窗'; window: Window; level: QuotaLevel }

const quotaWindows: readonly { key: QuotaWindowKey; label: '短窗' | '周窗' | '月窗' }[] = [
  { key: 'session', label: '短窗' },
  { key: 'weekly', label: '周窗' },
  { key: 'monthly', label: '月窗' }
]

export function quotaLevel(window: Window | null): QuotaLevel {
  if (!window) return 'none'
  if (window.remaining <= 20) return 'low'
  if (window.remaining <= 40) return 'warn'
  return 'ok'
}

export function tightestQuotaWindow(quota: Quota): TightestWindow | null {
  let best: TightestWindow | null = null
  for (const entry of quotaWindows) {
    const window = quota[entry.key]
    if (!window) continue
    if (!best || window.remaining < best.window.remaining) {
      best = { ...entry, window, level: quotaLevel(window) }
    }
  }
  return best
}

export function worstQuotaLevel(quotas: readonly Quota[]): QuotaLevel {
  const levels = quotas.map(quota => tightestQuotaWindow(quota)?.level ?? 'none')
  if (levels.includes('low')) return 'low'
  if (levels.includes('warn')) return 'warn'
  if (levels.includes('ok')) return 'ok'
  return 'none'
}

export type NeedsStatusKind = 'pending' | 'clear' | 'unverified'
export function needsStatusKind(itemsCount: number, hasItems: boolean, failed: boolean): NeedsStatusKind {
  if (itemsCount > 0) return 'pending'
  return hasItems && !failed ? 'clear' : 'unverified'
}

export type AutoProgress = { ratio: number; imminent: boolean; due: boolean }
const AUTO_HORIZON_MS = 12 * 3_600_000
const AUTO_IMMINENT_MS = 10 * 60_000
export function automationProgress(now: number, next: number | null): AutoProgress | null {
  if (next === null) return null
  const remaining = next - now
  if (remaining <= 0) return { ratio: 1, imminent: true, due: true }
  return {
    ratio: Math.max(0.08, Math.min(1, 1 - remaining / AUTO_HORIZON_MS)),
    imminent: remaining <= AUTO_IMMINENT_MS,
    due: false
  }
}

export function dragDotProgress(offsetX: number, stageWidth: number): number {
  if (offsetX === 0) return 0
  const span = Math.max(160, stageWidth * 0.45)
  return Math.max(-1, Math.min(1, -offsetX / span))
}

export function compactSessionTitle(title: string, peers: readonly string[], maxLen = 46): { display: string; compacted: boolean } {
  const clean = title.trim() || '会话'
  if (clean.length <= maxLen) return { display: clean, compacted: false }
  let shared = 0
  for (const peer of peers) {
    const other = peer.trim()
    if (!other || other === clean) continue
    let i = 0
    const cap = Math.min(clean.length, other.length)
    while (i < cap && clean[i] === other[i]) i++
    if (i >= 10 && i > shared) shared = i
  }
  if (shared >= 10 && clean.length - shared >= 6) {
    const headLen = Math.min(10, Math.max(6, Math.floor(maxLen * 0.22)))
    const tailBudget = Math.max(18, maxLen - headLen - 1)
    const uniqueTail = clean.slice(shared).trimStart()
    const tail = uniqueTail.length <= tailBudget ? uniqueTail : clean.slice(-tailBudget)
    return { display: `${clean.slice(0, headLen)}…${tail}`, compacted: true }
  }
  const head = Math.floor((maxLen - 1) * 0.56)
  const tail = maxLen - 1 - head
  return { display: `${clean.slice(0, head)}…${clean.slice(-tail)}`, compacted: true }
}

export const PIXEL_SHIFT_INTERVAL_MS = 3 * 60_000
export const PIXEL_SHIFT_PATH: readonly (readonly [number, number])[] = [
  [0, 0],
  [3, 0],
  [3, 3],
  [0, 3],
  [-3, 3],
  [-3, 0],
  [-3, -3],
  [0, -3],
  [3, -3]
]
export function pixelShiftAt(step: number): readonly [number, number] {
  const count = PIXEL_SHIFT_PATH.length
  const index = ((Math.trunc(step) % count) + count) % count
  return PIXEL_SHIFT_PATH[index]
}

export function stored<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback } catch { return fallback }
}
export function store(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* Private mode may deny persistence. */ }
}

export const LENS_PAUSED_KEY = 'deck:lens-paused'
export const LENS_PERM_DISMISSED_KEY = 'deck:lens-perm-dismissed'
export const P1_IDLE_RELEASE_MS = 3 * 60_000

export type RightRailPriority = 'privacy' | 'P1' | 'P2' | 'P3' | 'P4'

export type RightRailSelection =
  | { type: 'item'; number: number }
  | { type: 'workItem'; number: number }
  | { type: 'bot'; id: string }
  | { type: 'signal'; id: string }
  | { type: 'lens' }
  | { type: 'quota' | 'auto' | 'standalone' | 'needs' | 'telemetry' | 'faults' }

export type RightRailArbitration = {
  priority: RightRailPriority
  effectiveSelection: RightRailSelection
  showLensSlot: boolean
  showLensCue: boolean
  cueLens: ContextLensSnapshot | null
  activeLens: ContextLensSnapshot | null
}

export function isLensPresent(lens: ContextLensSnapshot | null | undefined): lens is ContextLensSnapshot {
  return Boolean(lens && lens.enabled && lens.active && lens.matches.length > 0)
}

export function isSameRightRailSelection(
  a: RightRailSelection | undefined,
  b: RightRailSelection
): boolean {
  if (!a) return false
  if ((a.type === 'item' || a.type === 'workItem') && (b.type === 'item' || b.type === 'workItem')) {
    return a.number === b.number
  }
  if (a.type !== b.type) return false
  switch (a.type) {
    case 'bot':
      return b.type === 'bot' && a.id === b.id
    case 'signal':
      return b.type === 'signal' && a.id === b.id
    default:
      return true
  }
}

export function toggleRightRailSelection(
  current: RightRailSelection | undefined,
  target: RightRailSelection
): RightRailSelection | undefined {
  return isSameRightRailSelection(current, target) ? undefined : target
}

export function resolveRightRailArbitration(input: {
  privacy: boolean
  selection: RightRailSelection | undefined
  items: readonly Item[]
  liveLens: ContextLensSnapshot | undefined
  pinnedLens: ContextLensSnapshot | null
  lensPaused: boolean
}): RightRailArbitration {
  const { privacy, selection, items, liveLens, pinnedLens, lensPaused } = input
  const hasLive = !lensPaused && isLensPresent(liveLens)
  const displayLens = !lensPaused
    ? (isLensPresent(pinnedLens) ? pinnedLens : (hasLive ? liveLens! : null))
    : null

  if (privacy) {
    const fallback: RightRailSelection = selection && selection.type !== 'lens'
      ? selection
      : (items[0] ? { type: 'item', number: items[0].number } : { type: 'needs' })
    return {
      priority: 'privacy',
      effectiveSelection: fallback,
      showLensSlot: false,
      showLensCue: false,
      cueLens: null,
      activeLens: null
    }
  }

  if (selection) {
    if (selection.type === 'lens') {
      if (displayLens) {
        return {
          priority: 'P1',
          effectiveSelection: { type: 'lens' },
          showLensSlot: false,
          showLensCue: false,
          cueLens: null,
          activeLens: displayLens
        }
      }
    } else {
      const cueSource = hasLive ? liveLens! : (isLensPresent(pinnedLens) && !lensPaused ? pinnedLens : null)
      return {
        priority: 'P1',
        effectiveSelection: selection,
        showLensSlot: true,
        showLensCue: Boolean(cueSource),
        cueLens: cueSource,
        activeLens: displayLens
      }
    }
  }

  if (items.length > 0) {
    const cueSource = hasLive ? liveLens! : (isLensPresent(pinnedLens) && !lensPaused ? pinnedLens : null)
    return {
      priority: 'P2',
      effectiveSelection: { type: 'item', number: items[0].number },
      showLensSlot: true,
      showLensCue: Boolean(cueSource),
      cueLens: cueSource,
      activeLens: displayLens
    }
  }

  if (displayLens) {
    return {
      priority: 'P3',
      effectiveSelection: { type: 'lens' },
      showLensSlot: false,
      showLensCue: false,
      cueLens: null,
      activeLens: displayLens
    }
  }

  return {
    priority: 'P4',
    effectiveSelection: { type: 'needs' },
    showLensSlot: false,
    showLensCue: false,
    cueLens: null,
    activeLens: null
  }
}
