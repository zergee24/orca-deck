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
export type Detail = Item & { context: string; question: string; questionEvent: string; asks: Ask[]; answerable: boolean }
export type Answer = { index: number; options: number[] } | { index: number; text: string }
export type Decision = { version: number; lastEventId: string; questionEvent: string; answers: Answer[] }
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
export type Snapshot = {
  bots: Bot[]; standalone: Session[]; items: Item[]; automations: Automation[]; quota: Quota[];
  deliveries: Delivery[]; sources: Record<Source, Freshness>; idle: boolean;
  telemetry?: Telemetry;
  mode?: DeckMode;
  mic?: MicStatus;
}
export const stateText: Record<Light, string> = {
  needs: '待拍板', error: '故障', unread: '有更新', running: '运行中', waiting: '等待外部', idle: '空闲', unknown: '状态待核'
}
export const deliveryText: Record<DeliveryState, string> = {
  sending: '发送中', delivered: '已送达 · 等待 Bot', processed: '已处理', failed: '发送失败', unknown: '回执未知 · 请到 Mac 核对'
}
export const eventKey = (item: Pick<Item, 'uid' | 'version' | 'lastEventId'>) =>
  JSON.stringify([item.uid, item.version, item.lastEventId])
