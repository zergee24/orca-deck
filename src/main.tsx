import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { beijingPeriodRange, filterWorkItems, formatBeijingDate, summarizeWorkItems, type BriefingPeriod } from '../shared/briefing.ts'
import { computeQuestionFingerprint, makeBody } from '../shared/decision.ts'
import { compareSessions, deliveryText, emptySignalsSnapshot, emptyTelemetry, eventKey, STALL_THRESHOLD_MS, workItemTagMeta, type Automation, type Bot, type ContextLensSnapshot, type ContextMatchCard, type DeckMode, type DeckSignalView, type Delivery, type Detail, type Item, type Light, type OrchestrationGoal, type Quota, type QuotaBucket, type Session, type Snapshot, type Telemetry, type Window, type WorkItemRecord, type WorkItemsPayload } from '../shared/types.ts'
import {
  ContextLensSlot, ContextLensView, LENS_PAUSED_KEY, LENS_PERM_DISMISSED_KEY,
  P1_IDLE_RELEASE_MS, resolveRightRailArbitration, StandbyLensFooter, type RightRailSelection
} from './context-lens.tsx'
import { BriefingIcon, RefreshIcon, SearchIcon, WorkItemInspector, WorkItemsStage, type WorkBoardScope } from './items.tsx'
import { FaultsInspector, formatSignalsNavSummary, SignalInspector, SignalsStage, signalStatusMeta } from './signals.tsx'
import {
  ACKED_ERRORS_KEY, acknowledgeBotError, answers, automationProgress, botLight, botMaxRunningElapsedMs,
  botRunningCount, botStalledSilentMs, compactSessionTitle, dragDotProgress, editDraft, emptyDraft,
  formatCacheHitRate, formatChannelTag, formatDuration, formatTokens, isAlertableErrorSession, isBotErrorAcked, isMobileViewport, isOffline,
  isSessionStalled, isTelemetryEmpty, MOTION_PREF_KEY, needsStatusKind, nextMotionPref,
  PIXEL_SHIFT_INTERVAL_MS, pixelShiftAt, pickDraft, primaryText, quotaLevel, readMotionPref,
  resolveBotGridLayout, runningMotionDurations, sessionElapsedMs, sessionSilentMs, signalTabBadge, speedDisplay, store, stored,
  summarizeFaults, summarizeRunningBot, tightestQuotaWindow, tileStateLabel, tileTone, toggleRightRailSelection, toolActionSessionLabel,
  worstQuotaLevel, type AckedErrors, type BotGridLayout, type Draft, type MotionPref, type NeedsStatusKind
} from './state.ts'
import { armClickGuard, classifySwipeAxis, consumeSuppressedClick, createClickGuard, dampedDragOffset, isEdgeGesture, resetClickGuard, resolveSwipe, type SwipeAxis } from './swipe.ts'
import { RemoteMicClient, type MicClientSnapshot } from './mic.ts'
import { localJump, relay, remote } from './relay.ts'
import './style.css'
import './relay.css'

type Access = { paired: boolean; csrf: string; mode?: DeckMode }
type StageView = 'bots' | 'items' | 'signals'
type Selection = RightRailSelection
class ApiError extends Error {
  status: number; data: any
  constructor(status: number, data: any) { super(data.message ?? data.error ?? 'Mac 请求失败'); this.status = status; this.data = data }
}
async function api<T = any>(path: string, csrf?: string, body?: object, signal?: AbortSignal): Promise<T> {
  // A timed-out POST is resolved through snapshots or Mac. It is never retried here.
  if (relay) {
    const response = await relay.request(path, body, signal)
    if (response.status >= 400) throw new ApiError(response.status, response.data)
    return response.data
  }
  const response = await fetch('/api/' + path, {
    signal: signal ?? AbortSignal.timeout(body ? 90_000 : 30_000),
    cache: 'no-store',
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf ?? '' }, body: JSON.stringify(body) } : {})
  })
  const data = await response.json()
  if (!response.ok) throw new ApiError(response.status, data)
  return data
}
const shortTime = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
const age = (now: number, at: number | null) => at === null ? '—' : now - at >= 60_000
  ? `${Math.floor((now - at) / 60_000)}m` : `${Math.max(0, Math.floor((now - at) / 1000))}s`
function countdown(now: number, next: number) {
  const s = Math.max(0, Math.ceil((next - now) / 1000))
  return s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`
    : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`
    : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`
}

class TelemetryStore {
  private current: Telemetry | undefined = undefined
  private listeners = new Set<() => void>()
  get = () => this.current
  set(next: Telemetry | undefined) {
    this.current = next
    for (const listener of this.listeners) listener()
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}
const telemetryStore = new TelemetryStore()
const noopSubscribe = () => () => {}
const getUndefinedTelemetry = () => undefined

function useTelemetryAccent(active: boolean, runningCount: number): string {
  const live = useSyncExternalStore(
    active ? telemetryStore.subscribe : noopSubscribe,
    active ? telemetryStore.get : getUndefinedTelemetry
  )
  if (!active) return ''
  const telemetry = live ?? emptyTelemetry(Date.now(), runningCount > 0 ? 'waiting' : 'idle')
  const speed = speedDisplay(telemetry)
  return speed.animated ? `accent-speed-${speed.tier}` : 'accent-sky'
}

const SpeedCapsule = React.memo(function SpeedCapsule({
  runningCount,
  selected,
  onPick
}: {
  runningCount: number
  selected: boolean
  onPick: () => void
}) {
  const live = useSyncExternalStore(telemetryStore.subscribe, telemetryStore.get)
  const telemetry = live ?? emptyTelemetry(Date.now(), runningCount > 0 ? 'waiting' : 'idle')
  const speed = speedDisplay(telemetry)
  return (
    <button
      className={`speed-capsule ${speed.tier} ${speed.animated ? 'animated' : ''} ${speed.active ? 'active' : 'dormant'}`}
      aria-pressed={selected}
      aria-label={`全军团实时吞吐 ${speed.text} tok/s`}
      data-speed-phase={telemetry.phase}
      data-speed-tier={speed.tier}
      onClick={onPick}
    >
      <span className="speed-aurora-b" aria-hidden="true" />
      <span className="speed-orb" aria-hidden="true">
        <i className="orb-core" />
        <i className="orb-swirl" />
        <i className="orb-flare" />
      </span>
      <b className="speed-val">{speed.text}</b>
      <span className="speed-unit">tok/s<i className="speed-chev" aria-hidden="true">›</i></span>
    </button>
  )
})

const TopClock = React.memo(function TopClock({ wake }: { wake: string }) {
  const [label, setLabel] = useState(() => shortTime(Date.now()))
  useEffect(() => {
    const update = () => {
      const next = shortTime(Date.now())
      setLabel(prev => (prev === next ? prev : next))
    }
    update()
    const timer = setInterval(update, 1000)
    return () => clearInterval(timer)
  }, [])
  return (
    <div className="clock">
      <b>{label}</b>
      <small className="wake-meta" data-wake={wake}><LockIcon /><span>常亮{wake}</span></small>
    </div>
  )
})

const SyncMeta = React.memo(function SyncMeta({ partial, fresh }: { partial: boolean; fresh: number | null }) {
  const compute = useCallback(() => {
    if (partial) return '部分未更新'
    if (fresh === null) return '等待首轮采集'
    return `已同步 · ${age(Date.now(), fresh)}`
  }, [partial, fresh])
  const [text, setText] = useState(compute)
  useEffect(() => {
    setText(compute())
    if (partial || fresh === null) return
    const timer = setInterval(() => {
      const next = compute()
      setText(prev => (prev === next ? prev : next))
    }, 1000)
    return () => clearInterval(timer)
  }, [compute, partial, fresh])
  return <small className="sync-meta">{text}</small>
})

const AutoBar = React.memo(function AutoBar({
  next,
  autoSynced,
  autoTotal,
  selected,
  onPick
}: {
  next: Automation | undefined
  autoSynced: boolean
  autoTotal: number
  selected: boolean
  onPick: () => void
}) {
  const [tick, setTick] = useState(() => Date.now())
  useEffect(() => {
    if (!next || next.next === null) return
    const target = next.next
    setTick(Date.now())
    const timer = setInterval(() => {
      const ts = Date.now()
      const rem = target - ts
      setTick(prev => {
        if (rem <= 65_000 || ts - prev >= 15_000) return ts
        return prev
      })
    }, 1000)
    return () => clearInterval(timer)
  }, [next?.id, next?.next])
  const autoProg = automationProgress(tick, next?.next ?? null)
  return (
    <button
      className={`auto-bar ${autoProg ? 'scheduled' : 'empty'} ${autoProg?.imminent ? 'imminent' : ''}`}
      aria-pressed={selected}
      onClick={onPick}
    >
      <span className="eyebrow auto-eyebrow">AUTO</span>
      {next && next.next !== null ? (
        <>
          <span className="auto-schedule">
            {shortTime(next.next)} · {autoProg?.due ? '计划时间到' : `还剩 ${countdown(tick, next.next)}`}
          </span>
          <span className="auto-name one-line sensitive">{next.name}</span>
        </>
      ) : (
        <span className="auto-empty-text one-line">
          {!autoSynced ? '等待同步' : autoTotal === 0 ? '暂无已启用任务' : '暂无下次时间'}
        </span>
      )}
      <span className="auto-total">
        {autoSynced ? (autoTotal === 0 ? '0 项 ›' : `全部 ${autoTotal} 项 ›`) : '— 项 ›'}
      </span>
      {autoProg && (
        <span className={`auto-progress ${autoProg.imminent ? 'imminent' : ''}`} aria-hidden="true">
          <i style={{ width: `${Math.round(autoProg.ratio * 100)}%` }} />
        </span>
      )}
    </button>
  )
})

function LockIcon() {
  return (
    <svg className="icon-lock" viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
      <rect x="3" y="7" width="10" height="7" rx="2" stroke="currentColor" strokeWidth="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function EyeIcon({ hidden }: { hidden: boolean }) {
  return hidden ? (
    <svg className="icon-seg" viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true">
      <path d="M2.5 2.5l13 13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M7.5 4.2A6.8 6.8 0 0 1 9 4c4 0 6.8 3.2 7.5 5-.4 1-1.3 2.3-2.6 3.3M5 6.4C3.5 7.4 2.7 8.4 2.5 9c.7 1.8 3.5 5 7.5 5 .8 0 1.6-.1 2.3-.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  ) : (
    <svg className="icon-seg" viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true">
      <path d="M2 9c.8-2 3.6-5 7-5s6.2 3 7 5c-.8 2-3.6 5-7 5s-6.2-3-7-5Z" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="9" cy="9" r="2.2" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

const webkitDocument = document as Document & {
  webkitFullscreenElement?: Element | null
  webkitFullscreenEnabled?: boolean
  webkitExitFullscreen?: () => void | Promise<void>
}
const fullscreenActive = () => Boolean(document.fullscreenElement || webkitDocument.webkitFullscreenElement)
const standaloneDisplay = () => matchMedia('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true
const fullscreenHint = '请在浏览器分享菜单中选择“添加到主屏幕”，从主屏幕打开即可全屏使用'

function FullscreenIcon({ active }: { active: boolean }) {
  return active ? (
    <svg className="icon-seg" viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true">
      <path d="M6.5 3.5v3h-3M11.5 3.5v3h3M6.5 14.5v-3h-3M11.5 14.5v-3h3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ) : (
    <svg className="icon-seg" viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true">
      <path d="M3.5 6.5v-3h3M14.5 6.5v-3h-3M3.5 11.5v3h3M14.5 11.5v3h-3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function MicIcon({ active }: { active: boolean }) {
  return (
    <svg className="icon-mic" viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true">
      <rect
        x="6.5"
        y="2.5"
        width="5"
        height="8"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.5"
        fill={active ? 'currentColor' : 'none'}
        fillOpacity={active ? '0.24' : undefined}
      />
      <path d="M4.2 8.5a4.8 4.8 0 0 0 9.6 0" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M9 13.3v2.4M6.6 15.7h4.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function useWake(enabled: boolean) {
  const [state, setState] = useState('未申请')
  useEffect(() => {
    if (!enabled) return
    if (!window.isSecureContext || !navigator.wakeLock) { setState('不可用'); return }
    let disposed = false
    let pending = false
    let lock: WakeLockSentinel | undefined
    async function acquire() {
      if (disposed || pending || document.visibilityState !== 'visible' || (lock && !lock.released)) return
      pending = true
      try {
        const next = await navigator.wakeLock.request('screen')
        if (disposed || document.visibilityState !== 'visible') { await next.release(); return }
        lock = next
        setState(next.released ? '已释放' : '已锁定')
        next.addEventListener('release', () => { if (!disposed && lock === next) setState('已释放') }, { once: true })
      } catch { if (!disposed) setState('未取得') }
      finally { pending = false }
    }
    function visibility() {
      if (document.visibilityState === 'visible') void acquire()
      else if (lock && !lock.released) void lock.release()
    }
    const focus = () => { void acquire() }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('focus', focus)
    void acquire()
    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('focus', focus)
      void lock?.release()
    }
  }, [enabled])
  return state
}

function useSystemReducedMotion() {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setReduced(mq.matches)
    update()
    mq.addEventListener?.('change', update)
    return () => mq.removeEventListener?.('change', update)
  }, [])
  return reduced
}

function MotionPrefBar({
  systemReduced,
  motionPref,
  onToggle
}: {
  systemReduced: boolean
  motionPref: MotionPref
  onToggle: () => void
}) {
  if (!systemReduced) return null
  const forced = motionPref === 'force'
  return (
    <button
      type="button"
      className={`motion-pref-bar ${forced ? 'forced' : 'reduced'}`}
      data-motion-toggle={motionPref}
      aria-pressed={forced}
      onClick={onToggle}
    >
      <span className="motion-pref-copy">
        <i className={`led ${forced ? 'ok' : 'waiting'}`} aria-hidden="true" />
        <span>{forced ? '已忽略系统减弱动态效果' : '系统已开启减弱动态效果'}</span>
      </span>
      <span className="motion-pref-action">{forced ? '恢复跟随系统' : '点击开启动效'}</span>
    </button>
  )
}

function Pair({ access, onPair }: { access: Access; onPair: (access: Access) => void }) {
  const mode: DeckMode = access.mode ?? 'adb'
  const isBrowser = mode === 'browser'
  const [code, setCode] = useState(() => {
    const fragment = new URLSearchParams(location.hash.slice(1)).get('pair') ?? ''
    if (location.hash) history.replaceState(null, '', location.pathname)
    return fragment
  })
  const [label, setLabel] = useState(isBrowser ? '本机浏览器' : 'Y900')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  return <main className="pair" data-mode={mode}>
    <div className="brand"><i className="led ok" /> ORCA DECK</div>
    <h1>{isBrowser ? '配对本机浏览器' : '配对此设备'}</h1>
    {isBrowser
      ? <p>推荐在本机终端运行 <code>npm run open</code> 一键免密直开；也可运行 <code>npm run manage -- pair</code>，输入五分钟内有效的一次性配对码。</p>
      : <p>在 Mac 的 Deck 终端运行 <code>npm run manage -- pair</code>，输入五分钟内有效的一次性代码。</p>}
    <form onSubmit={async event => {
      event.preventDefault()
      if (busy) return
      setBusy(true); setError('')
      try { onPair(await api<Access>('pair', access.csrf, { code, label })) }
      catch (error) { setError(error instanceof ApiError ? error.message : '配对请求中断，请重新载入检查设备状态') }
      finally { setBusy(false) }
    }}>
      <label>配对码<input autoComplete="off" value={code} maxLength={12} onChange={event => setCode(event.target.value.toUpperCase())} /></label>
      <label>设备名称<input value={label} maxLength={48} onChange={event => setLabel(event.target.value)} /></label>
      <button className="btn-secondary pair-submit" disabled={busy || !/^[\dA-F]{12}$/.test(code)}>{busy ? '正在配对' : '配对'}</button>
      {error && <p role="alert">{error}</p>}
    </form>
    {isBrowser ? (
      <details><summary>本机浏览器模式说明</summary>
        <p>当前服务仅监听本机回环地址 <code>{location.origin}</code>，无需自签证书，也不依赖 USB / ADB。</p>
        <p>运行 <code>npm run open</code> 会生成单次有效的临时直开链接并自动跳转至干净主页；也可通过浏览器菜单「安装为应用」作为独立副屏窗口使用。</p>
      </details>
    ) : (
      <details><summary>Y900 安装与连接</summary>
        <p>局域网先从 Mac 取得并核对根证书指纹，在 Android 设置搜索「安装 CA 证书」，选取证书后用 Chrome 重开 HTTPS 地址。</p>
        {location.protocol === 'https:' && <a className="touch" href="/ca.crt" download>下载 Deck 根证书</a>}
        <p>USB 连接使用 Mac 的 adb reverse，再于 Chrome 打开 <code>http://localhost:3722</code>。配对后可从 Chrome 菜单安装到主屏幕。</p>
      </details>
    )}
  </main>
}

function App() {
  const [relayStatus, setRelayStatus] = useState('正在建立加密连接')
  const [access, setAccess] = useState<Access>()
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [workItemsBundle, setWorkItemsBundle] = useState<{
    revision: string
    workItems: WorkItemRecord[]
    orchestrationGoals: OrchestrationGoal[]
  }>({ revision: '', workItems: [], orchestrationGoals: [] })
  const [now, setNow] = useState(Date.now())
  const lastRef = useRef(Date.now())
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const accessRef = useRef(access)
  accessRef.current = access
  const coarseNowRef = useRef(now)
  const lastAmbientRef = useRef(false)
  const lastShiftStepRef = useRef(0)
  const lastOfflineRef = useRef(false)
  const pulseTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const ritualTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const [privacy, setPrivacy] = useState(() => stored('deck:privacy', false))
  const privacyRef = useRef(privacy)
  privacyRef.current = privacy
  const [selection, setSelection] = useState<Selection>()
  const selectionRef = useRef(selection)
  selectionRef.current = selection
  const [lensPaused, setLensPaused] = useState(() => stored(LENS_PAUSED_KEY, false))
  const [pinnedLens, setPinnedLens] = useState<ContextLensSnapshot | null>(null)
  const [lensPermDismissed, setLensPermDismissed] = useState(() => stored(LENS_PERM_DISMISSED_KEY, false))
  const [stageView, setStageView] = useState<StageView>('bots')
  const [workLevel, setWorkLevel] = useState<'overview' | 'list'>('overview')
  const [workScope, setWorkScope] = useState<WorkBoardScope>('all_open')
  const [workQuery, setWorkQuery] = useState('')
  const [workFiltersOpen, setWorkFiltersOpen] = useState(false)
  const [briefingOpen, setBriefingOpen] = useState(false)
  const [briefingPeriod, setBriefingPeriod] = useState<BriefingPeriod>('today')
  const [briefingDate, setBriefingDate] = useState(() => formatBeijingDate(Date.now()))
  const [workRefreshing, setWorkRefreshing] = useState(false)
  const [page, setPage] = useState(0)
  const [needsPage, setNeedsPage] = useState(0)
  const [dragPhase, setDragPhase] = useState<'idle' | 'dragging' | 'rebounding'>('idle')
  const [pageMotion, setPageMotion] = useState<{ direction: -1 | 0 | 1; token: number }>({ direction: 0, token: 0 })
  const [toast, setToast] = useState('')
  const [micState, setMicState] = useState<MicClientSnapshot>({
    phase: 'off', deviceName: null, sampleRate: null, error: null, code: null
  })
  const [micNotice, setMicNotice] = useState('')
  const micNoticeTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const micBtnRef = useRef<HTMLButtonElement>(null)
  const micClientRef = useRef<RemoteMicClient | null>(null)
  const showMicNotice = useCallback((message: string) => {
    setMicNotice(message)
    clearTimeout(micNoticeTimer.current)
    if (message) {
      micNoticeTimer.current = setTimeout(() => setMicNotice(''), 6500)
    }
  }, [])
  useEffect(() => {
    const client = new RemoteMicClient({
      openMic: relay?.openMic,
      onState: next => {
        setMicState(next)
        if (next.phase === 'error' && next.error) {
          showMicNotice(next.error)
        } else if (next.phase === 'on') {
          showMicNotice('')
        }
      },
      onLevel: level => {
        micBtnRef.current?.style.setProperty('--mic-level', String(level))
      }
    })
    micClientRef.current = client
    const onUnload = () => client.stop()
    window.addEventListener('beforeunload', onUnload)
    return () => {
      window.removeEventListener('beforeunload', onUnload)
      clearTimeout(micNoticeTimer.current)
      client.dispose()
      micClientRef.current = null
    }
  }, [showMicNotice])
  useEffect(() => {
    if (snapshot?.mic?.available && !snapshot.mic.error && micState.phase === 'error' && micState.code === 'no_virtual_device') {
      setMicState(prev => prev.phase === 'error' && prev.code === 'no_virtual_device'
        ? { ...prev, phase: 'off', error: null, code: null }
        : prev)
      showMicNotice('')
    }
  }, [snapshot?.mic?.available, snapshot?.mic?.error, micState.phase, micState.code, showMicNotice])
  const mountedAt = useRef(Date.now())
  const [botGridLayout, setBotGridLayout] = useState<BotGridLayout>(() =>
    resolveBotGridLayout(window.innerWidth, window.innerHeight)
  )
  const [mobileViewport, setMobileViewport] = useState(() => isMobileViewport(window.innerWidth))
  const [full, setFull] = useState(fullscreenActive)
  const [motionPref, setMotionPref] = useState<MotionPref>(() => readMotionPref())
  const systemReducedMotion = useSystemReducedMotion()
  const toggleMotionPref = useCallback(() => {
    setMotionPref(prev => {
      const next = nextMotionPref(prev)
      store(MOTION_PREF_KEY, next)
      return next
    })
  }, [])
  useLayoutEffect(() => {
    if (motionPref === 'force') {
      document.documentElement.dataset.motion = 'force'
    } else {
      delete document.documentElement.dataset.motion
    }
  }, [motionPref])
  const [glanced, setGlanced] = useState<Record<string, string>>(() => stored('deck:glanced', {}))
  const [ackedErrors, setAckedErrors] = useState<AckedErrors>(() => stored<AckedErrors>(ACKED_ERRORS_KEY, {}))
  const ackedErrorsRef = useRef(ackedErrors)
  ackedErrorsRef.current = ackedErrors
  const [pulse, setPulse] = useState<{ needs: boolean; faults: string[]; at: number }>()
  const [ritual, setRitual] = useState<{ kind: 'arrive' | 'clear'; at: number }>()
  const previous = useRef<{ items: Set<string>; faults: Set<string>; count: number }>(undefined)
  const activity = useRef(Date.now())
  const returnPaused = useRef(false)
  const pauseReturn = useCallback((paused: boolean) => {
    if (!paused && returnPaused.current) activity.current = Date.now()
    returnPaused.current = paused
  }, [])
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const reboundTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const stageRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLElement>(null)
  const pagerRefEl = useRef<HTMLDivElement>(null)
  const pairedForGrid = Boolean(access?.paired)
  useEffect(() => {
    const syncLayout = () => {
      const stageWidth = stageRef.current?.clientWidth
      const next = resolveBotGridLayout(window.innerWidth, window.innerHeight, stageWidth)
      setBotGridLayout(cur =>
        cur.cols === next.cols && cur.rows === next.rows && cur.pageSize === next.pageSize && cur.stacked === next.stacked ? cur : next
      )
      const nextMobile = isMobileViewport(window.innerWidth)
      setMobileViewport(cur => cur === nextMobile ? cur : nextMobile)
      if (next.stacked) {
        gestureRef.current = null
        dragOffsetRef.current = 0
        setDragPhase(cur => cur === 'idle' ? cur : 'idle')
      }
      if (!nextMobile) setWorkFiltersOpen(false)
    }
    syncLayout()
    window.addEventListener('resize', syncLayout)
    const mqls = [
      window.matchMedia('(max-width: 920px)'),
      window.matchMedia('(max-width: 760px)'),
      window.matchMedia('(max-width: 640px)'),
      window.matchMedia('(max-width: 339px)'),
      window.matchMedia('(min-height: 640px)')
    ]
    for (const mql of mqls) mql.addEventListener('change', syncLayout)
    let ro: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined' && stageRef.current) {
      ro = new ResizeObserver(syncLayout)
      ro.observe(stageRef.current)
    }
    return () => {
      window.removeEventListener('resize', syncLayout)
      for (const mql of mqls) mql.removeEventListener('change', syncLayout)
      ro?.disconnect()
    }
  }, [stageView, pairedForGrid])
  const dragOffsetRef = useRef(0)
  const clickGuard = useRef(createClickGuard())
  const pagerRef = useRef({ visiblePage: 0, totalPages: 1, offline: false, stacked: false })
  const gestureRef = useRef<{
    source: 'pointer' | 'touch'
    id: number
    startX: number
    startY: number
    startTime: number
    lastX: number
    lastY: number
    axis: SwipeAxis
    width: number
  } | null>(null)
  const wake = useWake(access?.paired === true)
  const offline = (remote && relayStatus !== 'online') || isOffline(now, lastRef.current)
  const offlineRef = useRef(offline)
  offlineRef.current = offline
  const initialBoot = useRef(false)
  const scroll = useRef<HTMLDivElement>(null)

  const syncPagerProgress = useCallback((progress: number) => {
    const el = pagerRefEl.current
    if (!el) return
    el.style.setProperty('--drag-progress', progress.toFixed(3))
    el.style.setProperty('--drag-stretch', (1 + Math.abs(progress) * 0.24).toFixed(3))
  }, [])

  const goToPage = useCallback((nextPage: number, direction: -1 | 1) => {
    const { visiblePage: current, totalPages: total } = pagerRef.current
    const clamped = Math.max(0, Math.min(total - 1, nextPage))
    if (clamped === current) return
    activity.current = Date.now()
    clearTimeout(reboundTimer.current)
    dragOffsetRef.current = 0
    syncPagerProgress(0)
    setDragPhase('idle')
    setPage(clamped)
    setPageMotion(old => ({ direction, token: old.token + 1 }))
  }, [syncPagerProgress])

  const finishRebound = useCallback(() => {
    clearTimeout(reboundTimer.current)
    dragOffsetRef.current = 0
    syncPagerProgress(0)
    setDragPhase('idle')
  }, [syncPagerProgress])

  const startRebound = useCallback(() => {
    clearTimeout(reboundTimer.current)
    syncPagerProgress(0)
    if (Math.abs(dragOffsetRef.current) < 0.5) {
      dragOffsetRef.current = 0
      setDragPhase('idle')
      return
    }
    dragOffsetRef.current = 0
    setDragPhase('rebounding')
    reboundTimer.current = setTimeout(() => {
      setDragPhase(cur => cur === 'rebounding' ? 'idle' : cur)
    }, 260)
  }, [syncPagerProgress])

  const beginGesture = useCallback((source: 'pointer' | 'touch', id: number, clientX: number, clientY: number) => {
    if (pagerRef.current.offline || pagerRef.current.stacked) return
    if (gestureRef.current) return
    resetClickGuard(clickGuard.current)
    if (isEdgeGesture(clientX, window.innerWidth)) return
    gestureRef.current = {
      source,
      id,
      startX: clientX,
      startY: clientY,
      startTime: Date.now(),
      lastX: clientX,
      lastY: clientY,
      axis: 'undecided',
      width: stageRef.current?.clientWidth ?? 0,
    }
  }, [])

  const moveGesture = useCallback((source: 'pointer' | 'touch', id: number, clientX: number, clientY: number) => {
    const g = gestureRef.current
    if (!g || g.source !== source || g.id !== id) return
    g.lastX = clientX
    g.lastY = clientY
    const dx = clientX - g.startX
    const dy = clientY - g.startY
    const prevAxis = g.axis
    g.axis = classifySwipeAxis(g.axis, dx, dy)
    if (g.axis !== 'horizontal') return
    const offsetX = dampedDragOffset(dx, pagerRef.current.visiblePage, pagerRef.current.totalPages, g.width)
    dragOffsetRef.current = offsetX
    if (prevAxis !== 'horizontal') {
      clearTimeout(reboundTimer.current)
      setPageMotion(old => old.direction ? { ...old, direction: 0 } : old)
      setDragPhase('dragging')
    }
    if (gridRef.current) gridRef.current.style.transform = `translate3d(${offsetX}px, 0, 0)`
    syncPagerProgress(dragDotProgress(offsetX, g.width))
  }, [syncPagerProgress])

  const endGesture = useCallback((source: 'pointer' | 'touch', id: number, clientX: number, clientY: number, cancelled: boolean) => {
    const g = gestureRef.current
    if (!g || g.source !== source || g.id !== id) return
    gestureRef.current = null
    if (cancelled) {
      if (g.axis === 'horizontal') {
        armClickGuard(clickGuard.current, Date.now())
        startRebound()
      }
      return
    }
    const dx = clientX - g.startX
    const dy = clientY - g.startY
    const durationMs = Math.max(0, Date.now() - g.startTime)
    const outcome = resolveSwipe({
      dx,
      dy,
      durationMs,
      page: pagerRef.current.visiblePage,
      totalPages: pagerRef.current.totalPages,
      lockedAxis: g.axis,
    })
    if (outcome.suppressClick) armClickGuard(clickGuard.current, Date.now())
    if (outcome.delta !== 0) {
      goToPage(outcome.nextPage, outcome.delta)
    } else if (g.axis === 'horizontal') {
      startRebound()
    }
  }, [goToPage, startRebound])

  const handleStagePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    beginGesture('pointer', event.pointerId, event.clientX, event.clientY)
  }, [beginGesture])

  const handleStageTouchStart = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    if (event.touches.length !== 1) return
    const touch = event.changedTouches[0]
    if (!touch) return
    beginGesture('touch', touch.identifier, touch.clientX, touch.clientY)
  }, [beginGesture])

  const handleStageClickCapture = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (consumeSuppressedClick(clickGuard.current, Date.now())) {
      event.preventDefault()
      event.stopPropagation()
    }
  }, [])

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => moveGesture('pointer', event.pointerId, event.clientX, event.clientY)
    const onPointerUp = (event: PointerEvent) => endGesture('pointer', event.pointerId, event.clientX, event.clientY, false)
    const onPointerCancel = (event: PointerEvent) => endGesture('pointer', event.pointerId, event.clientX, event.clientY, true)
    const onTouchMove = (event: TouchEvent) => {
      const g = gestureRef.current
      if (!g || g.source !== 'touch') return
      if (event.touches.length > 1) { endGesture('touch', g.id, g.lastX, g.lastY, true); return }
      const touch = [...event.changedTouches].find(t => t.identifier === g.id)
      if (touch) moveGesture('touch', touch.identifier, touch.clientX, touch.clientY)
    }
    const onTouchEnd = (event: TouchEvent) => {
      const g = gestureRef.current
      if (!g || g.source !== 'touch') return
      const touch = [...event.changedTouches].find(t => t.identifier === g.id)
      if (touch) endGesture('touch', touch.identifier, touch.clientX, touch.clientY, false)
    }
    const onTouchCancel = (event: TouchEvent) => {
      const g = gestureRef.current
      if (!g || g.source !== 'touch') return
      const touch = [...event.changedTouches].find(t => t.identifier === g.id)
      if (touch) endGesture('touch', touch.identifier, touch.clientX, touch.clientY, true)
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('touchmove', onTouchMove, { passive: true })
    window.addEventListener('touchend', onTouchEnd)
    window.addEventListener('touchcancel', onTouchCancel)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('touchmove', onTouchMove)
      window.removeEventListener('touchend', onTouchEnd)
      window.removeEventListener('touchcancel', onTouchCancel)
    }
  }, [moveGesture, endGesture])

  const acceptSnapshot = useCallback((nextSnap: Snapshot) => {
    const ts = Date.now()
    lastRef.current = ts
    coarseNowRef.current = ts
    setNow(ts)
    if (nextSnap.telemetry) telemetryStore.set(nextSnap.telemetry)
    setSnapshot(nextSnap)
    if (Array.isArray(nextSnap.workItems)) {
      setWorkItemsBundle({
        revision: nextSnap.workItemsRevision ?? '',
        workItems: nextSnap.workItems,
        orchestrationGoals: nextSnap.orchestrationGoals ?? []
      })
    }
  }, [])

  const syncTimeState = useCallback((ts: number, force = false) => {
    if (selectionRef.current && !returnPaused.current && ts - activity.current >= P1_IDLE_RELEASE_MS) {
      setSelection(undefined)
    }
    const nextOffline = isOffline(ts, lastRef.current)
    const snap = snapshotRef.current
    const nextAmbient = Boolean((snap?.idle || new Date(ts).getHours() < 6) && ts - activity.current > 45_000 && !(snap?.items.length ?? 0))
    const nextShiftStep = Math.floor(Math.max(0, ts - mountedAt.current) / PIXEL_SHIFT_INTERVAL_MS)
    const needsCoarse = ts - coarseNowRef.current >= 15_000
    if (
      force
      || nextOffline
      || nextOffline !== lastOfflineRef.current
      || nextAmbient !== lastAmbientRef.current
      || nextShiftStep !== lastShiftStepRef.current
      || needsCoarse
    ) {
      lastOfflineRef.current = nextOffline
      lastAmbientRef.current = nextAmbient
      lastShiftStepRef.current = nextShiftStep
      coarseNowRef.current = ts
      setNow(ts)
    }
  }, [])

  useEffect(() => {
    let alive = true
    async function boot() {
      if (remote || initialBoot.current) return
      try {
        const result = await api<Access>('bootstrap')
        if (alive) { initialBoot.current = true; setAccess(result) }
      } catch { /* Subsequent checks can restore the shell connection. */ }
    }
    void boot()
    const timer = setInterval(() => {
      void boot()
      syncTimeState(Date.now())
    }, 1000)
    return () => {
      alive = false
      clearInterval(timer)
      clearTimeout(toastTimer.current)
      clearTimeout(reboundTimer.current)
      clearTimeout(pulseTimer.current)
      clearTimeout(ritualTimer.current)
    }
  }, [syncTimeState])

  useEffect(() => {
    const transport = relay
    if (!transport) return
    const visibility = () => document.hidden ? transport.pause() : transport.resume()
    void transport.start({
      snapshot: acceptSnapshot,
      telemetry: data => telemetryStore.set(data),
      touch: () => { lastRef.current = Date.now() },
      state: (status, reset) => {
        setRelayStatus(status)
        if (status === 'online') setAccess({ paired: true, csrf: '' })
        else micClientRef.current?.stop()
        if (reset) {
          setAccess(undefined)
          setSnapshot(undefined)
          setWorkItemsBundle({ revision: '', workItems: [], orchestrationGoals: [] })
          telemetryStore.set(undefined)
          setSelection(undefined)
        }
      }
    })
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('hashchange', transport.scan)
    window.addEventListener('pagehide', transport.pause)
    window.addEventListener('pageshow', transport.resume)
    window.addEventListener('online', transport.resume)
    window.addEventListener('offline', transport.pause)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('hashchange', transport.scan)
      window.removeEventListener('pagehide', transport.pause)
      window.removeEventListener('pageshow', transport.resume)
      window.removeEventListener('online', transport.resume)
      window.removeEventListener('offline', transport.pause)
      transport.pause()
    }
  }, [acceptSnapshot])

  useEffect(() => {
    if (remote) return
    if (!access?.paired) {
      micClientRef.current?.stop()
      return
    }
    const stream = new EventSource('/api/events')
    const touchLight = () => {
      const ts = Date.now()
      const wasOffline = isOffline(ts, lastRef.current) || offlineRef.current
      lastRef.current = ts
      syncTimeState(ts, wasOffline)
    }
    let stopped = false
    async function synchronize() {
      try {
        const result = await api<Access>('bootstrap')
        if (stopped) return
        if (!result.paired) { setAccess(result); setSnapshot(undefined); return }
        setAccess(result)
      } catch { /* Connection retry is handled by EventSource. */ }
    }
    stream.addEventListener('snapshot', event => { acceptSnapshot(JSON.parse(event.data)) })
    stream.addEventListener('telemetry', event => {
      touchLight()
      telemetryStore.set(JSON.parse(event.data))
    })
    stream.addEventListener('heartbeat', touchLight)
    stream.addEventListener('revoked', () => {
      stream.close()
      telemetryStore.set(undefined)
      setSnapshot(undefined)
      setWorkItemsBundle({ revision: '', workItems: [], orchestrationGoals: [] })
      setSelection(undefined)
      initialBoot.current = false
      setAccess(undefined)
    })
    stream.onopen = () => { void synchronize() }
    stream.onerror = () => { void synchronize() }
    return () => { stopped = true; stream.close() }
  }, [access?.paired, acceptSnapshot, syncTimeState])

  useEffect(() => {
    if (!snapshot) { previous.current = undefined; return }
    const tsNow = Date.now()
    const items = new Set(snapshot.items.map(eventKey))
    const faults = new Set(
      snapshot.bots.filter(bot => botLight(bot, snapshot.items, ackedErrorsRef.current, tsNow) === 'error').map(bot => bot.id)
    )
    if (snapshot.standalone.some(session => isAlertableErrorSession(session, tsNow))) faults.add('standalone')
    for (const sig of snapshot.signals?.items ?? []) {
      if (sig.effectiveStatus === 'error') faults.add(`signal:${sig.id}`)
    }
    const old = previous.current
    if (old) {
      const needs = [...items].some(key => !old.items.has(key))
      const newFaults = [...faults].filter(key => !old.faults.has(key))
      const ts = tsNow
      if (needs || newFaults.length) {
        setPulse({ needs, faults: newFaults, at: ts })
        clearTimeout(pulseTimer.current)
        pulseTimer.current = setTimeout(() => setPulse(undefined), 2600)
      }
      if (old.count === 0 && snapshot.items.length > 0) {
        setRitual({ kind: 'arrive', at: ts })
        clearTimeout(ritualTimer.current)
        ritualTimer.current = setTimeout(() => setRitual(undefined), 2400)
      } else if (old.count > 0 && snapshot.items.length === 0 && snapshot.sources.items.at && !snapshot.sources.items.failed) {
        setRitual({ kind: 'clear', at: ts })
        clearTimeout(ritualTimer.current)
        ritualTimer.current = setTimeout(() => setRitual(undefined), 2100)
      }
    }
    previous.current = { items, faults, count: snapshot.items.length }
    if (snapshot.sources.worktrees.at && !snapshot.sources.worktrees.failed) {
      const sessions = [...snapshot.bots.flatMap(bot => bot.sessions), ...snapshot.standalone]
      const revisions = new Map(sessions.filter(session => session.unread).map(session => [session.key, session.revision]))
      setGlanced(old => {
        const next = Object.fromEntries(Object.entries(old).filter(([key, revision]) => revisions.get(key) === revision))
        if (Object.keys(next).length === Object.keys(old).length) return old
        store('deck:glanced', next); return next
      })
    }
  }, [snapshot])

  const liveLens = remote ? undefined : snapshot?.contextLens
  const rail = resolveRightRailArbitration({
    privacy,
    selection,
    items: snapshot?.items ?? [],
    liveLens,
    pinnedLens,
    lensPaused
  })
  const selected = rail.effectiveSelection
  const inspectorKey = selected.type === 'lens'
    ? `lens:${rail.activeLens?.sourceKind ?? ''}:${rail.activeLens?.matchedAt ?? 0}`
    : JSON.stringify(selected)
  useEffect(() => { scroll.current?.scrollTo(0, 0) }, [inspectorKey])

  const flash = useCallback((message: string) => {
    setToast(message)
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), 4200)
  }, [])
  useEffect(() => {
    const change = () => setFull(fullscreenActive())
    const failed = () => flash(fullscreenHint)
    document.addEventListener('fullscreenchange', change)
    document.addEventListener('webkitfullscreenchange', change)
    document.addEventListener('fullscreenerror', failed)
    document.addEventListener('webkitfullscreenerror', failed)
    return () => {
      document.removeEventListener('fullscreenchange', change)
      document.removeEventListener('webkitfullscreenchange', change)
      document.removeEventListener('fullscreenerror', failed)
      document.removeEventListener('webkitfullscreenerror', failed)
    }
  }, [flash])
  async function toggleFullscreen() {
    if (standaloneDisplay()) return flash('当前已全屏')
    const root = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => void | Promise<void> }
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else if (webkitDocument.webkitFullscreenElement) {
        if (!webkitDocument.webkitExitFullscreen) return flash(fullscreenHint)
        await webkitDocument.webkitExitFullscreen()
      } else if (document.fullscreenEnabled !== false && root.requestFullscreen) await root.requestFullscreen()
      else if (webkitDocument.webkitFullscreenEnabled !== false && root.webkitRequestFullscreen) await root.webkitRequestFullscreen()
      else flash(fullscreenHint)
    } catch {
      flash(fullscreenHint)
    }
  }
  const pick = useCallback((next: Selection, sessions?: Session[]) => {
    const ts = Date.now()
    activity.current = ts
    setSelection(next)
    if (sessions) {
      const marks = Object.fromEntries(sessions.filter(s => s.unread).map(s => [s.key, s.revision]))
      setGlanced(old => {
        const nextMarks = { ...old, ...marks }; store('deck:glanced', nextMarks); return nextMarks
      })
      if (next.type === 'bot') {
        const nextAcked = acknowledgeBotError(ackedErrorsRef.current, next.id, sessions, ts)
        if (nextAcked !== ackedErrorsRef.current) {
          ackedErrorsRef.current = nextAcked
          store(ACKED_ERRORS_KEY, nextAcked)
          setAckedErrors(nextAcked)
          previous.current?.faults.delete(next.id)
        }
      }
    }
  }, [])
  const togglePick = useCallback((next: Selection, sessions?: Session[]) => {
    const resolved = remote && selectionRef.current?.type !== next.type
      ? next : toggleRightRailSelection(selectionRef.current, next)
    if (resolved === undefined) {
      activity.current = Date.now()
      setSelection(undefined)
      return
    }
    pick(resolved, sessions)
  }, [pick])
  const focus = useCallback(async (target?: string) => {
    if (remote) return
    if (!target || offlineRef.current || privacyRef.current) return
    try { flash((await api('focus', accessRef.current?.csrf, { target })).message) }
    catch (error) { flash(error instanceof ApiError ? error.message : 'Mac 切换回执未知，请查看 Mac') }
  }, [flash])
  const openLink = useCallback(async (url?: string) => {
    if (!url || offlineRef.current || privacyRef.current) return
    if (remote) return localJump(url)
    try { flash((await api('open-link', accessRef.current?.csrf, { url })).message) }
    catch (error) { flash(error instanceof ApiError ? error.message : 'Mac 打开链接回执未知，请查看 Mac') }
  }, [flash])
  const workRefreshingRef = useRef(workRefreshing)
  workRefreshingRef.current = workRefreshing
  const refreshWorkItems = useCallback(async () => {
    if (offlineRef.current || workRefreshingRef.current) return
    activity.current = Date.now()
    setWorkRefreshing(true)
    try {
      await api('items/refresh', accessRef.current?.csrf, {})
      flash('工作事项已刷新')
    } catch (error) {
      flash(error instanceof ApiError ? error.message : '事项刷新失败，请稍后重试')
    } finally {
      setWorkRefreshing(false)
    }
  }, [flash])
  const togglePin = useCallback(async (entry: WorkItemRecord) => {
    if (offlineRef.current) return
    activity.current = Date.now()
    const nextPinned = !entry.pinned
    try {
      await api(`items/${encodeURIComponent(entry.uid)}/pin`, accessRef.current?.csrf, { pinned: nextPinned })
      flash(nextPinned ? `已置顶事项 #${entry.number}` : `已取消置顶 #${entry.number}`)
    } catch (error) {
      flash(error instanceof ApiError ? error.message : '置顶更新失败')
    }
  }, [flash])

  const selectedSignalForFetch = selected.type === 'signal'
    ? snapshot?.signals?.items.find(s => s.id === selected.id)
    : undefined
  const needsColdWorkItems = remote || stageView === 'items'
    || selected.type === 'workItem'
    || Boolean(selectedSignalForFetch && selectedSignalForFetch.itemNumber !== undefined)
    || Boolean(selected.type === 'lens' && rail.activeLens?.matches.some(m => m.kind === 'item'))
  const serverWorkItemsRev = snapshot?.workItemsRevision ?? ''
  useEffect(() => {
    if ((remote && relayStatus !== 'online') || !access?.paired || !needsColdWorkItems || !serverWorkItemsRev) return
    if (snapshot?.workItems !== undefined) return
    if (workItemsBundle.revision === serverWorkItemsRev) return
    const controller = new AbortController()
    api<WorkItemsPayload>('work-items', undefined, undefined, controller.signal)
      .then(data => {
        if (controller.signal.aborted) return
        setWorkItemsBundle({
          revision: data.workItemsRevision,
          workItems: data.workItems,
          orchestrationGoals: data.orchestrationGoals
        })
      })
      .catch(() => { /* Retry on next revision or view interaction. */ })
    return () => controller.abort()
  }, [relayStatus, access?.paired, needsColdWorkItems, serverWorkItemsRev, snapshot?.workItems, workItemsBundle.revision])

  const onSelectSignalCard = useCallback((id: string) => togglePick({ type: 'signal', id }), [togglePick])
  const onSelectWorkItemCard = useCallback((num: number) => togglePick({ type: 'workItem', number: num }), [togglePick])
  const onEnterWorkScope = useCallback((scope: WorkBoardScope) => {
    activity.current = Date.now()
    setWorkScope(scope)
    setWorkLevel('list')
    setWorkFiltersOpen(false)
  }, [])
  const onBackToWorkOverview = useCallback(() => {
    activity.current = Date.now()
    setWorkQuery('')
    setWorkLevel('overview')
    setWorkFiltersOpen(false)
  }, [])
  const onToggleWorkPin = useCallback((entry: WorkItemRecord) => { void togglePin(entry) }, [togglePin])
  const onRefreshWork = useCallback(() => { void refreshWorkItems() }, [refreshWorkItems])
  const onWorkQueryChange = useCallback((next: string) => {
    activity.current = Date.now()
    setWorkQuery(next)
  }, [])
  const onClearWorkQuery = useCallback(() => setWorkQuery(''), [])
  const onCloseWorkFilters = useCallback(() => setWorkFiltersOpen(false), [])
  const onPickAuto = useCallback(() => pick({ type: 'auto' }), [pick])
  const onPickTelemetry = useCallback(() => pick({ type: 'telemetry' }), [pick])
  const onPickQuota = useCallback(() => pick({ type: 'quota' }), [pick])
  const onPickBotFromChild = useCallback((b: Bot) => pick({ type: 'bot', id: b.id }, b.sessions), [pick])
  const onPickSignalFromChild = useCallback((id: string) => pick({ type: 'signal', id }), [pick])
  const onReleaseP1 = useCallback(() => {
    activity.current = Date.now()
    setSelection(undefined)
  }, [])
  const onOpenLensFromSlot = useCallback(() => {
    if ((snapshotRef.current?.items.length ?? 0) > 0) {
      pick({ type: 'lens' })
    } else {
      activity.current = Date.now()
      setSelection(undefined)
    }
  }, [pick])
  const activeLensRef = useRef(rail.activeLens)
  activeLensRef.current = rail.activeLens
  const toggleLensPin = useCallback(() => {
    activity.current = Date.now()
    setPinnedLens(prev => prev ? null : (activeLensRef.current ?? null))
  }, [])
  const pauseLens = useCallback(() => {
    activity.current = Date.now()
    setLensPaused(true)
    store(LENS_PAUSED_KEY, true)
    setPinnedLens(null)
    if (selectionRef.current?.type === 'lens') setSelection(undefined)
  }, [])
  const resumeLens = useCallback(() => {
    activity.current = Date.now()
    setLensPaused(false)
    store(LENS_PAUSED_KEY, false)
  }, [])
  const dismissLensPerm = useCallback(() => {
    activity.current = Date.now()
    setLensPermDismissed(true)
    store(LENS_PERM_DISMISSED_KEY, true)
  }, [])
  const openLensSession = useCallback((card: ContextMatchCard) => {
    activity.current = Date.now()
    if (card.focus) {
      void focus(card.focus)
      return
    }
    if (card.botId) {
      const targetBot = (snapshotRef.current?.bots ?? []).find(b => b.id === card.botId)
      if (targetBot) pick({ type: 'bot', id: targetBot.id }, targetBot.sessions)
    }
  }, [focus, pick])
  const workItemsRef = useRef<WorkItemRecord[]>([])
  const onOpenLinkedItem = useCallback((num: number) => {
    const snapItems = snapshotRef.current?.items ?? []
    const hasWork = workItemsRef.current.some(w => w.number === num)
    const hasPending = snapItems.some(i => i.number === num)
    pick(hasWork || !hasPending ? { type: 'workItem', number: num } : { type: 'item', number: num })
  }, [pick])

  const botsForCount = snapshot?.bots ?? []
  const itemsForCount = snapshot?.items ?? []
  const runningCountForAccent = useMemo(() => {
    let count = 0
    for (const b of botsForCount) {
      if (botLight(b, itemsForCount, ackedErrors, now) === 'running') count++
    }
    return count
  }, [botsForCount, itemsForCount, ackedErrors, now])
  const telemetryAccent = useTelemetryAccent(selected.type === 'telemetry', runningCountForAccent)

  const workItems = snapshot?.workItems ?? workItemsBundle.workItems
  workItemsRef.current = workItems
  const orchestrationGoals = snapshot?.orchestrationGoals ?? workItemsBundle.orchestrationGoals
  const effectiveWorkLevel: 'overview' | 'list' = workQuery.trim() ? 'list' : workLevel
  const effectiveWorkScope: WorkBoardScope = workQuery.trim() && workLevel === 'overview' ? 'all_open' : workScope
  const filteredWorkItems = useMemo(
    () => stageView === 'items' && !briefingOpen && effectiveWorkLevel === 'list'
      ? filterWorkItems(workItems, { tag: effectiveWorkScope, query: workQuery })
      : [],
    [stageView, briefingOpen, effectiveWorkLevel, workItems, effectiveWorkScope, workQuery]
  )

  if (remote && !access) return <main className="relay-pair">
    <section>
      <div className="brand"><i className="led running" />ORCA DECK</div>
      <div className="relay-icon" aria-hidden="true">
        <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 15V8h7m22 0h7v7M6 33v7h7m22 0h7v-7M16 22h16v12H16zM19 22v-4a5 5 0 0 1 10 0v4m-5 5v2"/>
        </svg>
      </div>
      <span className="channel-tag">RELAY · E2EE</span>
      <h1>{relayStatus}</h1>
      <p>在 Mac 终端运行下方命令，用这台设备扫码连接。</p>
      <code>npm run manage -- relay pair</code>
      <small>二维码 5 分钟内有效，仅可使用一次。</small>
    </section>
  </main>
  if (!access) return <main className="pair"><h1>ORCA DECK</h1><p>{offline ? '连接中断 · 正在自动重连' : '正在连接 Mac'}</p></main>
  if (!access.paired) return <Pair access={access} onPair={result => { lastRef.current = Date.now(); setNow(Date.now()); setAccess(result) }} />

  const items = snapshot?.items ?? []
  const workItemsSummary = snapshot?.workItemsSummary ?? summarizeWorkItems(workItems)
  const workItemsMeta = snapshot?.workItemsMeta ?? { syncedAt: null, refreshing: false, errors: [], partial: false }
  const signals = snapshot?.signals ?? emptySignalsSnapshot()
  const sigBadge = signalTabBadge(signals)
  const sigNavSummary = formatSignalsNavSummary(signals)
  const workNeedsAttention = (workItemsSummary.byTag.needs_confirm ?? 0) + (workItemsSummary.byTag.needs_decision ?? 0) > 0
  const workSynced = Boolean(workItemsMeta.syncedAt || workItems.length > 0)
  const workScopeLabel = effectiveWorkScope === 'all_open' ? '全部未结' : workItemTagMeta[effectiveWorkScope].label
  const briefingWindow = beijingPeriodRange(briefingPeriod, now, briefingDate)
  const bots = snapshot?.bots ?? []
  const stand = snapshot?.standalone ?? []
  const pageSize = botGridLayout.pageSize
  const totalPages = botGridLayout.stacked ? 1 : Math.max(1, Math.ceil(bots.length / pageSize))
  const visiblePage = Math.min(page, totalPages - 1)
  pagerRef.current = { visiblePage, totalPages, offline, stacked: botGridLayout.stacked }
  const pageBots = botGridLayout.stacked ? bots : bots.slice(visiblePage * pageSize, visiblePage * pageSize + pageSize)
  const totalNeeds = Math.max(1, Math.ceil(items.length / 2))
  const visibleNeeds = Math.min(needsPage, totalNeeds - 1)
  const visibleNeedsSlice = items.slice(visibleNeeds * 2, visibleNeeds * 2 + 2)
  const next = (snapshot?.automations ?? []).filter(auto => auto.next !== null).sort((a, b) => a.next! - b.next!)[0]
  const item = selected.type === 'item' ? items.find(i => i.number === selected.number) : undefined
  const workItem = selected.type === 'workItem' ? workItems.find(w => w.number === selected.number) : undefined
  const bot = selected.type === 'bot' ? bots.find(b => b.id === selected.id) : undefined
  const signal: DeckSignalView | undefined = selected.type === 'signal' ? signals.items.find(s => s.id === selected.id) : undefined
  const linkedSignalItem = signal?.itemNumber !== undefined
    ? workItems.find(w => w.number === signal.itemNumber) ?? items.find(i => i.number === signal.itemNumber)
    : undefined
  const rawSessions = bot?.sessions ?? (selected.type === 'standalone' ? stand : undefined)
  const sessions = rawSessions
    ? [...rawSessions].sort((a, b) => {
      const aStall = isSessionStalled(a, now)
      const bStall = isSessionStalled(b, now)
      if (a.light === 'running' && b.light === 'running' && aStall !== bStall) return aStall ? -1 : 1
      if (a.light === 'running' && b.light === 'running' && aStall && bStall) {
        return (sessionSilentMs(b, now) ?? 0) - (sessionSilentMs(a, now) ?? 0)
      }
      return compareSessions(a, b)
    })
    : undefined
  const focusTarget = selected.type === 'signal'
    ? linkedSignalItem?.focus
    : selected.type === 'workItem'
      ? workItem?.focus
      : selected.type === 'lens'
        ? rail.activeLens?.matches.find(m => m.focus)?.focus
        : item ? item.focus : sessions ? sessions.find(s => s.focus)?.focus
          : items[0]?.focus ?? [...stand, ...bots.flatMap(b => b.sessions)].sort(compareSessions).find(s => s.focus)?.focus
  const hasItems = Boolean(snapshot?.sources.items.at)
  const itemsFailed = Boolean(snapshot?.sources.items.failed)
  const needsKind: NeedsStatusKind = needsStatusKind(items.length, hasItems, itemsFailed)
  const partial = snapshot && Object.values(snapshot.sources).some(source => source.failed)
  const displayNeeds = items.length > 0 || hasItems ? items.length : '—'
  const ambient = (snapshot?.idle || new Date(now).getHours() < 6) && now - activity.current > 45_000 && !items.length
  const fresh = snapshot?.sources.worktrees.at ?? null
  const [x, y] = pixelShiftAt(Math.floor(Math.max(0, now - mountedAt.current) / PIXEL_SHIFT_INTERVAL_MS))
  const activePulse = pulse && now - pulse.at < 2500 ? pulse : undefined
  const arriveSweep = ritual?.kind === 'arrive' && now - ritual.at < 2300
  const clearSettle = ritual?.kind === 'clear' && now - ritual.at < 2000
  const botLights = new Map(bots.map(b => [b.id, botLight(b, items, ackedErrors, now)]))
  const botUnread = bot ? bot.sessions.filter(s => s.unread) : []
  const botSeen = !!botUnread.length && botUnread.every(s => glanced[s.key] === s.revision)
  const botTone = bot ? tileTone(botLights.get(bot.id)!, botSeen) : undefined
  const botErrorAcked = bot ? isBotErrorAcked(bot, ackedErrors, now) : false
  const lights = [...botLights.values()]
  const runningCount = lights.filter(light => light === 'running').length
  const faultSummary = summarizeFaults(bots, items, signals, ackedErrors, now)
  const errorCount = faultSummary.total
  const allQuotas = snapshot?.quota ?? []
  const visibleQuotas = allQuotas.slice(0, 2)
  const quotaBadgeLevel = worstQuotaLevel(visibleQuotas)
  const autoSynced = Boolean(snapshot?.sources.automations.at)
  const autoTotal = snapshot?.automations.length ?? 0
  const fullVisibility = (document.fullscreenEnabled || webkitDocument.webkitFullscreenEnabled) && !standaloneDisplay()
    ? '' : ' mobile-only'

  const inspectorAccent = selected.type === 'bot' ? 'accent-sky'
    : selected.type === 'item' ? 'accent-needs'
    : selected.type === 'lens' ? 'accent-lens'
    : selected.type === 'workItem' ? (workItem?.tags.includes('blocked') ? 'accent-low' : workItem?.status === 'needs-you' ? 'accent-needs' : 'accent-sky')
    : selected.type === 'signal' ? (signal?.effectiveStatus === 'error' ? 'accent-low' : signal?.effectiveStatus === 'warn' || signal?.effectiveStatus === 'stale' ? 'accent-needs' : 'accent-sky')
    : selected.type === 'faults' ? (faultSummary.total > 0 ? 'accent-low' : '')
    : selected.type === 'telemetry' ? telemetryAccent
    : selected.type === 'quota' && (quotaBadgeLevel === 'low' || quotaBadgeLevel === 'warn') ? `accent-${quotaBadgeLevel}`
    : ''
  const inspectorEyebrow =
    selected.type === 'item' ? 'LIVE · 待拍板' :
    selected.type === 'lens' ? 'LIVE · 第二大脑' :
    selected.type === 'workItem' ? `LIVE · 工作事项 #${selected.number}` :
    selected.type === 'bot' ? `LIVE · ${bot ? primaryText(botLights.get(bot.id)!) : 'Bot'}` :
    selected.type === 'signal' ? `LIVE · 态势 · ${signal ? signalStatusMeta[signal.effectiveStatus].label : '已移除'}` :
    selected.type === 'faults' ? 'LIVE · 故障来源' :
    selected.type === 'standalone' ? 'LIVE · 独立工作区' :
    selected.type === 'quota' ? 'LIVE · 模型额度' :
    selected.type === 'auto' ? 'LIVE · 自动化排程' :
    selected.type === 'telemetry' ? 'LIVE · 算力遥测' :
    'LIVE · 值守'
  const inspectorHeading =
    item?.title ?? workItem?.title ?? bot?.name ?? signal?.title ?? (
      selected.type === 'lens'
        ? (rail.activeLens?.sourceApp ? `第二大脑 · ${rail.activeLens.sourceApp}` : '活体第二大脑')
        : ({
          item: '事项状态已变化',
          workItem: '事项状态已变化',
          bot: 'Bot 暂不可用',
          signal: '态势信号已移除',
          faults: '故障总览',
          auto: '自动化排程',
          quota: '模型通道剩余额度',
          standalone: '独立工作区',
          telemetry: '全军团算力遥测',
          needs: 'Mac · 值守'
        }[selected.type])
    )
  const signalMacLink = selected.type === 'signal' ? signal?.deepLink : undefined
  const macJumpEnabled = Boolean(!privacy && !offline && (signalMacLink || focusTarget))
  const handleMacJump = () => {
    if (signalMacLink) void openLink(signalMacLink)
    else void focus(focusTarget)
  }

  const renderStageTabs = (active: StageView) => (
    <div className="wall-tabs wall-title" role="tablist" aria-label="主视图切换">
      <button
        type="button"
        role="tab"
        className={`wall-tab ${active === 'bots' ? 'active' : ''}`}
        data-stage-tab="bots"
        aria-selected={active === 'bots'}
        onClick={() => { activity.current = Date.now(); setWorkFiltersOpen(false); setStageView('bots') }}
      >
        <span>BOT</span>
      </button>
      <button
        type="button"
        role="tab"
        className={`wall-tab ${active === 'items' ? 'active' : ''}`}
        data-stage-tab="items"
        aria-selected={active === 'items'}
        onClick={() => { activity.current = Date.now(); setWorkFiltersOpen(false); setStageView('items') }}
      >
        {workNeedsAttention && <i className="led needs wall-tab-dot" data-items-tab-dot="needs" aria-hidden="true" />}
        <span>事项</span>
      </button>
      <button
        type="button"
        role="tab"
        className={`wall-tab ${active === 'signals' ? 'active' : ''}`}
        data-stage-tab="signals"
        aria-selected={active === 'signals'}
        onClick={() => { activity.current = Date.now(); setWorkFiltersOpen(false); setStageView('signals') }}
      >
        {sigBadge.tone === 'error' && <i className="led error wall-tab-dot" data-signals-tab-dot="error" aria-hidden="true" />}
        {sigBadge.tone === 'warn' && <i className="led needs wall-tab-dot" data-signals-tab-dot="warn" aria-hidden="true" />}
        <span>态势</span>
      </button>
    </div>
  )

  const mode: DeckMode = snapshot?.mode ?? access.mode ?? 'adb'
  const showMic = remote || mode === 'adb' || new URLSearchParams(location.search).get('mic') === '1'
  const serverMic = snapshot?.mic
  const micServerUnavailable = Boolean(serverMic && (!serverMic.supported || !serverMic.available))
  const micOn = micState.phase === 'on'
  const micBusy = micState.phase === 'connecting' || micState.phase === 'reconnecting'
  const micVisualState: 'on' | 'connecting' | 'reconnecting' | 'error' | 'unavailable' | 'off' =
    micState.phase === 'on' ? 'on'
      : micState.phase === 'connecting' ? 'connecting'
      : micState.phase === 'reconnecting' ? 'reconnecting'
      : micState.phase === 'error' || Boolean(serverMic?.error) ? 'error'
      : micServerUnavailable ? 'unavailable'
      : 'off'
  const micAriaLabel =
    micOn ? `关闭副屏麦克风（当前输出至 ${micState.deviceName ?? serverMic?.deviceName ?? '虚拟麦克风'}）`
      : micBusy ? '正在连接副屏麦克风，点击取消'
      : micServerUnavailable ? '副屏麦克风未就绪，点击重试或查看安装指引'
      : '开启副屏麦克风'
  const handleMicToggle = () => {
    if (offline) {
      showMicNotice('当前与 Mac 处于离线状态，恢复连接后再开启麦克风')
      return
    }
    void micClientRef.current?.toggle()
  }
  return <main className={`deck ${privacy ? 'private' : ''} ${offline ? 'offline' : ''} ${ambient ? 'ambient' : ''}`}
    data-mode={mode}
    data-channel={remote ? "relay" : location.protocol === "https:" ? "lan" : "usb"}
    onPointerDown={() => { activity.current = Date.now() }} onKeyDown={() => { activity.current = Date.now() }}
    onInput={() => { activity.current = Date.now() }}
    data-pixel-shift={`${x},${y}`}
    style={x || y ? { transform: `translate(${x}px, ${y}px)` } : undefined}>
    {offline && <div className="offline-banner" role="alert">离线 {Math.floor((now - lastRef.current) / 1000)}s · 正在自动重连</div>}

    {/* Module 1: Top Status Bar */}
    <header className="top">
      <div className="top-main">
        <div className="identity">
          <span className="brand"><i className={`led ${partial || fresh === null ? 'needs' : 'ok'}`} />ORCA DECK</span>
          {remote ? <span className="channel-tag">{formatChannelTag('RELAY', offline ? '重连中' : 'E2EE')}</span> :
            <div className="local-sync"><span>{location.protocol === 'https:' ? 'LAN' : 'USB'}</span> <SyncMeta partial={Boolean(partial)} fresh={fresh} /></div>}
        </div>
        <SpeedCapsule runningCount={runningCount} selected={selected.type === 'telemetry'} onPick={onPickTelemetry} />
        <div className={`kpi-capsule ${clearSettle ? 'clear-settle' : ''}`}>
          <button
            className={`kpi kpi-needs ${items.length > 0 ? 'needs active' : needsKind === 'clear' ? 'ok dormant' : 'unverified dormant'}`}
            aria-pressed={selected.type === 'needs' || selected.type === 'item'}
            onClick={() => pick(items[0] ? { type: 'item', number: items[0].number } : { type: 'needs' })}
          >
            <b>{displayNeeds}</b>
            <span className="kpi-copy">
              <span className="kpi-label">待拍板<i className="kpi-chev" aria-hidden="true">›</i></span>
              {needsKind === 'clear' && <span className="kpi-badge ok" data-needs-status="clear">✓ 已清</span>}
              {needsKind === 'unverified' && <span className="kpi-badge unverified" data-needs-status="unverified">待核</span>}
            </span>
          </button>
          <i className="kpi-sep" aria-hidden="true" />
          <div className={`kpi running ${runningCount > 0 ? 'active' : 'dormant'}`}>
            <b>{fresh === null ? '—' : runningCount}</b>
            <span className="kpi-label">运行中</span>
          </div>
          <i className="kpi-sep" aria-hidden="true" />
          <button
            type="button"
            className={`kpi kpi-fault ${errorCount > 0 ? 'error active' : 'idle dormant'}`}
            aria-pressed={selected.type === 'faults'}
            data-kpi-faults="true"
            onClick={() => pick({ type: 'faults' })}
          >
            <b>{fresh === null && faultSummary.signalCount === 0 ? '—' : errorCount}</b>
            <span className="kpi-label">故障</span>
          </button>
        </div>
      </div>

      <div className="top-side tools">
        <button className={`quota-mini ${quotaBadgeLevel}`} onClick={() => pick({ type: 'quota' })} aria-pressed={selected.type === 'quota'}>
          {visibleQuotas.length ? visibleQuotas.map(quota => {
            const current = tightestQuotaWindow(quota)
            const level = current?.level ?? 'none'
            const label = quota.name === 'antigravity' ? 'AGY' : quota.name.toUpperCase()
            return <div className={`mini ${level}`} key={quota.name}>
              <span className="mini-head">
                <span className="mini-ch">{label}</span>
                {current && <span className="mini-win">{current.label}</span>}
                <strong>{current ? `${current.window.remaining}%` : '—'}</strong>
              </span>
              <Meter window={current?.window ?? null} />
            </div>
          }) : <span className="quota-empty">剩余额度 —</span>}
        </button>

        {showMic && (
          <button
            ref={micBtnRef}
            type="button"
            className={`mic-capsule ${micVisualState}`}
            data-mic-state={micVisualState}
            aria-pressed={micOn || micBusy}
            aria-label={micAriaLabel}
            title={micAriaLabel}
            onClick={handleMicToggle}
          >
            <MicIcon active={micOn} />
            {micOn || micBusy ? (
              <span className="mic-bars" aria-hidden="true">
                <i className="mic-bar b1" />
                <i className="mic-bar b2" />
                <i className="mic-bar b3" />
              </span>
            ) : (
              <span className="mic-label">MIC</span>
            )}
            {(micVisualState === 'unavailable' || micVisualState === 'error') && (
              <i className="mic-warn-dot" aria-hidden="true" />
            )}
          </button>
        )}

        <div className="util-segment" role="group" aria-label="显示控制">
          <button
            className="btn-ghost seg-btn"
            aria-pressed={privacy}
            aria-label="隐私"
            onClick={() => { setPrivacy(!privacy); store('deck:privacy', !privacy) }}
          >
            <EyeIcon hidden={privacy} />
            <span>隐私</span>
          </button>
          <i className={`seg-sep${fullVisibility}`} aria-hidden="true" />
          <button
            className={`btn-ghost seg-btn full-toggle${fullVisibility}`}
            aria-label={full ? '退出全屏' : '全屏'}
            aria-pressed={full}
            onClick={toggleFullscreen}
          >
            <FullscreenIcon active={full} />
          </button>
        </div>

        <TopClock wake={wake} />
      </div>
    </header>

    <div className="deck-body" inert={offline} data-detail={Boolean(selection)}>
      <section className={`wall ${stageView === 'items' ? 'wall-items-mode' : stageView === 'signals' ? 'wall-signals-mode' : ''}`}>
        <div className="wall-head">
          {/* Module 2: Collapsible Needs You Banner (0 height when empty or in Work Items mode) */}
          <div className={`needs-collapse ${stageView === 'bots' && items.length > 0 ? 'open' : ''}`} aria-hidden={stageView !== 'bots' || items.length === 0}>
            <div className="needs-collapse-inner">
              {stageView === 'bots' && items.length > 0 && (
                <section className={`needs-panel needs ${activePulse?.needs ? 'arrival' : ''} ${arriveSweep ? 'sweep' : ''}`}>
                  <div className="section-head">
                    <strong>
                      <i className="led needs" />
                      <span>待你拍板</span>
                      <span className="needs-count">{items.length}</span>
                    </strong>
                    {totalNeeds > 1 && (
                      <button className="btn-ghost needs-pager" onClick={() => setNeedsPage((visibleNeeds + 1) % totalNeeds)}>
                        {visibleNeeds + 1}/{totalNeeds} 下一页 ›
                      </button>
                    )}
                  </div>
                  <div className={`needs-grid ${visibleNeedsSlice.length === 1 ? 'single' : 'double'}`}>
                    {visibleNeedsSlice.map(entry => (
                      <button
                        className="needs-tile"
                        aria-pressed={item?.uid === entry.uid}
                        key={entry.uid}
                        onClick={() => togglePick({ type: 'item', number: entry.number })}
                      >
                        <strong className="needs-title sensitive">{entry.title}</strong>
                        <span className="needs-meta sensitive">#{entry.number} · {entry.owner} · {age(now, entry.updatedAt)}</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
            </div>
          </div>

          {/* Module 3: Unified Single-Row Stage Header (Zero Parent-Child Inversion) */}
          <div
            className="wall-nav"
            data-nav-mode={stageView === 'bots' ? 'bots' : stageView === 'signals' ? 'signals' : briefingOpen ? 'briefing' : effectiveWorkLevel === 'list' ? 'items-list' : 'items-overview'}
          >
            {stageView === 'bots' ? (
              <>
                <div className="wall-nav-left">
                  {renderStageTabs('bots')}
                  <span className="eyebrow wall-count">BOTS · {bots.length}</span>
                  {items.length === 0 && (
                    needsKind === 'clear'
                      ? <span className="wall-clear-pill ok" data-wall-needs="clear">✓ 已清</span>
                      : <span className="wall-clear-pill unverified" data-wall-needs="unverified">待核</span>
                  )}
                </div>
                <div className="wall-nav-right">
                  {stand.length > 0 && (
                    <button
                      aria-pressed={selected.type === 'standalone'}
                      className={`btn-secondary standalone-btn ${activePulse?.faults.includes('standalone') ? 'error arrival' : ''}`}
                      onClick={() => pick({ type: 'standalone' }, stand)}
                    >
                      <span>独立工作区</span>
                      <span className="standalone-num">{stand.length}</span>
                      <span className="chev" aria-hidden="true">›</span>
                    </button>
                  )}
                  {!botGridLayout.stacked && totalPages > 1 && (
                    <div className={`wall-pager ${dragPhase === 'dragging' ? 'dragging' : ''}`} ref={pagerRefEl}>
                      <button className="btn-ghost pager-arrow" aria-label="上一页 Bot" disabled={visiblePage === 0} onClick={() => goToPage(visiblePage - 1, -1)}>‹</button>
                      <div className="pager-dots" aria-hidden="true">
                        {Array.from({ length: totalPages }, (_, idx) => (
                          <span key={idx} className={`pager-dot ${idx === visiblePage ? 'active' : ''}`}><i /></span>
                        ))}
                      </div>
                      <span className="wall-page">{visiblePage + 1}/{totalPages}</span>
                      <button className="btn-ghost pager-arrow" aria-label="下一页 Bot" disabled={visiblePage + 1 === totalPages} onClick={() => goToPage(visiblePage + 1, 1)}>›</button>
                    </div>
                  )}
                </div>
              </>
            ) : stageView === 'signals' ? (
              <>
                <div className="wall-nav-left">
                  {renderStageTabs('signals')}
                </div>
                <div className="wall-nav-right">
                  <span className={`signals-nav-summary tone-${sigNavSummary.tone}`} data-signals-summary="true">
                    {sigNavSummary.tone !== 'silent' && (
                      <i className={`led ${sigNavSummary.tone === 'error' ? 'error' : sigNavSummary.tone === 'warn' ? 'needs' : 'ok'}`} aria-hidden="true" />
                    )}
                    <span>{sigNavSummary.text}</span>
                  </span>
                </div>
              </>
            ) : briefingOpen ? (
              <>
                <div className="wall-nav-left">
                  <button
                    type="button"
                    className="btn-secondary wi-back-btn wall-title"
                    data-briefing-close="true"
                    onClick={() => {
                      activity.current = Date.now()
                      setBriefingOpen(false)
                    }}
                  >
                    ← <span>返回<span className="wi-back-prefix">工作</span>事项</span>
                  </button>
                  <div className="wi-nav-scope wi-briefing-heading">
                    <strong data-briefing-title="true">工作简报</strong>
                    <span className="wi-tz-badge">
                      {briefingPeriod === 'week'
                        ? `${briefingWindow.startDate.slice(5)}~${briefingWindow.endDate.slice(5)} · UTC+8`
                        : 'UTC+8'}
                    </span>
                  </div>
                </div>
                <div className="wall-nav-right">
                  <div className="wi-period-group" role="group" aria-label="简报周期">
                    {(['today', 'yesterday', 'week'] as const).map(p => (
                      <button
                        key={p}
                        type="button"
                        className="btn-ghost wi-period-btn"
                        data-briefing-period={p}
                        aria-pressed={briefingPeriod === p}
                        onClick={() => {
                          activity.current = Date.now()
                          setBriefingPeriod(p)
                        }}
                      >
                        {p === 'today' ? '今天' : p === 'yesterday' ? '昨天' : '本周'}
                      </button>
                    ))}
                  </div>
                  <label className="wi-date-wrap" aria-label="指定北京时间日期">
                    <input
                      type="date"
                      className="wi-date-input"
                      data-briefing-date="true"
                      value={briefingPeriod === 'date' ? briefingDate : briefingWindow.startDate}
                      onChange={event => {
                        if (event.target.value) {
                          activity.current = Date.now()
                          setBriefingDate(event.target.value)
                          setBriefingPeriod('date')
                        }
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn-secondary wi-refresh-btn"
                    aria-label="手动刷新工作事项"
                    data-work-refresh="true"
                    disabled={offline || workRefreshing || workItemsMeta.refreshing}
                    onClick={() => void refreshWorkItems()}
                  >
                    <RefreshIcon spinning={workRefreshing || workItemsMeta.refreshing} />
                  </button>
                </div>
              </>
            ) : effectiveWorkLevel === 'list' ? (
              <>
                <div className="wall-nav-left">
                  <button
                    type="button"
                    className="btn-secondary wi-back-btn wall-title"
                    data-wi-back="true"
                    onClick={onBackToWorkOverview}
                  >
                    ← <span><span className="wi-back-prefix">状态</span>看板</span>
                  </button>
                  <div className="wi-nav-scope">
                    <strong data-wi-scope-label="true">{workScopeLabel}</strong>
                    <span className="wi-nav-sep" aria-hidden="true">·</span>
                    <span className="wi-crumb-count" data-wi-scope-count={filteredWorkItems.length}>{filteredWorkItems.length}</span>
                  </div>
                  {!mobileViewport && workItemsMeta.errors.length > 0 && (
                    <span className="wi-err-pill" title={workItemsMeta.errors.join('；')} data-work-errors="true">
                      <i className="led needs" aria-hidden="true" />
                      <span>异常 {workItemsMeta.errors.length}</span>
                    </span>
                  )}
                </div>
                <div className="wall-nav-right">
                  {mobileViewport ? (
                    <button
                      type="button"
                      className={`btn-secondary wi-filter-toggle ${workFiltersOpen ? 'open' : ''} ${workQuery.trim() ? 'has-query' : ''}`}
                      data-work-filter-toggle="true"
                      aria-expanded={workFiltersOpen}
                      aria-controls="wi-mobile-filter-drawer"
                      onClick={() => {
                        activity.current = Date.now()
                        setWorkFiltersOpen(v => !v)
                      }}
                    >
                      <span>筛选</span>
                      {workQuery.trim() && <i className="wi-filter-dot" data-filter-active-dot="true" aria-hidden="true" />}
                      <span className="wi-filter-chev" aria-hidden="true">{workFiltersOpen ? '▴' : '▾'}</span>
                    </button>
                  ) : (
                    <label className="wi-search-box" aria-label="关键词搜索工作事项">
                      <SearchIcon />
                      <input
                        type="search"
                        value={workQuery}
                        placeholder="搜索事项 / Bot…"
                        data-work-search="true"
                        onChange={event => {
                          activity.current = Date.now()
                          setWorkQuery(event.target.value)
                        }}
                      />
                      {workQuery && (
                        <button
                          type="button"
                          className="btn-ghost wi-search-clear"
                          aria-label="清除搜索"
                          onClick={() => setWorkQuery('')}
                        >
                          ✕
                        </button>
                      )}
                    </label>
                  )}
                  <button
                    type="button"
                    className="btn-secondary wi-refresh-btn"
                    aria-label="手动刷新工作事项"
                    data-work-refresh="true"
                    disabled={offline || workRefreshing || workItemsMeta.refreshing}
                    onClick={() => void refreshWorkItems()}
                  >
                    <RefreshIcon spinning={workRefreshing || workItemsMeta.refreshing} />
                  </button>
                  <button
                    type="button"
                    className="btn-secondary wi-briefing-btn standalone-btn"
                    data-briefing-btn="true"
                    aria-label={`工作简报 · 今日完成 ${workSynced ? workItemsSummary.todayCompletedCount : '—'}`}
                    onClick={() => {
                      activity.current = Date.now()
                      setWorkFiltersOpen(false)
                      setBriefingOpen(true)
                    }}
                  >
                    <BriefingIcon />
                    <span>{mobileViewport ? '简报' : '工作简报'}</span>
                    {!mobileViewport && (
                      <>
                        <span className="wi-btn-dot" aria-hidden="true">·</span>
                        <span className="standalone-num" data-work-today-done={workItemsSummary.todayCompletedCount}>
                          {workSynced ? workItemsSummary.todayCompletedCount : '—'}
                        </span>
                        <span className="chev" aria-hidden="true">›</span>
                      </>
                    )}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="wall-nav-left">
                  {renderStageTabs('items')}
                  {workItemsMeta.errors.length > 0 ? (
                    <span className="wi-err-pill" title={workItemsMeta.errors.join('；')} data-work-errors="true">
                      <i className="led needs" aria-hidden="true" />
                      <span>异常 {workItemsMeta.errors.length}</span>
                    </span>
                  ) : (workRefreshing || workItemsMeta.refreshing) ? (
                    <span className="wi-sync-pill" data-work-sync="refreshing">同步中…</span>
                  ) : !workSynced ? (
                    <span className="wi-sync-pill" data-work-sync="pending">待同步</span>
                  ) : null}
                </div>
                <div className="wall-nav-right">
                  <label className="wi-search-box" aria-label="关键词搜索工作事项">
                    <SearchIcon />
                    <input
                      type="search"
                      value={workQuery}
                      placeholder="搜索事项 / Bot…"
                      data-work-search="true"
                      onChange={event => {
                        activity.current = Date.now()
                        const nextVal = event.target.value
                        setWorkQuery(nextVal)
                        if (mobileViewport && nextVal.trim()) setWorkFiltersOpen(true)
                      }}
                    />
                    {workQuery && (
                      <button
                        type="button"
                        className="btn-ghost wi-search-clear"
                        aria-label="清除搜索"
                        onClick={() => setWorkQuery('')}
                      >
                        ✕
                      </button>
                    )}
                  </label>
                  <button
                    type="button"
                    className="btn-secondary wi-refresh-btn"
                    aria-label="手动刷新工作事项"
                    data-work-refresh="true"
                    disabled={offline || workRefreshing || workItemsMeta.refreshing}
                    onClick={() => void refreshWorkItems()}
                  >
                    <RefreshIcon spinning={workRefreshing || workItemsMeta.refreshing} />
                  </button>
                  <button
                    type="button"
                    className="btn-secondary wi-briefing-btn standalone-btn"
                    data-briefing-btn="true"
                    onClick={() => {
                      activity.current = Date.now()
                      setWorkFiltersOpen(false)
                      setBriefingOpen(true)
                    }}
                  >
                    <BriefingIcon />
                    <span><span className="wi-briefing-prefix">工作</span>简报</span>
                    <span className="wi-btn-dot" aria-hidden="true">·</span>
                    <span className="standalone-num" data-work-today-done={workItemsSummary.todayCompletedCount}>
                      {workSynced ? workItemsSummary.todayCompletedCount : '—'}
                    </span>
                    <span className="chev" aria-hidden="true">›</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        {stageView === 'bots' ? (
          /* Benchmark Bot Wall (Preserved Untouched on Tablet/Desktop; Single-Column Vertical Feed on Mobile) */
          <div
            className={`bot-stage ${botGridLayout.stacked ? 'stacked' : ''}`}
            data-bot-layout={botGridLayout.stacked ? 'stacked' : 'paged'}
            ref={stageRef}
            onPointerDown={botGridLayout.stacked ? undefined : handleStagePointerDown}
            onTouchStart={botGridLayout.stacked ? undefined : handleStageTouchStart}
            onClickCapture={botGridLayout.stacked ? undefined : handleStageClickCapture}
            onDragStart={event => event.preventDefault()}
          >
            <section
              key={botGridLayout.stacked ? 'stacked' : pageMotion.token}
              ref={gridRef}
              className={`bot-grid ${!botGridLayout.stacked && dragPhase === 'dragging' ? 'dragging' : ''} ${!botGridLayout.stacked && dragPhase === 'rebounding' ? 'rebounding' : ''} ${!botGridLayout.stacked && pageMotion.direction === 1 ? 'enter-next' : !botGridLayout.stacked && pageMotion.direction === -1 ? 'enter-prev' : ''}`}
              data-cols={botGridLayout.cols}
              data-rows={botGridLayout.rows}
              data-stacked={botGridLayout.stacked ? 'true' : 'false'}
              aria-label="Bot 灯墙"
              style={{
                '--bot-cols': botGridLayout.cols,
                '--bot-rows': botGridLayout.rows,
                ...(!botGridLayout.stacked && dragPhase === 'dragging'
                  ? { transform: `translate3d(${dragOffsetRef.current}px, 0, 0)` }
                  : !botGridLayout.stacked && dragPhase === 'rebounding'
                    ? { transform: 'translate3d(0px, 0, 0)' }
                    : {})
              } as React.CSSProperties}
              onAnimationEnd={event => {
                if (event.target === event.currentTarget) setPageMotion(old => old.direction ? { ...old, direction: 0 } : old)
              }}
              onTransitionEnd={event => {
                if (event.target === event.currentTarget && event.propertyName === 'transform') finishRebound()
              }}
            >
              {pageBots.map(b => {
                const unread = b.sessions.filter(s => s.unread)
                const seen = !!unread.length && unread.every(s => glanced[s.key] === s.revision)
                const light = botLights.get(b.id)!
                const tone = tileTone(light, seen)
                const botRunCount = botRunningCount(b)
                const maxElapsed = tone === 'running' ? botMaxRunningElapsedMs(b.sessions, now) : null
                const stalledSilent = tone === 'running' ? botStalledSilentMs(b.sessions, now) : null
                const elapsedText = maxElapsed !== null ? formatDuration(maxElapsed) : undefined
                const runDur = tone === 'running' ? runningMotionDurations(botRunCount) : undefined
                const tileStyle: (React.CSSProperties & Record<string, string | number | undefined>) | undefined = runDur ? {
                  '--run-aurora-dur': `${runDur.aurora}s`,
                  '--run-sheen-dur': `${runDur.sheen}s`,
                  '--run-halo-dur': `${runDur.halo}s`,
                  '--run-dot-dur': `${runDur.dot}s`
                } : undefined
                const summaryText = tone === 'running' && botRunCount >= 2 && elapsedText
                  ? `最长 ${elapsedText} · ${b.sessions.length} 会话`
                  : b.sessions.length ? `近6h · ${b.sessions.length} 个会话` : '空闲'
                const feedSummaryText = tone === 'running' && botRunCount >= 2 && elapsedText
                  ? `最长 ${elapsedText}`
                  : b.sessions.length ? `近6h · ${b.sessions.length} 会话` : ''
                return <button className={`bot-tile ${tone} ${stalledSilent !== null ? 'has-stall' : ''} ${seen ? 'glanced' : ''} ${activePulse?.faults.includes(b.id) ? 'arrival' : ''}`}
                  data-running-count={tone === 'running' ? Math.max(1, botRunCount) : undefined}
                  data-stalled={stalledSilent !== null ? 'true' : undefined}
                  style={tileStyle}
                  aria-pressed={bot?.id === b.id} key={b.id} onClick={() => togglePick({ type: 'bot', id: b.id }, b.sessions)}>
                  {botGridLayout.stacked ? (
                    <>
                      <BotAvatarView bot={b} light={tone} />
                      <span className="tile-feed-body">
                        <strong className="tile-name sensitive">{b.name}</strong>
                        <span className="tile-feed-meta">
                          <span className="tile-state"><i className="led" /><span className="tile-state-text">{tileStateLabel(light, botRunCount, elapsedText)}</span></span>
                          {feedSummaryText && <small className="tile-summary">{feedSummaryText}</small>}
                          {b.sessions.length > 0 && (
                            <span className="lights">
                              {b.sessions.slice(0, 4).map(s =>
                                <i key={s.key} className={`session-led ${isSessionStalled(s, now) ? 'stall' : s.light} ${s.unread && glanced[s.key] === s.revision ? 'glanced' : ''}`} />)}
                              {b.sessions.length > 4 && <small>+{b.sessions.length - 4}</small>}
                            </span>
                          )}
                        </span>
                      </span>
                      <span className="tile-feed-tail">
                        {stalledSilent !== null
                          ? <span className="stall-pip" data-stall-badge="true">疑似卡顿 · {formatDuration(stalledSilent)}</span>
                          : !!unread.length && <span className={`pip ${seen ? 'glanced' : ''}`}>{seen ? '已瞥' : '有更新'}</span>}
                        <span className="tile-chev" aria-hidden="true">›</span>
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="tile-status"><span className="tile-state"><i className="led" /><span className="tile-state-text">{tileStateLabel(light, botRunCount, elapsedText)}</span></span>
                        {stalledSilent !== null
                          ? <span className="stall-pip" data-stall-badge="true">疑似卡顿 · {formatDuration(stalledSilent)}</span>
                          : !!unread.length && <span className={`pip ${seen ? 'glanced' : ''}`}>{seen ? '已瞥' : '有更新'}</span>}</span>
                      <span className="tile-hero">
                        <BotAvatarView bot={b} light={tone} />
                        <strong className="tile-name sensitive">{b.name}</strong>
                      </span>
                      <span className="tile-foot"><span className="lights">{b.sessions.slice(0, 4).map(s =>
                        <i key={s.key} className={`session-led ${isSessionStalled(s, now) ? 'stall' : s.light} ${s.unread && glanced[s.key] === s.revision ? 'glanced' : ''}`} />)}
                        {b.sessions.length > 4 && <small>+{b.sessions.length - 4}</small>}</span>
                        <small>{summaryText}</small></span>
                    </>
                  )}
                </button>
              })}
            </section>
          </div>
        ) : stageView === 'signals' ? (
          <SignalsStage
            signals={signals}
            now={now}
            selectedId={selected.type === 'signal' ? selected.id : null}
            onSelectSignal={onSelectSignalCard}
          />
        ) : (
          <WorkItemsStage
            workItems={workItems}
            filteredItems={filteredWorkItems}
            summary={workItemsSummary}
            meta={workItemsMeta}
            orchestrations={orchestrationGoals}
            now={now}
            level={effectiveWorkLevel}
            activeScope={effectiveWorkScope}
            query={workQuery}
            briefingOpen={briefingOpen}
            briefingPeriod={briefingPeriod}
            briefingDate={briefingDate}
            selectedNumber={selected.type === 'workItem' ? selected.number : selected.type === 'item' ? selected.number : null}
            offline={offline}
            mobileLayout={mobileViewport}
            filtersOpen={workFiltersOpen}
            onEnterScope={onEnterWorkScope}
            onBackToOverview={onBackToWorkOverview}
            onSelectItem={onSelectWorkItemCard}
            onTogglePin={onToggleWorkPin}
            onRefresh={onRefreshWork}
            onQueryChange={onWorkQueryChange}
            onClearQuery={onClearWorkQuery}
            onCloseFilters={onCloseWorkFilters}
          />
        )}

        {/* Module 4: Bottom Automation Ticker */}
        <AutoBar
          next={next}
          autoSynced={autoSynced}
          autoTotal={autoTotal}
          selected={selected.type === 'auto'}
          onPick={onPickAuto}
        />
      </section>

      {/* Module 5: Right Real-Time Inspector Panel */}
      <aside className={`inspector ${inspectorAccent}`} data-rail-priority={rail.priority}>
        <header className="inspector-top">
          <div className="inspector-head-main">
            <div className="inspector-eyebrow-row">
              <span className={`eyebrow inspector-eyebrow ${item ? 'needs' : selected.type === 'lens' ? 'running' : workItem ? (workItem.tags.includes('blocked') ? 'error' : workItem.status === 'needs-you' ? 'needs' : 'running') : signal ? signalStatusMeta[signal.effectiveStatus].tone : selected.type === 'faults' && faultSummary.total > 0 ? 'error' : botTone ?? ''}`}>
                {(item || workItem || bot || signal || selected.type === 'lens' || (selected.type === 'faults' && faultSummary.total > 0)) && <i className="led" />}
                <span>{inspectorEyebrow}</span>
              </span>
              {bot && botErrorAcked && <span className="acked-error-badge" data-error-acked="true">已确认故障</span>}
            </div>
            <div className="inspector-title">
              {bot && <BotAvatarView bot={bot} light={botTone!} />}
              <h1 className={item || workItem || bot || signal ? 'sensitive' : ''}>{inspectorHeading}</h1>
            </div>
          </div>
          {remote ? <>
            <button className="btn-secondary mobile-only" disabled={privacy || offline} onClick={() => localJump()}>切换到 Orca</button>
            <button className="btn-ghost mobile-only" aria-label="关闭详情" onClick={() => setSelection(undefined)}>×</button>
          </> : <>
            <button
              className="btn-secondary mac-jump"
              disabled={!macJumpEnabled}
              onClick={handleMacJump}
            >
              切到 Mac ↗
            </button>
            <button className="btn-ghost mobile-only" aria-label="关闭详情" onClick={() => setSelection(undefined)}>×</button>
          </>}
        </header>

        {!remote && rail.showLensSlot && (
          <ContextLensSlot
            priority={rail.priority}
            cueLens={rail.cueLens}
            hasPendingItems={items.length > 0}
            onOpenLens={onOpenLensFromSlot}
            onReleaseP1={onReleaseP1}
          />
        )}

        {privacy ? (
          <div className="inspector-scroll" ref={scroll}>
            <div className="privacy-shield">
              <span className="eyebrow">PRIVACY SHIELD</span>
              <p>隐私遮罩已开启</p>
              <small>点击顶栏「隐私」恢复详情显示</small>
            </div>
          </div>
        ) : remote && !selection && item ? (
          <div className="inspector-scroll">
            <button className="focus-card interactive alert-warn" onClick={() => pick({ type: 'item', number: item.number })}>
              <strong className="focus-title">查看待拍板事项 ›</strong>
              <span className="focus-sub sensitive">#{item.number} · {item.owner}</span>
            </button>
          </div>
        ) : selected.type === 'item' ? (
          <ItemPane
            key={selected.number}
            number={selected.number}
            listed={item}
            snapshot={snapshot}
            csrf={access.csrf}
            offline={offline}
            privacy={privacy}
            focusTarget={focusTarget}
            onFocusMac={() => void focus(focusTarget)}
            accept={acceptSnapshot}
            flash={flash}
            pauseReturn={pauseReturn}
            scrollRef={scroll}
          />
        ) : selected.type === 'workItem' ? (
          <WorkItemInspector
            key={selected.number}
            workItem={workItem}
            snapshot={snapshot}
            csrf={access.csrf}
            offline={offline}
            privacy={privacy}
            focusTarget={focusTarget}
            onFocusMac={() => void focus(focusTarget)}
            onTogglePin={onToggleWorkPin}
            accept={acceptSnapshot}
            flash={flash}
            pauseReturn={pauseReturn}
            scrollRef={scroll}
            apiCall={api}
          />
        ) : (
          <div className="inspector-scroll" ref={scroll}>
            <div className={`inspector-view ${selected.type === 'lens' ? 'lens-fade' : ''}`} key={inspectorKey}>
              {selected.type === 'lens' && rail.activeLens ? (
                <ContextLensView
                  lens={rail.activeLens}
                  pinned={Boolean(pinnedLens)}
                  canReturnToNeeds={items.length > 0}
                  offline={offline}
                  privacy={privacy}
                  onTogglePin={toggleLensPin}
                  onPause={pauseLens}
                  onReturn={onReleaseP1}
                  onOpenItem={onOpenLinkedItem}
                  onOpenSignal={onPickSignalFromChild}
                  onOpenSession={openLensSession}
                />
              ) : sessions ? (
                <SessionList sessions={sessions} now={now} onFocus={focus} errorAcked={botErrorAcked} />
              ) : selected.type === 'signal' ? (
                <SignalInspector
                  signal={signal}
                  now={now}
                  offline={offline}
                  privacy={privacy}
                  hasLinkedItem={Boolean(linkedSignalItem)}
                  onOpenItem={onOpenLinkedItem}
                  onOpenLink={openLink}
                />
              ) : selected.type === 'faults' ? (
                <FaultsInspector
                  summary={faultSummary}
                  now={now}
                  onPickBot={onPickBotFromChild}
                  onPickSignal={onPickSignalFromChild}
                />
              ) : selected.type === 'telemetry' ? (
                <TelemetryView
                  runningCount={runningCount}
                  now={now}
                  systemReduced={systemReducedMotion}
                  motionPref={motionPref}
                  onToggleMotion={toggleMotionPref}
                />
              ) : selected.type === 'quota' ? (
                <QuotaView quotas={allQuotas} now={now} />
              ) : selected.type === 'auto' ? (
                <AutomationList automations={snapshot?.automations ?? []} synced={autoSynced} now={now} />
              ) : (
                <StandbyConsole
                  bots={bots}
                  botLights={botLights}
                  quotas={allQuotas}
                  deliveries={snapshot?.deliveries ?? []}
                  needsKind={needsKind}
                  now={now}
                  onPickBot={onPickBotFromChild}
                  onPickQuota={onPickQuota}
                  systemReduced={systemReducedMotion}
                  motionPref={motionPref}
                  onToggleMotion={toggleMotionPref}
                  lensPaused={lensPaused}
                  lensPermissionMissing={Boolean(liveLens?.permissionMissing)}
                  lensPermDismissed={lensPermDismissed}
                  onResumeLens={resumeLens}
                  onDismissLensPerm={dismissLensPerm}
                />
              )}
            </div>
          </div>
        )}
      </aside>
    </div>
    {micNotice && (
      <button
        type="button"
        className="mic-notice"
        role="status"
        aria-label="关闭麦克风提示"
        onClick={() => showMicNotice('')}
      >
        <i className="led needs" aria-hidden="true" />
        <span>{micNotice}</span>
        <small className="mic-notice-dismiss">轻触关闭</small>
      </button>
    )}
    {toast && <div className="toast" role="status">{toast}</div>}
  </main>
}

const StandbyConsole = React.memo(function StandbyConsole({
  bots, botLights, quotas, deliveries, needsKind, now, onPickBot, onPickQuota,
  systemReduced, motionPref, onToggleMotion,
  lensPaused, lensPermissionMissing, lensPermDismissed, onResumeLens, onDismissLensPerm
}: {
  bots: Bot[]; botLights: Map<string, Light>; quotas: Quota[]; deliveries: Delivery[];
  needsKind: NeedsStatusKind; now: number;
  onPickBot: (bot: Bot) => void; onPickQuota: () => void;
  systemReduced: boolean; motionPref: MotionPref; onToggleMotion: () => void;
  lensPaused: boolean; lensPermissionMissing: boolean; lensPermDismissed: boolean;
  onResumeLens: () => void; onDismissLensPerm: () => void;
}) {
  const [expanded, setExpanded] = useState(false)
  const runningEntries = bots
    .filter(b => botLights.get(b.id) === 'running')
    .map(b => ({ bot: b, summary: summarizeRunningBot(b.sessions, now) }))
    .sort((a, b) =>
      Number(b.summary.stalled) - Number(a.summary.stalled)
      || (b.summary.silentMs ?? 0) - (a.summary.silentMs ?? 0)
      || (b.summary.elapsedMs ?? 0) - (a.summary.elapsedMs ?? 0)
    )
  const stalledCount = runningEntries.filter(entry => entry.summary.stalled).length
  const errorBot = bots.find(b => botLights.get(b.id) === 'error')
  const failedDelivery = [...deliveries].reverse().find(d => d.state === 'failed' || d.state === 'unknown')
  const latestProcessed = [...deliveries].reverse().find(d => d.state === 'processed')

  const tightestQuota = quotas
    .map(q => ({ quota: q, tightest: tightestQuotaWindow(q) }))
    .filter((entry): entry is { quota: Quota; tightest: NonNullable<ReturnType<typeof tightestQuotaWindow>> } => Boolean(entry.tightest))
    .sort((a, b) => a.tightest.window.remaining - b.tightest.window.remaining)[0]
  const lowQuota = tightestQuota && (tightestQuota.tightest.level === 'low' || tightestQuota.tightest.level === 'warn') ? tightestQuota : undefined

  const recentAll = deliveries.slice(-10).reverse()
  const recentShown = expanded ? recentAll : recentAll.slice(0, 5)

  return <div className="standby-console">
    {/* 1. Top Focus Zone */}
    <section className="standby-focus">
      {failedDelivery ? (
        <div className="focus-card alert-error">
          <div className="focus-card-head">
            <span className="eyebrow focus-eyebrow error"><i className="led error" />ATTENTION · 回执待核</span>
          </div>
          <strong className="focus-title sensitive">#{failedDelivery.number} · {deliveryText[failedDelivery.state]}</strong>
          <small className="focus-sub">{age(now, failedDelivery.at)} 前发起 · 请在 Mac 端核对</small>
        </div>
      ) : lowQuota ? (
        <button className={`focus-card interactive alert-${lowQuota.tightest.level}`} onClick={onPickQuota}>
          <div className="focus-card-head">
            <span className={`eyebrow focus-eyebrow ${lowQuota.tightest.level}`}>
              <i className={`led ${lowQuota.tightest.level === 'low' ? 'quota-low' : 'quota-warn'}`} />
              QUOTA · {lowQuota.tightest.level === 'low' ? '低额预警' : '额度偏紧'}
            </span>
            <span className="focus-link">查看额度 ›</span>
          </div>
          <strong className="focus-title">
            {lowQuota.quota.name === 'antigravity' ? 'AGY' : lowQuota.quota.name.toUpperCase()} 剩 {lowQuota.tightest.window.remaining}%
          </strong>
          <small className="focus-sub">
            {lowQuota.tightest.label}最紧{lowQuota.tightest.window.resetsAt ? ` · ${countdown(now, lowQuota.tightest.window.resetsAt)} 后重置` : ''}
          </small>
        </button>
      ) : errorBot ? (
        <button className="focus-card interactive alert-error" onClick={() => onPickBot(errorBot)}>
          <div className="focus-card-head">
            <span className="eyebrow focus-eyebrow error"><i className="led error" />FAULT · 故障关注</span>
            <span className="focus-link">查看详情 ›</span>
          </div>
          <strong className="focus-title sensitive">{errorBot.name}</strong>
          <small className="focus-sub">{remote ? '存在异常会话 · 点击查看' : '存在异常会话 · 点击查看并切换 Mac'}</small>
        </button>
      ) : needsKind === 'unverified' ? (
        <div className="focus-card neutral">
          <div className="focus-card-head">
            <span className="eyebrow focus-eyebrow">PENDING CHECK · 待核</span>
          </div>
          <strong className="focus-title">正在核对待拍板清单</strong>
          <small className="focus-sub">等待 Mac 端返回最新事项快照</small>
        </div>
      ) : (
        <div className="focus-card clear">
          <div className="focus-card-head">
            <span className="eyebrow focus-eyebrow ok"><i className="led ok" />CLEAR · 0 待拍板</span>
          </div>
          <strong className="focus-title">当前无待拍板事项</strong>
          <small className="focus-sub sensitive">
            {latestProcessed ? `上次处理 #${latestProcessed.number} · ${age(now, latestProcessed.at)} 前` : '全部通道与任务运行平稳'}
          </small>
        </div>
      )}
    </section>

    {/* 2. Middle Active Bots Zone */}
    <section className="standby-section">
      <div className="standby-section-head">
        <span className="eyebrow">ACTIVE · 当前在忙</span>
        <span className="standby-meta">
          {stalledCount > 0 ? `${stalledCount} 个疑似卡顿 · ` : ''}{runningEntries.length} 个运行中
        </span>
      </div>
      {runningEntries.length > 0 ? (
        <div className="list-surface">
          {runningEntries.map(({ bot: b, summary }) => (
            <button
              className={`active-bot-row ${summary.stalled ? 'stalled' : ''}`}
              data-stalled={summary.stalled ? 'true' : undefined}
              key={b.id}
              onClick={() => onPickBot(b)}
            >
              <BotAvatarView bot={b} light="running" />
              <div className="active-bot-copy">
                <strong className="sensitive">{b.name}</strong>
                <small className={summary.stalled ? 'stall-text' : ''}>
                  <i className={`led ${summary.stalled ? 'stall' : 'running'}`} />
                  <span>{summary.label}</span>
                </small>
              </div>
              <span className="row-chev" aria-hidden="true">›</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="standby-quiet">当前无运行中 Bot · 全员静默值守</div>
      )}
    </section>

    {/* 3. Bottom Receipt Timeline */}
    <section className="standby-section">
      <div className="standby-section-head">
        <span className="eyebrow">RECEIPTS · 最近回执</span>
        {recentAll.length > 0 && <span className="standby-meta">近 {recentAll.length} 条</span>}
      </div>
      {recentShown.length > 0 ? (
        <>
          <ol className="receipt-timeline">
            {recentShown.map(d => (
              <li className={`timeline-item state-${d.state}`} key={eventKey(d)}>
                <i className="timeline-dot" aria-hidden="true" />
                <div className="timeline-body">
                  <span className="timeline-num sensitive">#{d.number}</span>
                  <span className="timeline-state sensitive">{deliveryText[d.state]}</span>
                  <small className="timeline-age">{age(now, d.at)} 前</small>
                </div>
              </li>
            ))}
          </ol>
          {recentAll.length > 5 && (
            <button className="btn-ghost timeline-toggle" onClick={() => setExpanded(v => !v)}>
              {expanded ? '收起回执' : `展开近 ${recentAll.length} 条 ›`}
            </button>
          )}
        </>
      ) : (
        <div className="standby-quiet">暂无近期处理回执</div>
      )}
    </section>

    {!remote && <StandbyLensFooter
      paused={lensPaused}
      permissionMissing={lensPermissionMissing}
      permDismissed={lensPermDismissed}
      onResume={onResumeLens}
      onDismissPerm={onDismissLensPerm}
    />}

    <MotionPrefBar systemReduced={systemReduced} motionPref={motionPref} onToggle={onToggleMotion} />
  </div>
})

const SessionList = React.memo(function SessionList({ sessions, now, onFocus, errorAcked }: {
  sessions: Session[]; now: number; onFocus: (target?: string) => Promise<void>; errorAcked?: boolean;
}) {
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  if (!sessions.length) return <p className="muted empty-hint">当前采集范围内暂无会话</p>
  const titles = sessions.map(s => s.title || '会话')
  return <div className="list-surface">
    {sessions.map(s => {
      const fullTitle = s.title || '会话'
      const { display, compacted } = compactSessionTitle(fullTitle, titles)
      const isExpanded = expandedKey === s.key
      const stalled = isSessionStalled(s, now)
      const elapsed = sessionElapsedMs(s, now)
      const silent = sessionSilentMs(s, now)
      const statusLabel = s.light === 'error'
        ? (s.historicalError ? '历史故障' : errorAcked ? '已确认故障' : primaryText(s.light))
        : primaryText(s.light)
      const subText = s.light === 'running'
        ? stalled
          ? `疑似卡顿 · ${formatDuration(silent ?? STALL_THRESHOLD_MS)} 无进展`
          : `运行中 · ${toolActionSessionLabel(s.toolName)}${elapsed !== null ? ` · ${formatDuration(elapsed)}` : ''}`
        : `${statusLabel}${s.at ? ` · ${age(now, s.at)} 前` : ''}`
      return <div className={`session-row ${stalled ? 'stalled' : ''}`} data-stalled={stalled ? 'true' : undefined} key={s.key}>
        <i className={`led ${stalled ? 'stall' : s.light}`} />
        <div className="session-main">
          {compacted ? (
            <button
              type="button"
              className={`session-title-btn ${isExpanded ? 'expanded' : ''}`}
              aria-expanded={isExpanded}
              onClick={() => setExpandedKey(isExpanded ? null : s.key)}
            >
              <strong className="sensitive">{isExpanded ? fullTitle : display}</strong>
            </button>
          ) : (
            <strong className="sensitive">{fullTitle}</strong>
          )}
          <small className={stalled ? 'stall-text' : s.light}>{subText}</small>
        </div>
        {!remote && <button className="btn-ghost row-jump" disabled={!s.focus} onClick={() => void onFocus(s.focus)}>切换 ↗</button>}
      </div>
    })}
  </div>
})

const TelemetryView = React.memo(function TelemetryView({
  runningCount, now, systemReduced, motionPref, onToggleMotion
}: {
  runningCount: number; now: number;
  systemReduced: boolean; motionPref: MotionPref; onToggleMotion: () => void;
}) {
  const live = useSyncExternalStore(telemetryStore.subscribe, telemetryStore.get)
  const telemetry = live ?? emptyTelemetry(now, runningCount > 0 ? 'waiting' : 'idle')
  const speed = speedDisplay(telemetry)
  const phaseLabel =
    telemetry.phase === 'active' ? '实时输出' :
    telemetry.phase === 'waiting' ? '等待样本' :
    telemetry.phase === 'unavailable' ? '数据源异常' :
    '全员空闲'
  const history = telemetry.today.history.slice(-15)
  const maxRate = Math.max(1, ...history.map(p => p.tokPerSec))
  const peakRate = history.reduce((best, p) => Math.max(best, p.tokPerSec), 0)
  const hitRate = telemetry.today.cacheHitRate
  const codex = telemetry.byProvider.codex
  const agy = telemetry.byProvider.agy
  const claude = telemetry.byProvider.claude
  const empty = isTelemetryEmpty(telemetry)

  return <div className="telemetry-stack">
    <section
      className={`telemetry-panel telemetry-hero-panel ${speed.tier} ${speed.animated ? 'animated' : ''} ${speed.active ? 'active' : 'dormant'}`}
      data-telemetry-tier={speed.tier}
    >
      <span className="speed-aurora-b" aria-hidden="true" />
      <div className="telemetry-panel-head">
        <span className="eyebrow">THROUGHPUT · 实时总吞吐</span>
        <span className={`telemetry-pill ${speed.tier}`}>{phaseLabel}</span>
      </div>
      <div className="telemetry-hero">
        <span className="speed-orb telemetry-orb" aria-hidden="true">
          <i className="orb-core" />
          <i className="orb-swirl" />
          <i className="orb-flare" />
        </span>
        <strong className={`telemetry-hero-val ${speed.tier}`} data-telemetry-speed={speed.text}>{speed.text}</strong>
        <span className="telemetry-hero-unit">tok/s</span>
      </div>
      <div className="telemetry-channels">
        <div className="channel-cell">
          <span className="eyebrow">CODEX</span>
          <b className="mono-inline">{codex.tokPerSec} <small>tok/s</small></b>
          <small className="channel-sub">今日 {codex.samples} 轮</small>
        </div>
        <i className="channel-sep" aria-hidden="true" />
        <div className="channel-cell">
          <span className="eyebrow">AGY</span>
          <b className="mono-inline">{agy.tokPerSec} <small>tok/s</small></b>
          <small className="channel-sub">今日 {agy.samples} 轮</small>
        </div>
        <i className="channel-sep" aria-hidden="true" />
        <div className="channel-cell">
          <span className="eyebrow">CLAUDE</span>
          <b className="mono-inline">{claude.tokPerSec} <small>tok/s</small></b>
          <small className="channel-sub">今日 {claude.samples} 轮</small>
        </div>
      </div>
    </section>

    <section className="telemetry-panel">
      <div className="telemetry-panel-head">
        <span className="eyebrow">ODOMETER · 今日里程表</span>
        <small className="telemetry-updated">更新于 {age(now, telemetry.updatedAt)} 前</small>
      </div>
      <div className="odometer-grid">
        <div className="odo-cell">
          <small>今日输出</small>
          <strong className="mono-inline">{formatTokens(telemetry.today.outputTokens)}</strong>
        </div>
        <div className="odo-cell">
          <small>今日输入</small>
          <strong className="mono-inline">{formatTokens(telemetry.today.inputTokens)}</strong>
        </div>
        <div className="odo-cell">
          <small>缓存读取</small>
          <strong className="mono-inline">{formatTokens(telemetry.today.cacheReadTokens)}</strong>
        </div>
        <div className="odo-cell">
          <small>缓存命中率</small>
          <strong className="mono-inline odo-hit">{formatCacheHitRate(hitRate)}</strong>
        </div>
      </div>
      <div className="meter meter-lg ok" aria-hidden="true">
        {hitRate !== null && <i className="ok" style={{ width: `${Math.max(0, Math.min(100, hitRate))}%` }} />}
      </div>
      <div className="odo-breakdown">
        <div className="odo-row">
          <span className="odo-ch">CODEX</span>
          <span className="mono-inline">出 {formatTokens(codex.todayOutput)}</span>
          <span className="mono-inline">入 {formatTokens(codex.todayInput)}</span>
          <span className="mono-inline">缓 {formatTokens(codex.todayCacheRead)}</span>
        </div>
        <div className="odo-row">
          <span className="odo-ch">AGY</span>
          <span className="mono-inline">出 {formatTokens(agy.todayOutput)}</span>
          <span className="mono-inline">入 {formatTokens(agy.todayInput)}</span>
          <span className="mono-inline">缓 {formatTokens(agy.todayCacheRead)}</span>
        </div>
        <div className="odo-row">
          <span className="odo-ch">CLAUDE</span>
          <span className="mono-inline">出 {formatTokens(claude.todayOutput)}</span>
          <span className="mono-inline">入 {formatTokens(claude.todayInput)}</span>
          <span className="mono-inline">缓 {formatTokens(claude.todayCacheRead)}</span>
        </div>
      </div>
      {empty && (
        <p className="telemetry-empty-hint" data-telemetry-empty-hint="true">
          {telemetry.phase === 'unavailable'
            ? '暂无法读取本地遥测日志，请检查日志目录权限'
            : '正在监听 Codex / AGY / Claude 本地日志源，有运行会话后自动出数'}
        </p>
      )}
    </section>

    <section className="telemetry-panel">
      <div className="telemetry-panel-head">
        <span className="eyebrow">LAST 15M · 近 15 分钟吞吐</span>
        <span className="telemetry-peak mono-inline">峰值 {peakRate} tok/s</span>
      </div>
      <div className="mini-bars" role="img" aria-label={`近 15 分钟吞吐柱状图，峰值 ${peakRate} tok/s`}>
        {(history.length ? history : Array.from({ length: 15 }, (_, idx) => ({ at: idx, tokPerSec: 0 }))).map((pt, idx) => {
          const pct = pt.tokPerSec > 0 ? Math.max(8, Math.round((pt.tokPerSec / maxRate) * 100)) : 4
          const tier = pt.tokPerSec <= 0 ? 'idle' : pt.tokPerSec < 80 ? 'cool' : pt.tokPerSec < 220 ? 'steady' : pt.tokPerSec < 380 ? 'warm' : 'hot'
          return <span className="mini-bar-slot" key={pt.at || idx} title={`${pt.tokPerSec} tok/s`}>
            <i className={`mini-bar ${tier}`} style={{ height: `${pct}%` }} />
          </span>
        })}
      </div>
      <div className="mini-bars-axis mono-inline">
        <span>-15m</span>
        <span>-10m</span>
        <span>-5m</span>
        <span>现在</span>
      </div>
    </section>

    <MotionPrefBar systemReduced={systemReduced} motionPref={motionPref} onToggle={onToggleMotion} />
  </div>
})

const QuotaView = React.memo(function QuotaView({ quotas, now }: { quotas: Quota[]; now: number }) {
  if (!quotas.length) return <p className="muted empty-hint">暂无可用额度通道</p>
  return <div className="quota-stack">
    {quotas.map(q => {
      const tightest = tightestQuotaWindow(q)
      const groups = q.buckets?.length ? groupBuckets(q.buckets) : []
      const heroLevel = tightest?.level ?? 'none'
      return <section className={`quota-panel ${heroLevel}`} key={q.name}>
        <div className="quota-panel-head">
          <div>
            <h2>{q.name.toUpperCase()}</h2>
            <small className="quota-updated">更新于 {age(now, q.updatedAt)} 前</small>
          </div>
          {tightest && (
            <span className={`quota-pill ${tightest.level}`}>
              {tightest.level === 'ok' ? `顶栏按${tightest.label}` : `顶栏按${tightest.label}预警`}
            </span>
          )}
        </div>

        <div className={`quota-hero ${heroLevel}`}>
          <div className="quota-hero-top">
            <div className="quota-hero-label">
              <span className="eyebrow">BOTTLENECK · 最紧窗口</span>
              <span>{tightest ? tightest.label : '暂无窗口数据'}</span>
            </div>
            <strong className="quota-hero-val">{tightest ? `${tightest.window.remaining}%` : '—'}</strong>
          </div>
          <Meter window={tightest?.window ?? null} large />
        </div>

        <div className="quota-windows">
          <QuotaLine label="短窗" window={q.session} now={now} bottleneck={tightest?.key === 'session'} />
          <QuotaLine label="周窗" window={q.weekly} now={now} bottleneck={tightest?.key === 'weekly'} />
          {q.monthly && <QuotaLine label="月窗" window={q.monthly} now={now} bottleneck={tightest?.key === 'monthly'} />}
        </div>

        {groups.length > 0 && (
          <div className="quota-buckets">
            <span className="eyebrow">MODEL GROUPS · 模型分组</span>
            <div className="bucket-table">
              {groups.map(({ group, items }) => (
                <div className="quota-bucket-row" key={group}>
                  <span className="bucket-group">{group}</span>
                  <div className="quota-bucket-vals">
                    {items.map(bucket => (
                      <span className="bucket-cell" key={bucket.id}>
                        <small>{bucket.label}</small>
                        <b className={quotaLevel(bucket)}>{bucket.remaining}%</b>
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    })}
  </div>
})

const AutomationList = React.memo(function AutomationList({ automations, synced, now }: { automations: Snapshot['automations']; synced: boolean; now: number }) {
  if (!synced) return <p className="muted empty-hint">正在同步自动化清单</p>
  if (!automations.length) return <p className="muted empty-hint">暂无已启用自动化</p>
  return <div className="list-surface">
    {automations.map(auto => {
      const prog = automationProgress(now, auto.next)
      return <div className="auto-row" key={auto.id}>
        <i className={`led ${prog?.imminent ? 'running' : auto.next !== null ? 'waiting' : 'idle'}`} />
        <div className="auto-row-main">
          <strong className="sensitive">{auto.name}</strong>
          <small className="auto-row-meta">
            <span>{auto.mode}</span>
            <span>·</span>
            <span className="mono-inline">
              {auto.next === null
                ? '暂无下次时间'
                : `${new Date(auto.next).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })} · ${prog?.due ? '计划时间到' : countdown(now, auto.next)}`}
            </span>
          </small>
        </div>
      </div>
    })}
  </div>
})

function BotAvatarView({ bot, light }: { bot: Bot; light: Light }) {
  const [failedUrl, setFailedUrl] = useState('')
  const url = remote ? undefined : bot.avatar?.url
  const showImage = Boolean(url && failedUrl !== url)
  const kind = showImage ? (bot.avatar?.kind ?? 'upload') : 'fallback'
  const fallback = bot.avatar?.fallback || bot.name.trim().slice(0, 1) || 'B'
  return <span className={`bot-avatar ${light} ${kind}`} aria-hidden="true">
    {showImage
      ? <img className="sensitive" src={url} alt="" decoding="async" draggable={false} onError={() => setFailedUrl(url!)} />
      : <span className="avatar-glyph sensitive">{fallback}</span>}
  </span>
}

function groupBuckets(buckets: QuotaBucket[]) {
  const grouped = new Map<string, QuotaBucket[]>()
  for (const bucket of buckets) {
    const list = grouped.get(bucket.group) ?? []
    list.push(bucket)
    grouped.set(bucket.group, list)
  }
  return [...grouped.entries()].map(([group, items]) => ({
    group,
    items: items.sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity))
  }))
}

function Meter({ window, large }: { window: Window | null; large?: boolean }) {
  const level = quotaLevel(window)
  const pct = window ? Math.max(0, Math.min(100, window.remaining)) : 0
  return <div className={`meter ${large ? 'meter-lg' : ''} ${level}`}>
    {window && <i className={level} style={{ width: `${pct}%` }} />}
  </div>
}

function QuotaLine({ label, window, now, bottleneck }: { label: string; window: Window | null; now: number; bottleneck?: boolean }) {
  const level = quotaLevel(window)
  return <div className={`quota-line ${level}`}>
    <div className="quota-line-head">
      <span className="quota-line-label">
        {label}
        {window?.minutes ? ` · ${window.minutes >= 60 ? Math.round(window.minutes / 60) + 'h' : window.minutes + 'm'}` : ''}
        {bottleneck && <em className="quota-tag">顶栏</em>}
      </span>
      <b>{window ? `剩 ${window.remaining}%` : '—'}</b>
    </div>
    <Meter window={window} large />
    {window?.resetsAt && <small>{countdown(now, window.resetsAt)} 后重置</small>}
  </div>
}

function ItemPane({ number, listed, snapshot, csrf, offline, privacy, focusTarget, onFocusMac, accept, flash, pauseReturn, scrollRef }: {
  number: number; listed?: Item; snapshot?: Snapshot; csrf: string; offline: boolean; privacy: boolean;
  focusTarget?: string; onFocusMac: () => void;
  accept: (state: Snapshot) => void; flash: (message: string) => void; pauseReturn: (paused: boolean) => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
}) {
  const [detail, setDetail] = useState<Detail>()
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
  const currentKey = listed && eventKey(listed)
  const shown = detail && (eventKey(detail) === currentKey || (Boolean(conflictNotice) && listed && detail.uid === listed.uid && detail.status === 'needs-you')) ? detail : undefined
  const activeKey = shown ? eventKey(shown) : currentKey
  const delivery = snapshot?.deliveries.find(d => activeKey === eventKey(d)) ??
    (!listed ? snapshot?.deliveries.findLast(d => d.number === number) : undefined)

  useEffect(() => {
    setReview(false); setDrafts([]); setDetail(undefined); setIssue('')
    if (!listed) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    api<Detail>(`items/${number}`, undefined, undefined, controller.signal).then(current => {
      if (eventKey(current) !== currentKey || current.status !== 'needs-you') setIssue('原题已变化，请等待清单刷新')
      else setDetail(current)
    }).catch(error => {
      if (!controller.signal.aborted) setIssue(error instanceof ApiError ? error.message : '详情暂不可用')
    }).finally(() => clearTimeout(timer))
    return () => { controller.abort(); clearTimeout(timer) }
  }, [number, currentKey, retry])

  useEffect(() => {
    if (review) reviewRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [review])

  const setDraft = (index: number, draft: Draft) => {
    setReview(false)
    setDrafts(old => Object.assign([...old], { [index]: draft }))
  }

  const resultAnswers = shown ? answers(shown, drafts) : []
  const preview = shown ? makeBody(shown, resultAnswers) : null
  const locked = pending || (!!currentKey && !!fence[currentKey] && !delivery) || (!!delivery && delivery.state !== 'failed')
  const editing = !!shown && !locked && (composing || drafts.some(draft => draft.picks.length || draft.text.length))
  const holdReturn = pending || delivery?.state === 'sending' || (review && !!preview && !locked) || editing
  useLayoutEffect(() => {
    pauseReturn(holdReturn)
    return () => pauseReturn(false)
  }, [holdReturn, pauseReturn])

  async function send() {
    if (!shown || !preview || !review || !currentKey || locked || compose.current || offline) return
    setPending(true)
    setIssue('')
    setConflictNotice('')
    const mark = { ...stored<Record<string, boolean>>('deck:pending', {}), [currentKey]: true }
    store('deck:pending', mark); setFence(mark)
    const fp = shown.questionFingerprint ?? computeQuestionFingerprint(shown)
    try {
      const outcome = await api(`items/${number}/decide`, csrf, {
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
        delete mark[currentKey]; store('deck:pending', mark); setFence(mark)
        setIssue('投递被拒绝，可核对后重新确认')
      }
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) {
        delete mark[currentKey]; store('deck:pending', mark); setFence(mark)
        if (error.data.snapshot) accept(error.data.snapshot)
        if (error.status === 409) {
          const msg = error.data.message ?? error.message
          const draftTexts = drafts.map(d => d.text.trim()).filter(Boolean)
          if (draftTexts.length) setPreservedDraftNote(draftTexts.join(' / '))
          setConflictNotice(msg)
          flash(msg)
          if (error.data.latest) setDetail(error.data.latest)
          else setRetry(value => value + 1)
        } else setIssue(error.message)
      } else setIssue('回执未知 · 请到 Mac 核对')
    } finally { setReview(false); setPending(false) }
  }

  const showSticky = Boolean(listed && shown && !locked)

  return <div className="item-pane">
    <div className="inspector-scroll" ref={scrollRef}>
      <div className="inspector-view">
        {listed && <p className="item-meta sensitive">事项 #{number} · v{listed.version} · {listed.owner}</p>}
        {(pending || delivery || locked) && (
          <div className="status-banner" role="status">
            <i className={`led ${pending || delivery?.state === 'sending' ? 'needs' : delivery?.state === 'processed' ? 'ok' : delivery?.state === 'failed' ? 'error' : 'waiting'}`} />
            <span>{pending ? '发送中' : delivery ? deliveryText[delivery.state] : '回执未知 · 请到 Mac 核对'}</span>
          </div>
        )}
        {conflictNotice && (
          <div className="wi-conflict-banner" role="alert" data-conflict-banner="true">
            <div className="wi-conflict-head">
              <i className="led needs" aria-hidden="true" />
              <strong>已拦截旧答复（问题已变更）</strong>
            </div>
            <p>{conflictNotice}</p>
            {preservedDraftNote && <small className="sensitive">保留的草稿文字：{preservedDraftNote}</small>}
          </div>
        )}
        {issue && <p className="issue-alert" role="alert">{issue}</p>}
        {!listed ? <p className="muted empty-hint">该事项已离开当前待拍板清单</p> :
          !shown ? issue
            ? <button className="btn-secondary" onClick={() => setRetry(value => value + 1)}>重新读取详情</button>
            : <p className="muted empty-hint">正在读取原题</p>
          : <>
            {shown.context && <div className="surface-block original sensitive">{shown.context}</div>}
            {!shown.answerable && <p className="muted empty-hint">{snapshot?.mode === 'browser' ? '当前视图无法确认题目结构，请切到 Orca 主窗口回答。' : '平板无法确认题目结构，请在 Mac 回答。'}</p>}
            {(shown.asks.length ? shown.asks : [{ text: shown.question, options: [], multi: false }]).map((ask, index) => {
              const draft = drafts[index] ?? emptyDraft
              const hasCustom = draft.custom && draft.text.trim().length > 0
              return <section className="question" key={index}>
                <div className="question-head">
                  <h2 className="sensitive">{shown.asks.length > 1 && `${index + 1}. `}{ask.text}</h2>
                  <span className="question-mode">{ask.multi ? '多选' : '单选'}</span>
                </div>
                {ask.options.length > 0 && (
                  <div className={`option-list ${hasCustom ? 'superseded' : ''}`}>
                    {ask.options.map((option, optionIndex) => {
                      const active = draft.picks.includes(optionIndex)
                      return <button
                        key={optionIndex}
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
                    onCompositionEnd={event => { compose.current = false; setComposing(false); setDraft(index, editDraft(event.currentTarget.value)) }}
                    onChange={event => setDraft(index, editDraft(event.target.value))}
                  />
                </label>
              </section>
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
          </>}
      </div>
    </div>

    {showSticky && shown && (
      <div className="inspector-sticky">
        {!shown.answerable ? remote ? null : (
          <button
            className="primary amber sticky-main"
            disabled={!focusTarget || offline || privacy}
            onClick={onFocusMac}
          >
            到 Mac 确认 ↗
          </button>
        ) : review && preview ? (
          <div className="sticky-pair">
            <button className="btn-secondary" onClick={() => setReview(false)}>返回编辑</button>
            <button className="primary amber sticky-main" disabled={offline || composing} onClick={() => void send()}>确认转交 Bot</button>
          </div>
        ) : (
          <button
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
}

createRoot(document.getElementById('root')!).render(<App />)
if (window.isSecureContext && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js').catch(() => { /* The live dashboard remains usable. */ })
}
