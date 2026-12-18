import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  emptyContextLensSnapshot,
  type ContextLensSnapshot,
  type ContextMatchCard,
  type ContextSourceKind
} from '../shared/types.ts'
import {
  isGenericOrcaChromeTitle,
  matchContext,
  readOrcaChromeStore,
  type ContextMatchCorpus,
  type KnowledgeEntry,
  type OrcaChromeReadResult,
  type RawContextSignal
} from './context-matcher.ts'

const execFileAsync = promisify(execFile)

export const ENTER_DEBOUNCE_MS = 3_000
export const MIN_DWELL_MS = 20_000
export const EXIT_GRACE_MS = 10_000
export const WATCHER_CODESIGN_IDENTIFIER = 'com.orca-deck.context-watcher'
const WATCHER_EXIT_TIMEOUT_MS = 800
const ORCA_CHROME_CACHE_MS = 5_000
const RESTART_BACKOFF_MS = 5_000

export type WatcherEvent =
  | { type: 'permission'; accessibility: boolean }
  | { type: 'locked' }
  | { type: 'unlocked' }
  | { type: 'inactive'; reason?: string }
  | { type: 'context'; sourceKind: ContextSourceKind; bundleId?: string; windowTitle?: string; url?: string | null; incognito?: boolean }

export function parseWatcherEventLine(line: string): WatcherEvent | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  if (obj.type === 'permission' && typeof obj.accessibility === 'boolean') {
    return { type: 'permission', accessibility: obj.accessibility }
  }
  if (obj.type === 'locked') return { type: 'locked' }
  if (obj.type === 'unlocked') return { type: 'unlocked' }
  if (obj.type === 'inactive') {
    return { type: 'inactive', reason: typeof obj.reason === 'string' ? obj.reason : undefined }
  }
  if (obj.type === 'context' && (obj.sourceKind === 'chrome' || obj.sourceKind === 'orca-chrome' || obj.sourceKind === 'lark-doc')) {
    return {
      type: 'context',
      sourceKind: obj.sourceKind,
      bundleId: typeof obj.bundleId === 'string' ? obj.bundleId : undefined,
      windowTitle: typeof obj.windowTitle === 'string' ? obj.windowTitle : '',
      url: typeof obj.url === 'string' ? obj.url : null,
      incognito: obj.incognito === true
    }
  }
  return null
}

function entitySignature(matches: readonly ContextMatchCard[]): string {
  return matches.map(m => m.id).sort().join('|')
}

export type ContextLensMachineOptions = {
  enabled?: boolean
  enterDebounceMs?: number
  minDwellMs?: number
  exitGraceMs?: number
  now?: () => number
  getCorpus: () => ContextMatchCorpus
  readOrcaChrome?: () => OrcaChromeReadResult
  onChange?: (snapshot: ContextLensSnapshot) => void
}

/**
 * Pure anti-flicker temporal state machine for Context Lens:
 * - 3s enter debounce before matching/publishing a new context
 * - Same-entity hysteresis: matching the same top entity set never re-flashes
 * - 20s minimum dwell before another different context may replace an active Lens
 * - 10s exit grace when leaving whitelisted windows
 * - Immediate clear on screen lock
 * - Zero raw windowTitle/URL ever leaves this process
 */
export class ContextLensStateMachine {
  private enabled: boolean
  private readonly enterDebounceMs: number
  private readonly minDwellMs: number
  private readonly exitGraceMs: number
  private readonly nowFn: () => number
  private readonly getCorpus: () => ContextMatchCorpus
  private readonly readOrcaChrome: () => OrcaChromeReadResult
  private readonly onChange?: (snapshot: ContextLensSnapshot) => void

  private snapshot: ContextLensSnapshot
  private permissionMissing = false
  private screenLocked = false

  // Pending enter-debounce candidate (held strictly in memory; never exposed)
  private pendingSignal: RawContextSignal | null = null
  private pendingReadyAt: number | null = null

  // Currently stable context that passed enter debounce (may be waiting on minDwell)
  private stableSignal: RawContextSignal | null = null
  private deferredSwitchAt: number | null = null

  // Active Lens display tracking
  private activeEntitySig = ''
  private displayedAt: number | null = null
  private exitGraceAt: number | null = null

  private orcaChromeCache: { at: number; data: OrcaChromeReadResult } | null = null

  constructor(options: ContextLensMachineOptions) {
    this.enabled = options.enabled ?? true
    this.enterDebounceMs = options.enterDebounceMs ?? ENTER_DEBOUNCE_MS
    this.minDwellMs = options.minDwellMs ?? MIN_DWELL_MS
    this.exitGraceMs = options.exitGraceMs ?? EXIT_GRACE_MS
    this.nowFn = options.now ?? (() => Date.now())
    this.getCorpus = options.getCorpus
    this.readOrcaChrome = options.readOrcaChrome ?? (() => readOrcaChromeStore())
    this.onChange = options.onChange
    this.snapshot = emptyContextLensSnapshot(this.enabled, false)
  }

  current(): ContextLensSnapshot {
    return this.snapshot
  }

  nextWakeAt(): number | null {
    const times = [this.pendingReadyAt, this.deferredSwitchAt, this.exitGraceAt]
      .filter((t): t is number => t !== null)
    if (times.length === 0) return null
    return Math.min(...times)
  }

  setEnabled(enabled: boolean, now = this.nowFn()): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    if (!enabled) {
      this.clearAllTimers()
      this.activeEntitySig = ''
      this.displayedAt = null
      this.setSnapshot(emptyContextLensSnapshot(false, this.permissionMissing))
    } else {
      this.setSnapshot({ ...this.snapshot, enabled: true })
      this.evaluate(now)
    }
  }

  handleEvent(event: WatcherEvent, now = this.nowFn()): void {
    if (event.type === 'permission') {
      const missing = !event.accessibility
      if (this.permissionMissing !== missing) {
        this.permissionMissing = missing
        this.setSnapshot({ ...this.snapshot, permissionMissing: missing })
      }
      return
    }

    if (event.type === 'locked') {
      this.screenLocked = true
      this.clearAllTimers()
      this.activeEntitySig = ''
      this.displayedAt = null
      this.setSnapshot(emptyContextLensSnapshot(this.enabled, this.permissionMissing))
      return
    }

    if (event.type === 'unlocked') {
      this.screenLocked = false
      return
    }

    if (!this.enabled || this.screenLocked) return

    if (event.type === 'inactive') {
      this.pendingSignal = null
      this.pendingReadyAt = null
      this.stableSignal = null
      this.deferredSwitchAt = null
      if (this.snapshot.active && this.exitGraceAt === null) {
        this.exitGraceAt = now + this.exitGraceMs
      }
      return
    }

    if (event.type === 'context') {
      if (event.incognito) {
        this.pendingSignal = null
        this.pendingReadyAt = null
        this.stableSignal = null
        this.deferredSwitchAt = null
        if (this.snapshot.active && this.exitGraceAt === null) {
          this.exitGraceAt = now + this.exitGraceMs
        }
        return
      }

      const incoming: RawContextSignal = {
        sourceKind: event.sourceKind,
        bundleId: event.bundleId,
        windowTitle: event.windowTitle ?? '',
        url: event.url ?? null,
        incognito: false
      }

      // If CGWindowList / watcher actually captured a usable window title, never misreport
      // permissionMissing on the secondary display just because AXIsProcessTrusted() was false.
      if (this.permissionMissing && incoming.windowTitle && incoming.windowTitle.trim().length > 0 && event.sourceKind !== 'orca-chrome') {
        this.permissionMissing = false
        this.setSnapshot({ ...this.snapshot, permissionMissing: false })
      }

      // If identical to already-pending signal, keep existing debounce timer running
      if (this.pendingSignal && this.sameRawSignal(this.pendingSignal, incoming)) {
        return
      }
      // If identical to already-stable signal, keep steady and cancel exit grace
      if (this.stableSignal && this.sameRawSignal(this.stableSignal, incoming)) {
        this.pendingSignal = null
        this.pendingReadyAt = null
        this.exitGraceAt = null
        return
      }

      this.pendingSignal = incoming
      this.pendingReadyAt = now + this.enterDebounceMs
    }
  }

  evaluate(now = this.nowFn()): void {
    if (!this.enabled || this.screenLocked) return

    // 1. Check if pending enter-debounce has matured (>= 3000ms continuous stability)
    if (this.pendingSignal && this.pendingReadyAt !== null && now >= this.pendingReadyAt) {
      this.stableSignal = this.pendingSignal
      this.pendingSignal = null
      this.pendingReadyAt = null
      this.applyStableSignal(now)
    }

    // 2. Check if a deferred switch (held by 20s min dwell) has matured
    if (this.deferredSwitchAt !== null && now >= this.deferredSwitchAt) {
      this.deferredSwitchAt = null
      if (this.stableSignal) {
        this.applyStableSignal(now)
      }
    }

    // 3. Check if exit grace (10s) has expired
    if (this.exitGraceAt !== null && now >= this.exitGraceAt) {
      this.exitGraceAt = null
      this.activeEntitySig = ''
      this.displayedAt = null
      if (this.snapshot.active) {
        this.setSnapshot(emptyContextLensSnapshot(this.enabled, this.permissionMissing))
      }
    }
  }

  resetOnDisconnect(): void {
    this.clearAllTimers()
    this.activeEntitySig = ''
    this.displayedAt = null
    if (this.snapshot.active) {
      this.setSnapshot(emptyContextLensSnapshot(this.enabled, this.permissionMissing))
    }
  }

  private clearAllTimers(): void {
    this.pendingSignal = null
    this.pendingReadyAt = null
    this.stableSignal = null
    this.deferredSwitchAt = null
    this.exitGraceAt = null
  }

  private sameRawSignal(a: RawContextSignal, b: RawContextSignal): boolean {
    return a.sourceKind === b.sourceKind
      && (a.windowTitle ?? '') === (b.windowTitle ?? '')
      && (a.url ?? '') === (b.url ?? '')
  }

  private getOrcaChromeData(now: number): OrcaChromeReadResult {
    if (this.orcaChromeCache && now - this.orcaChromeCache.at < ORCA_CHROME_CACHE_MS) {
      return this.orcaChromeCache.data
    }
    const data = this.readOrcaChrome()
    this.orcaChromeCache = { at: now, data }
    return data
  }

  private applyStableSignal(now: number): void {
    if (!this.stableSignal) return

    const orcaChromeData = this.getOrcaChromeData(now)
    let effectiveSignal = this.stableSignal
    if (
      effectiveSignal.sourceKind === 'orca-chrome'
      && isGenericOrcaChromeTitle(effectiveSignal.windowTitle)
      && !effectiveSignal.url
    ) {
      if (orcaChromeData.activeContext) {
        effectiveSignal = {
          ...effectiveSignal,
          windowTitle: orcaChromeData.activeContext.title ?? '',
          url: orcaChromeData.activeContext.url ?? null
        }
      }
    }

    const baseCorpus = this.getCorpus()
    const mergedKnowledge: KnowledgeEntry[] = baseCorpus.knowledge.length > 0
      ? [...baseCorpus.knowledge]
      : orcaChromeData.knowledge
    const result = matchContext(effectiveSignal, {
      ...baseCorpus,
      knowledge: mergedKnowledge
    })

    // No high-confidence matches -> enter exit grace if currently active, otherwise stay silent
    if (result.matches.length === 0) {
      this.deferredSwitchAt = null
      if (this.snapshot.active && this.exitGraceAt === null) {
        this.exitGraceAt = now + this.exitGraceMs
      }
      return
    }

    const nextSig = entitySignature(result.matches)

    // Same core entity set -> keep current Lens silently steady (no re-flash, cancel exit grace)
    if (this.snapshot.active && nextSig === this.activeEntitySig) {
      this.exitGraceAt = null
      this.deferredSwitchAt = null
      return
    }

    // Different entity set while current Lens hasn't reached 20s min dwell -> defer replacement
    if (this.snapshot.active && this.displayedAt !== null && now - this.displayedAt < this.minDwellMs) {
      this.exitGraceAt = null
      this.deferredSwitchAt = this.displayedAt + this.minDwellMs
      return
    }

    // Publish new sanitized Context Lens snapshot
    this.exitGraceAt = null
    this.deferredSwitchAt = null
    this.activeEntitySig = nextSig
    this.displayedAt = now
    this.setSnapshot({
      enabled: this.enabled,
      active: true,
      sourceApp: result.sourceApp,
      sourceKind: result.sourceKind,
      matchedAt: now,
      reason: result.reason,
      matches: result.matches,
      permissionMissing: this.permissionMissing
    })
  }

  private setSnapshot(next: ContextLensSnapshot): void {
    const prev = this.snapshot
    const changed = prev.enabled !== next.enabled
      || prev.active !== next.active
      || prev.sourceApp !== next.sourceApp
      || prev.sourceKind !== next.sourceKind
      || prev.matchedAt !== next.matchedAt
      || prev.reason !== next.reason
      || prev.permissionMissing !== next.permissionMissing
      || JSON.stringify(prev.matches) !== JSON.stringify(next.matches)
    if (!changed) return
    this.snapshot = next
    this.onChange?.(next)
  }
}

// MARK: - Process Lifecycle & Swift Binary Compiler

export type ContextLensEngineOptions = {
  configDir: string
  rootDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  enabled?: boolean
  enterDebounceMs?: number
  minDwellMs?: number
  exitGraceMs?: number
  getCorpus: () => ContextMatchCorpus
  readOrcaChrome?: () => OrcaChromeReadResult
  onChange?: (snapshot: ContextLensSnapshot) => void
  log?: (line: string) => void
}

export class ContextLensEngine {
  private readonly configDir: string
  private readonly rootDir: string
  private readonly env: NodeJS.ProcessEnv
  private readonly platform: NodeJS.Platform
  private readonly log: (line: string) => void
  readonly machine: ContextLensStateMachine

  private binaryPath: string | null = null
  private compileInFlight: Promise<string | null> | null = null
  private child: ChildProcess | null = null
  private stdoutBuffer = ''
  private wakeTimer: NodeJS.Timeout | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private readonly abortController = new AbortController()

  private enabled: boolean
  private clientsActive = false
  private started = false
  private stopped = false

  constructor(options: ContextLensEngineOptions) {
    this.configDir = resolve(options.configDir)
    this.rootDir = resolve(options.rootDir ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'))
    this.env = options.env ?? process.env
    this.platform = options.platform ?? process.platform
    this.log = options.log ?? (() => {})
    const envFlag = this.env.ORCA_DECK_CONTEXT_LENS?.trim().toLowerCase()
    const envDisabled = envFlag === '0' || envFlag === 'false' || envFlag === 'off'
    this.enabled = options.enabled ?? !envDisabled

    this.machine = new ContextLensStateMachine({
      enabled: this.enabled,
      enterDebounceMs: options.enterDebounceMs,
      minDwellMs: options.minDwellMs,
      exitGraceMs: options.exitGraceMs,
      getCorpus: options.getCorpus,
      readOrcaChrome: options.readOrcaChrome,
      onChange: options.onChange
    })
  }

  get supported(): boolean {
    return this.platform === 'darwin' || Boolean(this.env.ORCA_DECK_CONTEXT_WATCHER_BIN?.trim())
  }

  get isRunning(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null)
  }

  current(): ContextLensSnapshot {
    return this.machine.current()
  }

  start(): void {
    this.started = true
    this.reconcileProcess()
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    this.machine.setEnabled(enabled)
    this.reconcileProcess()
  }

  setClientsActive(active: boolean): void {
    if (this.clientsActive === active) return
    this.clientsActive = active
    if (!active) {
      this.machine.resetOnDisconnect()
    }
    this.reconcileProcess()
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.started = false
    this.clientsActive = false
    this.clearTimers()
    this.abortController.abort()
    await this.stopChild()
  }

  async ensureBinary(): Promise<string | null> {
    if (!this.supported) return null
    const override = this.env.ORCA_DECK_CONTEXT_WATCHER_BIN?.trim()
    if (override) {
      const resolved = resolve(override)
      this.binaryPath = resolved
      return resolved
    }
    if (this.platform !== 'darwin') return null
    if (this.compileInFlight) return this.compileInFlight

    this.compileInFlight = (async () => {
      const sourcePath = join(this.rootDir, 'native', 'orca-deck-context-watcher.swift')
      if (!existsSync(sourcePath)) return null
      const sourceContent = readFileSync(sourcePath)
      const sourceHash = createHash('sha256')
        .update(`${WATCHER_CODESIGN_IDENTIFIER}\n`)
        .update(sourceContent)
        .digest('hex')

      const binDir = join(this.configDir, 'bin')
      const binPath = join(binDir, 'orca-deck-context-watcher')
      const hashPath = join(binDir, 'orca-deck-context-watcher.sha256')

      try {
        if (existsSync(binPath) && existsSync(hashPath)) {
          const cachedHash = readFileSync(hashPath, 'utf8').trim()
          if (cachedHash === sourceHash) {
            this.binaryPath = binPath
            return binPath
          }
        }
      } catch {
        // Fall through to recompile.
      }

      mkdirSync(binDir, { recursive: true, mode: 0o700 })
      const tmpPath = `${binPath}.tmp.${process.pid}.${Date.now()}`
      const swiftc = this.env.ORCA_DECK_SWIFTC?.trim() || 'swiftc'
      const codesign = this.env.ORCA_DECK_CODESIGN?.trim() || 'codesign'
      try {
        await execFileAsync(swiftc, ['-O', sourcePath, '-o', tmpPath], {
          timeout: 180_000,
          signal: this.abortController.signal
        })
        if (this.stopped) {
          try { rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
          return null
        }
        await execFileAsync(codesign, ['--force', '--sign', '-', '--identifier', WATCHER_CODESIGN_IDENTIFIER, tmpPath], {
          timeout: 30_000,
          signal: this.abortController.signal
        })
        if (this.stopped) {
          try { rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
          return null
        }
        chmodSync(tmpPath, 0o700)
        renameSync(tmpPath, binPath)
      } catch (err) {
        try { rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
        throw err
      }
      writeFileSync(hashPath, sourceHash + '\n', { mode: 0o600 })
      this.binaryPath = binPath
      return binPath
    })()

    try {
      return await this.compileInFlight
    } catch (error) {
      if (!this.stopped) {
        this.log(`ORCA DECK · Context Lens 原生助手编译失败: ${(error as Error).message}`)
      }
      return null
    } finally {
      this.compileInFlight = null
    }
  }

  private shouldRunWatcher(): boolean {
    return !this.stopped && this.started && this.enabled && this.clientsActive && this.supported
  }

  private reconcileProcess(): void {
    if (this.shouldRunWatcher()) {
      void this.ensureChildStarted()
    } else {
      this.clearTimers()
      void this.stopChild()
    }
  }

  private async ensureChildStarted(): Promise<void> {
    if (this.child || !this.shouldRunWatcher()) return
    const bin = this.binaryPath && existsSync(this.binaryPath) ? this.binaryPath : await this.ensureBinary()
    if (!bin || !this.shouldRunWatcher() || this.child) return

    this.stdoutBuffer = ''
    const child = spawn(bin, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...this.env }
    })
    this.child = child

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (this.child !== child) return
      this.stdoutBuffer += chunk
      let newlineIdx = this.stdoutBuffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = this.stdoutBuffer.slice(0, newlineIdx)
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1)
        const event = parseWatcherEventLine(line)
        if (event) {
          this.machine.handleEvent(event)
          this.machine.evaluate()
          this.scheduleWake()
        }
        newlineIdx = this.stdoutBuffer.indexOf('\n')
      }
    })

    child.stderr?.on('data', () => {
      // Never log stderr raw content to avoid accidental title/URL leakage.
    })

    child.on('error', () => {
      if (this.child === child) this.child = null
      this.scheduleRestartIfNeeded()
    })

    child.on('exit', () => {
      if (this.child === child) this.child = null
      this.scheduleRestartIfNeeded()
    })
  }

  private scheduleRestartIfNeeded(): void {
    if (!this.shouldRunWatcher() || this.restartTimer) return
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.shouldRunWatcher()) {
        void this.ensureChildStarted()
      }
    }, RESTART_BACKOFF_MS)
    this.restartTimer.unref()
  }

  private scheduleWake(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = null
    }
    const nextAt = this.machine.nextWakeAt()
    if (nextAt === null) return
    const delay = Math.max(10, nextAt - Date.now())
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null
      this.machine.evaluate()
      this.scheduleWake()
    }, delay)
    this.wakeTimer.unref()
  }

  private clearTimers(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = null
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private async stopChild(): Promise<void> {
    const child = this.child
    this.child = null
    this.stdoutBuffer = ''
    if (!child) return

    await new Promise<void>(resolveStop => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveStop()
        return
      }
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolveStop()
      }
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        done()
      }, WATCHER_EXIT_TIMEOUT_MS)
      killTimer.unref()

      child.once('exit', done)
      try { child.stdin?.end() } catch { /* ignore */ }
      try { child.kill('SIGTERM') } catch { /* ignore */ }
    })
  }
}
