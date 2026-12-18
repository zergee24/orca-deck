export type DeckMode = 'adb' | 'browser'
export type Light = 'needs' | 'error' | 'unread' | 'running' | 'waiting' | 'idle' | 'unknown'
export const STALL_THRESHOLD_MS = 6 * 60_000
export type Session = {
  key: string; title: string; light: Light; unread: boolean; at?: number; revision: string; focus?: string;
  historicalError?: boolean;
  startedAt?: number;
  activityAt?: number;
  stalled?: boolean;
  toolName?: string;
  actionLabel?: string;
}
export const lightOrder: readonly Light[] = ['needs', 'running', 'error', 'waiting', 'unread', 'idle', 'unknown']
export const compareSessions = (a: Session, b: Session) =>
  lightOrder.indexOf(a.light) - lightOrder.indexOf(b.light)
  || (a.light === 'running' && b.light === 'running'
    ? (Number(Boolean(b.stalled)) - Number(Boolean(a.stalled)))
      || (a.stalled && b.stalled ? (a.activityAt ?? a.at ?? 0) - (b.activityAt ?? b.at ?? 0) : 0)
    : 0)
  || (b.at ?? 0) - (a.at ?? 0)
export type Provider = 'codex' | 'agy' | 'claude'
export type TelemetryPhase = 'active' | 'waiting' | 'idle' | 'unavailable'
export type ProviderTelemetry = {
  tokPerSec: number;
  todayOutput: number;
  todayInput: number;
  todayCacheRead: number;
  samples: number;
}
export type TelemetryPoint = { at: number; tokPerSec: number }
export type TelemetryToday = {
  outputTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number | null;
  history: TelemetryPoint[];
}
export type Telemetry = {
  phase: TelemetryPhase;
  totalTokPerSec: number | null;
  byProvider: Record<Provider, ProviderTelemetry>;
  today: TelemetryToday;
  updatedAt: number;
  scannedDirs?: number;
}
export function emptyTelemetry(now = Date.now(), phase: TelemetryPhase = 'idle'): Telemetry {
  return {
    phase,
    totalTokPerSec: phase === 'idle' ? 0 : null,
    byProvider: {
      codex: { tokPerSec: 0, todayOutput: 0, todayInput: 0, todayCacheRead: 0, samples: 0 },
      agy: { tokPerSec: 0, todayOutput: 0, todayInput: 0, todayCacheRead: 0, samples: 0 },
      claude: { tokPerSec: 0, todayOutput: 0, todayInput: 0, todayCacheRead: 0, samples: 0 }
    },
    today: { outputTokens: 0, inputTokens: 0, cacheReadTokens: 0, cacheHitRate: null, history: [] },
    updatedAt: now
  }
}
export type BotAvatar = { kind: 'upload' | 'mascot' | 'fallback'; url?: string; fallback: string }
export type Bot = { id: string; name: string; slot: number; sessions: Session[]; avatar?: BotAvatar }
export type Item = {
  uid: string; number: number; botId: string; owner: string; title: string; status: string;
  version: number; lastEventId: string; chatId: string; focus?: string; updatedAt: number;
}
export type Option = { label: string; detail: string; recommended: boolean }
export type Ask = { text: string; options: Option[]; multi: boolean }
export type WorkItemStatus = 'needs-you' | 'in-progress' | 'waiting' | 'planned' | 'done' | 'canceled'
export type WorkItemTag =
  | 'needs_confirm'
  | 'needs_decision'
  | 'blocked'
  | 'in_progress'
  | 'waiting_external'
  | 'unhandled'
  | 'dispatched'
  | 'needs_verify'
  | 'done_today'
  | 'done'

export const WORK_ITEM_OPEN_TAGS: readonly WorkItemTag[] = [
  'needs_decision',
  'needs_confirm',
  'blocked',
  'in_progress',
  'waiting_external',
  'unhandled',
  'dispatched',
  'needs_verify'
] as const

export const WORK_ITEM_BOARD_TAGS: readonly WorkItemTag[] = [
  ...WORK_ITEM_OPEN_TAGS,
  'done_today'
] as const

export const workItemTagMeta: Record<WorkItemTag, { label: string; short: string; tone: Light | 'ok' | 'stall' }> = {
  needs_confirm: { label: '需我确认', short: '需确认', tone: 'needs' },
  needs_decision: { label: '待决策', short: '待决策', tone: 'needs' },
  blocked: { label: '执行受阻', short: '受阻', tone: 'error' },
  in_progress: { label: '处理中', short: '处理中', tone: 'running' },
  waiting_external: { label: '等待外部条件', short: '等外部', tone: 'waiting' },
  unhandled: { label: '未处理', short: '未处理', tone: 'idle' },
  dispatched: { label: '已派发', short: '已派发', tone: 'unread' },
  needs_verify: { label: '待核实', short: '待核实', tone: 'stall' },
  done_today: { label: '今日完成', short: '今日完成', tone: 'ok' },
  done: { label: '已结项', short: '已结项', tone: 'ok' }
}

export type WorkItemLink = {
  kind: string
  ref: string
  title?: string
  state?: string
}

export type WorkItemExecution = {
  id: string
  dispatchId?: string
  title: string
  state: string
  agent?: string
  failed: boolean
  blocked: boolean
  active: boolean
  completed: boolean
  startedAt: number | null
  updatedAt: number | null
  settledAt: number | null
  summary?: string
  source: 'link' | 'work' | 'orchestration'
  runId?: string
}

export type WorkItemStepProgress = {
  completed: number
  total: number
}

export type WorkItemRecord = {
  id: string
  uid: string
  number: number
  version: number
  lastEventId: string
  title: string
  botId: string
  botName: string
  chatId: string
  chatTitle: string
  focus?: string
  status: WorkItemStatus
  isOpen: boolean
  stage: string
  nextStep: string
  doneMeans: string
  description: string
  closeNote: string
  hasQuestion: boolean
  hasDecisionChoices: boolean
  questionText: string
  links: WorkItemLink[]
  tags: WorkItemTag[]
  executions: WorkItemExecution[]
  stepProgress: WorkItemStepProgress | null
  failedCount: number
  blockedCount: number
  createdAt: number
  updatedAt: number
  closedAt: number | null
  staleOver24h: boolean
  pinned: boolean
}

export type OrchestrationGoal = {
  id: string
  objective: string
  completed: number
  total: number
  failedCount: number
  blockedCount: number
  runningCount: number
  updatedAt: number
  createdAt: number
  linkedItemNumber: number | null
  linkedItemUid: string | null
  linkedItemTitle: string | null
}

export type WorkItemsSummary = {
  openCount: number
  todayCompletedCount: number
  byTag: Record<WorkItemTag, number>
}

export type WorkItemsMeta = {
  syncedAt: number | null
  refreshing: boolean
  errors: string[]
  partial: boolean
}

export type ItemEventSummary = {
  id: string
  kind: string
  at: number | null
  text: string
}

export type Detail = Item & {
  context: string; question: string; questionEvent: string; asks: Ask[]; answerable: boolean;
  questionFingerprint?: string;
  doneMeans?: string;
  description?: string;
  closeNote?: string;
  waitText?: string;
  chatTitle?: string;
  createdAt?: number;
  closedAt?: number | null;
  links?: WorkItemLink[];
  events?: ItemEventSummary[];
}
export type Answer = { index: number; options: number[] } | { index: number; text: string }
export type Decision = {
  version: number;
  lastEventId: string;
  questionEvent: string;
  questionFingerprint?: string;
  answers: Answer[];
}
export type DeliveryState = 'sending' | 'delivered' | 'processed' | 'failed' | 'unknown'
export type Delivery = {
  uid: string; number: number; botId: string; version: number; lastEventId: string; state: DeliveryState; at: number;
  messageId?: string; requestId?: string;
}
export type Window = { remaining: number; minutes: number | null; resetsAt: number | null }
export type QuotaBucket = Window & { id: string; group: string; label: string }
export type Quota = {
  name: string; updatedAt: number | null; session: Window | null; weekly: Window | null; monthly: Window | null;
  buckets?: QuotaBucket[];
}
export type Automation = { id: string; name: string; next: number | null; mode: string }
export type Source = 'worktrees' | 'items' | 'automations' | 'quota' | 'bots'
export type Freshness = { at: number | null; failed: boolean }
export type MicStatus = {
  supported: boolean;
  available: boolean;
  active: boolean;
  deviceName: string | null;
  sampleRate: number;
  level: number;
  error: string | null;
}
export type SignalStatus = 'ok' | 'warn' | 'error' | 'stale' | 'unknown'
export type SignalRawStatus = 'ok' | 'warn' | 'error' | 'unknown'
export type SignalActiveDays = 'daily' | 'weekdays'
export type SignalMetricTone = 'ok' | 'warn' | 'error' | 'neutral'
export type SignalMetric = {
  label: string
  value: string
  delta?: string
  tone?: SignalMetricTone
}
export type SignalAlert = {
  level: 'warn' | 'error'
  text: string
}
export type DeckSignalView = {
  id: string
  group: string
  title: string
  status: SignalRawStatus
  effectiveStatus: SignalStatus
  headline: string
  updatedAt: number | null
  staleAfterSec: number
  effectiveStaleAfterSec: number
  activeDays: SignalActiveDays
  priority: number
  metrics: SignalMetric[]
  alerts: SignalAlert[]
  itemNumber?: number
  deepLink?: string
  missing?: boolean
  stale?: boolean
  timestampError?: boolean
  corrupt?: boolean
  errorDetail?: string
}
export type SignalsSummary = {
  total: number
  ok: number
  warn: number
  error: number
  stale: number
  unknown: number
}
export type SignalsSnapshot = {
  items: DeckSignalView[]
  summary: SignalsSummary
  errors: string[]
  nextExpiryAt: number | null
}
export function emptySignalsSnapshot(): SignalsSnapshot {
  return {
    items: [],
    summary: { total: 0, ok: 0, warn: 0, error: 0, stale: 0, unknown: 0 },
    errors: [],
    nextExpiryAt: null
  }
}
export type ContextSourceKind = 'chrome' | 'orca-chrome' | 'lark-doc'
export type ContextSourceApp = 'Google Chrome' | 'Orca Chrome' | '飞书文档'
export type ContextMatchKind = 'item' | 'session' | 'signal' | 'knowledge'
export type ContextMatchCard = {
  id: string
  kind: ContextMatchKind
  title: string
  subtitle?: string
  reason: string
  score: number
  itemNumber?: number
  signalId?: string
  botId?: string
  focus?: string
}
export type ContextLensSnapshot = {
  enabled: boolean
  active: boolean
  sourceApp: ContextSourceApp | null
  sourceKind: ContextSourceKind | null
  matchedAt: number | null
  reason: string
  matches: ContextMatchCard[]
  permissionMissing: boolean
}
export function emptyContextLensSnapshot(enabled = true, permissionMissing = false): ContextLensSnapshot {
  return {
    enabled,
    active: false,
    sourceApp: null,
    sourceKind: null,
    matchedAt: null,
    reason: '',
    matches: [],
    permissionMissing
  }
}
export type Snapshot = {
  bots: Bot[]; standalone: Session[]; items: Item[]; automations: Automation[]; quota: Quota[];
  deliveries: Delivery[]; sources: Record<Source, Freshness>; idle: boolean;
  telemetry?: Telemetry;
  mode?: DeckMode;
  mic?: MicStatus;
  workItems?: WorkItemRecord[];
  workItemsSummary?: WorkItemsSummary;
  workItemsMeta?: WorkItemsMeta;
  workItemsRevision?: string;
  orchestrationGoals?: OrchestrationGoal[];
  signals?: SignalsSnapshot;
  contextLens?: ContextLensSnapshot;
}
export type WorkItemsPayload = {
  workItems: WorkItemRecord[];
  workItemsSummary: WorkItemsSummary;
  workItemsMeta: WorkItemsMeta;
  orchestrationGoals: OrchestrationGoal[];
  workItemsRevision: string;
}
export const stateText: Record<Light, string> = {
  needs: '待拍板', error: '故障', unread: '有更新', running: '运行中', waiting: '等待外部', idle: '空闲', unknown: '状态待核'
}
export const deliveryText: Record<DeliveryState, string> = {
  sending: '发送中', delivered: '已送达 · 等待 Bot', processed: '已处理', failed: '发送失败', unknown: '回执未知 · 请到 Mac 核对'
}
export const eventKey = (item: Pick<Item, 'uid' | 'version' | 'lastEventId'>) =>
  JSON.stringify([item.uid, item.version, item.lastEventId])
