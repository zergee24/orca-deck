import { accessSync, closeSync, constants, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  emptyTelemetry,
  type Provider,
  type ProviderTelemetry,
  type Telemetry,
  type TelemetryPhase,
  type TelemetryPoint
} from '../shared/types.ts'

export type { Provider }

export const TELEMETRY_ACTIVE_WINDOW_MS = 20_000
export const TELEMETRY_MIN_DURATION_MS = 500
export const TELEMETRY_MAX_DURATION_MS = 15 * 60_000
export const TELEMETRY_MAX_FILE_AGE_MS = 24 * 3_600_000
export const TELEMETRY_MAX_TRACKED_FILES = 64
export const TELEMETRY_INITIAL_TAIL_BYTES = 512 * 1024
export const TELEMETRY_MAX_READ_CHUNK_BYTES = 2 * 1024 * 1024
export const TELEMETRY_MAX_LINE_BYTES = 4 * 1024 * 1024
export const TELEMETRY_HISTORY_MINUTES = 15

const MAX_DEDUPE_ENTRIES = 8_192
const DISCOVERY_INTERVAL_MS = 10_000
const HISTORY_RETENTION_MS = (TELEMETRY_HISTORY_MINUTES + 2) * 60_000

type SpeedSample = {
  provider: Provider
  fileKey: string
  dedupeKey?: string
  at: number
  outputTokens: number
  durationMs: number
}

type ClaudeMessageState = {
  output: number
  input: number
  cacheRead: number
  dayStartMs: number
  boundaryMs: number | null
  firstTs: number
}

type PendingAgyPlanner = {
  stepKey: string
  startMs: number
  prevStepMs: number | null
  outputTokens: number
  emittedSpeed: boolean
}

type TrackedFile = {
  provider: Provider
  path: string
  fileKey: string
  dev: number
  ino: number
  byteOffset: number
  lastMtimeMs: number
  initialized: boolean
  dropFirstPartialLine: boolean
  // Codex state
  seenTokenUsageRecord: boolean
  callBoundaryMs: number | null
  lastTotalOutput: number | null
  lastTotalInput: number | null
  lastTotalCached: number | null
  // AGY state
  lastStepMs: number | null
  pendingPlanner: PendingAgyPlanner | null
}

type DayCounters = {
  output: number
  input: number
  cacheRead: number
  samples: number
}

export type TelemetryOptions = {
  codexDirs?: string[]
  agyDirs?: string[]
  claudeDirs?: string[]
  env?: NodeJS.ProcessEnv
  home?: string
  maxTrackedFiles?: number
  initialTailBytes?: number
  maxReadChunkBytes?: number
  discoveryIntervalMs?: number
  activeWindowMs?: number
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

export function localDayStart(now: number): number {
  const date = new Date(now)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime()
}

function expandHome(raw: string, home: string): string {
  if (raw === '~') return home
  if (raw.startsWith('~/')) return join(home, raw.slice(2))
  return raw
}

function splitEnvDirs(value: string | undefined, home = homedir()): string[] | undefined {
  if (value === undefined) return undefined
  return value
    .split(/[:,]/)
    .map(entry => entry.trim())
    .filter(Boolean)
    .map(entry => expandHome(entry, home))
}

export function defaultCodexDirs(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const overridden = splitEnvDirs(env.ORCA_DECK_CODEX_DIRS, home)
  if (overridden !== undefined) return overridden
  const roots: string[] = []
  const codexHome = env.CODEX_HOME?.trim()
  roots.push(codexHome ? join(expandHome(codexHome, home), 'sessions') : join(home, '.codex', 'sessions'))
  const accountsRoot = join(home, 'Library', 'Application Support', 'orca', 'codex-accounts')
  try {
    for (const entry of readdirSync(accountsRoot, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      roots.push(join(accountsRoot, entry.name, 'home', 'sessions'))
    }
  } catch { /* Missing Orca codex-accounts directory is ignored silently. */ }
  return roots
}

export function defaultAgyDirs(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const overridden = splitEnvDirs(env.ORCA_DECK_AGY_DIRS, home)
  if (overridden !== undefined) return overridden
  return [
    join(home, 'Library', 'Application Support', 'orca', 'agy-sessions'),
    join(home, '.gemini', 'antigravity')
  ]
}

export function defaultClaudeDirs(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const overridden = splitEnvDirs(env.ORCA_DECK_CLAUDE_DIRS, home)
  if (overridden !== undefined) return overridden
  const claudeConfig = env.CLAUDE_CONFIG_DIR?.trim()
  if (claudeConfig) return [join(expandHome(claudeConfig, home), 'projects')]
  return [join(home, '.claude', 'projects')]
}

function dedupeExistingDirs(dirs: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of dirs) {
    if (!dir) continue
    try {
      const real = realpathSync(dir)
      if (seen.has(real)) continue
      if (!statSync(real).isDirectory()) continue
      accessSync(real, constants.R_OK)
      seen.add(real)
      out.push(real)
    } catch { /* Missing or unreadable roots are silently skipped. */ }
  }
  return out
}

type DiscoveredFile = {
  path: string
  fileKey: string
  dev: number
  ino: number
  mtimeMs: number
}

function discoverAgyFiles(
  roots: readonly string[],
  now: number,
  maxAgeMs: number,
  maxFiles: number
): DiscoveredFile[] {
  const cutoff = now - maxAgeMs
  const byKey = new Map<string, DiscoveredFile>()
  const skipDirs = new Set([
    'annotations', 'bin', 'builtin', 'cache', 'conversations', 'crashes',
    'daemon', 'implicit', 'lib', 'log', 'node_modules', 'persistent_terminals',
    'plugin_data', 'presence', 'scratch', 'sidecar_data'
  ])

  const consider = (full: string) => {
    try {
      const st = lstatSync(full)
      if (st.isSymbolicLink() || !st.isFile()) return
      if (st.mtimeMs < cutoff) return
      const fileKey = `${st.dev}:${st.ino}`
      const prev = byKey.get(fileKey)
      if (!prev || st.mtimeMs > prev.mtimeMs) {
        byKey.set(fileKey, { path: full, fileKey, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs })
      }
    } catch { /* Missing or inaccessible transcript file. */ }
  }

  const scanBrainDir = (brainDir: string) => {
    let brainEntries
    try {
      const brainStat = lstatSync(brainDir)
      if (brainStat.isSymbolicLink() || !brainStat.isDirectory()) return false
      brainEntries = readdirSync(brainDir, { withFileTypes: true })
    } catch {
      return false
    }
    for (const conv of brainEntries) {
      if (conv.isSymbolicLink() || !conv.isDirectory()) continue
      consider(join(brainDir, conv.name, '.system_generated', 'logs', 'transcript.jsonl'))
      consider(join(brainDir, conv.name, 'transcript.jsonl'))
    }
    return true
  }

  for (const root of roots) {
    let entries
    try { entries = readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(root, entry.name)
      if (entry.isFile()) {
        if (entry.name === 'transcript.jsonl') consider(full)
        continue
      }
      if (!entry.isDirectory() || skipDirs.has(entry.name)) continue

      // Standalone Antigravity layout: <root>/brain/<conv>/.system_generated/logs/transcript.jsonl
      if (entry.name === 'brain') {
        scanBrainDir(full)
        continue
      }

      // Standard Orca AGY layout: <root>/<session>/brain/<conv>/.system_generated/logs/transcript.jsonl
      if (scanBrainDir(join(full, 'brain'))) continue

      // Custom/test directories: <root>/<conv>/.system_generated/logs/transcript.jsonl or <root>/<conv>/transcript.jsonl
      consider(join(full, '.system_generated', 'logs', 'transcript.jsonl'))
      consider(join(full, 'transcript.jsonl'))
    }
  }

  return [...byKey.values()].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles)
}

function discoverFiles(
  roots: readonly string[],
  provider: Provider,
  now: number,
  maxAgeMs: number,
  maxFiles: number
): DiscoveredFile[] {
  if (provider === 'agy') return discoverAgyFiles(roots, now, maxAgeMs, maxFiles)
  const cutoff = now - maxAgeMs
  const byKey = new Map<string, DiscoveredFile>()

  const walk = (dir: string, depth: number) => {
    if (depth > 6) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'archived_sessions' || entry.name === 'node_modules' || entry.name === '.git') continue
        walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (!entry.name.endsWith('.jsonl')) continue
      try {
        const st = lstatSync(full)
        if (st.isSymbolicLink() || !st.isFile()) continue
        if (st.mtimeMs < cutoff) continue
        const fileKey = `${st.dev}:${st.ino}`
        const prev = byKey.get(fileKey)
        if (!prev || st.mtimeMs > prev.mtimeMs) {
          byKey.set(fileKey, { path: full, fileKey, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs })
        }
      } catch { /* File vanished or inaccessible during discovery. */ }
    }
  }

  for (const root of roots) walk(root, 0)
  return [...byKey.values()].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles)
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize = MAX_DEDUPE_ENTRIES) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > maxSize) {
    const first = map.keys().next().value
    if (first !== undefined) map.delete(first)
  }
}

function rememberBounded(set: Set<string>, key: string, maxSize = MAX_DEDUPE_ENTRIES): boolean {
  if (set.has(key)) return false
  set.add(key)
  if (set.size > maxSize) {
    const first = set.values().next().value
    if (first !== undefined) set.delete(first)
  }
  return true
}

function aggregateRate(samples: readonly SpeedSample[], provider?: Provider): number {
  const perFile = new Map<string, { out: number; durMs: number }>()
  for (const sample of samples) {
    if (provider && sample.provider !== provider) continue
    const key = `${sample.provider}:${sample.fileKey}`
    const prev = perFile.get(key)
    if (prev) {
      prev.out += sample.outputTokens
      prev.durMs += sample.durationMs
    } else {
      perFile.set(key, { out: sample.outputTokens, durMs: sample.durationMs })
    }
  }
  let sum = 0
  for (const bucket of perFile.values()) {
    if (bucket.durMs > 0) sum += bucket.out / (bucket.durMs / 1000)
  }
  return sum
}

export class TelemetrySampler {
  private codexDirs?: string[]
  private agyDirs?: string[]
  private claudeDirs?: string[]
  private env: NodeJS.ProcessEnv
  private home: string
  private maxTrackedFiles: number
  private initialTailBytes: number
  private maxReadChunkBytes: number
  private discoveryIntervalMs: number
  private activeWindowMs: number

  private tracked = new Map<string, TrackedFile>()
  private lastDiscoveryAt = -Infinity
  private dayStartMs = -1
  private dedupeUsage = new Set<string>()
  private dedupeSpeed = new Set<string>()
  private claudeMessages = new Map<string, ClaudeMessageState>()
  private scannedDirsByProviderCount: Record<Provider, number> = { codex: 0, agy: 0, claude: 0 }
  private dayCounters: Record<Provider, DayCounters> = {
    codex: { output: 0, input: 0, cacheRead: 0, samples: 0 },
    agy: { output: 0, input: 0, cacheRead: 0, samples: 0 },
    claude: { output: 0, input: 0, cacheRead: 0, samples: 0 }
  }
  private speedSamples: SpeedSample[] = []
  private lastSnapshot: Telemetry = emptyTelemetry()

  constructor(options: TelemetryOptions = {}) {
    this.codexDirs = options.codexDirs
    this.agyDirs = options.agyDirs
    this.claudeDirs = options.claudeDirs
    this.env = options.env ?? process.env
    this.home = options.home ?? homedir()
    this.maxTrackedFiles = options.maxTrackedFiles ?? TELEMETRY_MAX_TRACKED_FILES
    this.initialTailBytes = options.initialTailBytes ?? TELEMETRY_INITIAL_TAIL_BYTES
    this.maxReadChunkBytes = options.maxReadChunkBytes ?? TELEMETRY_MAX_READ_CHUNK_BYTES
    this.discoveryIntervalMs = options.discoveryIntervalMs ?? DISCOVERY_INTERVAL_MS
    this.activeWindowMs = options.activeWindowMs ?? TELEMETRY_ACTIVE_WINDOW_MS
  }

  private resetDay(dayStart: number) {
    this.dayStartMs = dayStart
    this.dayCounters = {
      codex: { output: 0, input: 0, cacheRead: 0, samples: 0 },
      agy: { output: 0, input: 0, cacheRead: 0, samples: 0 },
      claude: { output: 0, input: 0, cacheRead: 0, samples: 0 }
    }
  }

  private discover(now: number) {
    this.lastDiscoveryAt = now
    const codexRoots = dedupeExistingDirs(this.codexDirs ?? defaultCodexDirs(this.env, this.home))
    const agyRoots = dedupeExistingDirs(this.agyDirs ?? defaultAgyDirs(this.env, this.home))
    const claudeRoots = dedupeExistingDirs(this.claudeDirs ?? defaultClaudeDirs(this.env, this.home))
    this.scannedDirsByProviderCount = {
      codex: codexRoots.length,
      agy: agyRoots.length,
      claude: claudeRoots.length
    }
    const discovered = [
      ...discoverFiles(codexRoots, 'codex', now, TELEMETRY_MAX_FILE_AGE_MS, this.maxTrackedFiles).map(f => ({ ...f, provider: 'codex' as const })),
      ...discoverFiles(agyRoots, 'agy', now, TELEMETRY_MAX_FILE_AGE_MS, this.maxTrackedFiles).map(f => ({ ...f, provider: 'agy' as const })),
      ...discoverFiles(claudeRoots, 'claude', now, TELEMETRY_MAX_FILE_AGE_MS, this.maxTrackedFiles).map(f => ({ ...f, provider: 'claude' as const }))
    ]
    const activeKeys = new Set<string>()
    for (const item of discovered) {
      const mapKey = `${item.provider}:${item.fileKey}`
      activeKeys.add(mapKey)
      const existing = this.tracked.get(mapKey)
      if (!existing) {
        this.tracked.set(mapKey, {
          provider: item.provider,
          path: item.path,
          fileKey: item.fileKey,
          dev: item.dev,
          ino: item.ino,
          byteOffset: 0,
          lastMtimeMs: 0,
          initialized: false,
          dropFirstPartialLine: false,
          seenTokenUsageRecord: false,
          callBoundaryMs: null,
          lastTotalOutput: null,
          lastTotalInput: null,
          lastTotalCached: null,
          lastStepMs: null,
          pendingPlanner: null
        })
      } else if (existing.path !== item.path) {
        existing.path = item.path
      }
    }
    for (const key of this.tracked.keys()) {
      if (!activeKeys.has(key)) this.tracked.delete(key)
    }
  }

  private recordUsage(
    provider: Provider,
    dedupeKey: string,
    at: number,
    outputTokens: number,
    uncachedInputTokens: number,
    cacheReadTokens: number,
    now: number
  ): boolean {
    if (!rememberBounded(this.dedupeUsage, dedupeKey)) return false
    if (at >= this.dayStartMs && at <= now + 60_000) {
      const bucket = this.dayCounters[provider]
      bucket.output += outputTokens
      bucket.input += uncachedInputTokens
      bucket.cacheRead += cacheReadTokens
      bucket.samples += 1
    }
    return true
  }

  private recordSpeed(
    provider: Provider,
    fileKey: string,
    dedupeKey: string,
    at: number,
    outputTokens: number,
    durationMs: number,
    now: number
  ) {
    if (outputTokens <= 0) return
    if (durationMs < TELEMETRY_MIN_DURATION_MS || durationMs > TELEMETRY_MAX_DURATION_MS) return
    if (at < now - HISTORY_RETENTION_MS || at > now + 60_000) return
    if (!rememberBounded(this.dedupeSpeed, dedupeKey)) return
    this.speedSamples.push({ provider, fileKey, dedupeKey, at, outputTokens, durationMs })
  }

  private upsertSpeed(
    provider: Provider,
    fileKey: string,
    dedupeKey: string,
    at: number,
    outputTokens: number,
    durationMs: number,
    now: number
  ) {
    const valid =
      outputTokens > 0
      && durationMs >= TELEMETRY_MIN_DURATION_MS
      && durationMs <= TELEMETRY_MAX_DURATION_MS
      && at >= now - HISTORY_RETENTION_MS
      && at <= now + 60_000
    const idx = this.speedSamples.findIndex(s => s.dedupeKey === dedupeKey)
    if (!valid) {
      if (idx !== -1) this.speedSamples.splice(idx, 1)
      return
    }
    const next: SpeedSample = { provider, fileKey, dedupeKey, at, outputTokens, durationMs }
    if (idx !== -1) {
      this.speedSamples[idx] = next
    } else {
      rememberBounded(this.dedupeSpeed, dedupeKey)
      this.speedSamples.push(next)
    }
  }

  private processCodexLine(file: TrackedFile, line: string, now: number) {
    if (
      !line.includes('"token_usage_record"')
      && !line.includes('"token_count"')
      && !line.includes('_call_output"')
      && !line.includes('"task_started"')
      && !line.includes('"user_message"')
      && !line.includes('"turn_started"')
      && !line.includes('"turn_context"')
      && !line.includes('"user"')
    ) return
    let obj: any
    try { obj = JSON.parse(line) } catch { return }
    if (!obj || typeof obj !== 'object') return
    const ts = parseTimestamp(obj.timestamp)
    if (ts === null) return

    if (obj.type === 'event_msg') {
      const sub = obj.payload?.type
      if (sub === 'task_started' || sub === 'user_message' || sub === 'turn_started') {
        file.callBoundaryMs = ts
        return
      }
      if (sub === 'token_count') {
        if (file.seenTokenUsageRecord) return
        const info = obj.payload?.info
        if (!info || typeof info !== 'object') return
        const total = info.total_token_usage
        const last = info.last_token_usage

        let outputTokens = 0
        let rawInput = 0
        let cacheRead = 0
        let totalOutKey = ''

        if (total && typeof total === 'object') {
          const totOut = nonNegInt(total.output_tokens)
          const totIn = nonNegInt(total.input_tokens)
          const totCache = nonNegInt(total.cached_input_tokens)
          totalOutKey = String(totOut)
          if (file.lastTotalOutput !== null && totOut === file.lastTotalOutput && totIn === file.lastTotalInput) {
            return
          }
          if (file.lastTotalOutput !== null && totOut >= file.lastTotalOutput && totIn >= (file.lastTotalInput ?? 0)) {
            outputTokens = totOut - file.lastTotalOutput
            rawInput = totIn - (file.lastTotalInput ?? 0)
            cacheRead = Math.max(0, totCache - (file.lastTotalCached ?? 0))
          } else if (last && typeof last === 'object') {
            outputTokens = nonNegInt(last.output_tokens)
            rawInput = nonNegInt(last.input_tokens)
            cacheRead = nonNegInt(last.cached_input_tokens)
          } else {
            outputTokens = totOut
            rawInput = totIn
            cacheRead = totCache
          }
          file.lastTotalOutput = totOut
          file.lastTotalInput = totIn
          file.lastTotalCached = totCache
        } else if (last && typeof last === 'object') {
          outputTokens = nonNegInt(last.output_tokens)
          rawInput = nonNegInt(last.input_tokens)
          cacheRead = nonNegInt(last.cached_input_tokens)
        } else {
          return
        }

        const uncachedInput = Math.max(0, rawInput - cacheRead)
        const dedupeKey = `codex:tc:${file.fileKey}:${ts}:${outputTokens}:${rawInput}:${totalOutKey}`
        const fresh = this.recordUsage('codex', dedupeKey, ts, outputTokens, uncachedInput, cacheRead, now)
        if (fresh && file.callBoundaryMs !== null) {
          this.recordSpeed('codex', file.fileKey, dedupeKey, ts, outputTokens, ts - file.callBoundaryMs, now)
        }
        file.callBoundaryMs = null
        return
      }
      return
    }

    if (obj.type === 'response_item') {
      const sub = obj.payload?.type
      if (sub === 'message' && obj.payload?.role === 'user') {
        file.callBoundaryMs = ts
      } else if (sub === 'custom_tool_call_output' || sub === 'function_call_output' || sub === 'local_shell_call_output') {
        file.callBoundaryMs = ts
      }
      return
    }

    if (obj.type === 'turn_context') {
      if (file.callBoundaryMs === null) file.callBoundaryMs = ts
      return
    }

    if (obj.type === 'token_usage_record') {
      file.seenTokenUsageRecord = true
      const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : obj
      const usage = payload?.usage
      if (!usage || typeof usage !== 'object') return
      const outputTokens = nonNegInt(usage.output_tokens)
      const rawInput = nonNegInt(usage.input_tokens)
      const cacheRead = nonNegInt(usage.cached_input_tokens)
      const uncachedInput = Math.max(0, rawInput - cacheRead)
      const respId = typeof payload.response_id === 'string' && payload.response_id ? payload.response_id : ''
      const dedupeKey = respId
        ? `codex:resp:${respId}`
        : `codex:tur:${file.fileKey}:${ts}:${outputTokens}:${rawInput}:${cacheRead}`
      const fresh = this.recordUsage('codex', dedupeKey, ts, outputTokens, uncachedInput, cacheRead, now)
      if (fresh && file.callBoundaryMs !== null) {
        this.recordSpeed('codex', file.fileKey, dedupeKey, ts, outputTokens, ts - file.callBoundaryMs, now)
      }
      file.callBoundaryMs = null
    }
  }

  private flushPendingAgyByStep(file: TrackedFile, nextType: string, nextTs: number, now: number) {
    const pending = file.pendingPlanner
    if (!pending) return
    file.pendingPlanner = null
    if (pending.emittedSpeed) return
    if (nextType !== 'USER_INPUT') {
      const dt = nextTs - pending.startMs
      if (dt >= TELEMETRY_MIN_DURATION_MS && dt <= TELEMETRY_MAX_DURATION_MS) {
        this.recordSpeed('agy', file.fileKey, pending.stepKey, nextTs, pending.outputTokens, dt, now)
        return
      }
    }
    if (pending.prevStepMs !== null) {
      const dtPrev = pending.startMs - pending.prevStepMs
      if (dtPrev >= TELEMETRY_MIN_DURATION_MS && dtPrev <= TELEMETRY_MAX_DURATION_MS) {
        this.recordSpeed('agy', file.fileKey, pending.stepKey, pending.startMs, pending.outputTokens, dtPrev, now)
      }
    }
  }

  private flushPendingAgyAtEof(file: TrackedFile, mtimeMs: number, now: number) {
    const pending = file.pendingPlanner
    if (!pending || pending.emittedSpeed) return
    const dtMtime = mtimeMs - pending.startMs
    if (dtMtime >= TELEMETRY_MIN_DURATION_MS && dtMtime <= TELEMETRY_MAX_DURATION_MS) {
      this.recordSpeed('agy', file.fileKey, pending.stepKey, mtimeMs, pending.outputTokens, dtMtime, now)
      pending.emittedSpeed = true
      return
    }
    if (pending.prevStepMs !== null) {
      const dtPrev = pending.startMs - pending.prevStepMs
      if (dtPrev >= TELEMETRY_MIN_DURATION_MS && dtPrev <= TELEMETRY_MAX_DURATION_MS) {
        this.recordSpeed('agy', file.fileKey, pending.stepKey, pending.startMs, pending.outputTokens, dtPrev, now)
        pending.emittedSpeed = true
      }
    }
  }

  private processAgyLine(file: TrackedFile, line: string, now: number) {
    let obj: any
    try { obj = JSON.parse(line) } catch { return }
    if (!obj || typeof obj !== 'object') return
    const ts = parseTimestamp(obj.created_at)
    if (ts === null) return
    const type = typeof obj.type === 'string' ? obj.type : ''

    if (file.pendingPlanner) {
      this.flushPendingAgyByStep(file, type, ts, now)
    }

    const isPlanner = type === 'PLANNER_RESPONSE'
      || (obj.role === 'assistant' && typeof obj.output_tokens === 'number')
    if (isPlanner) {
      const outputTokens = nonNegInt(obj.output_tokens)
      const uncachedInput = nonNegInt(obj.input_tokens)
      const cacheRead = nonNegInt(obj.cache_read_tokens)
      const stepKey = obj.step_index !== undefined && obj.step_index !== null
        ? `agy:${file.fileKey}:${obj.step_index}`
        : `agy:${file.fileKey}:${ts}:${outputTokens}:${uncachedInput}`
      const fresh = this.recordUsage('agy', stepKey, ts, outputTokens, uncachedInput, cacheRead, now)
      if (fresh && outputTokens > 0) {
        file.pendingPlanner = {
          stepKey,
          startMs: ts,
          prevStepMs: file.lastStepMs,
          outputTokens,
          emittedSpeed: false
        }
      }
    }

    file.lastStepMs = ts
  }

  private processClaudeLine(file: TrackedFile, line: string, now: number) {
    if (!line.includes('"usage"') && !line.includes('"user"')) return
    let obj: any
    try { obj = JSON.parse(line) } catch { return }
    if (!obj || typeof obj !== 'object') return
    const ts = parseTimestamp(obj.timestamp ?? obj.created_at ?? obj.createdAt)
    if (ts === null) return

    const msg = obj.message && typeof obj.message === 'object' ? obj.message : undefined
    const type = typeof obj.type === 'string' ? obj.type : ''
    const role = typeof msg?.role === 'string' ? msg.role : typeof obj.role === 'string' ? obj.role : ''

    if (type === 'user' || role === 'user') {
      file.callBoundaryMs = ts
      return
    }

    const usage = (msg?.usage && typeof msg.usage === 'object' ? msg.usage : undefined)
      ?? (obj.usage && typeof obj.usage === 'object' ? obj.usage : undefined)
    if (!usage) return
    if (type && type !== 'assistant' && role !== 'assistant') return

    const outputTokens = nonNegInt(usage.output_tokens)
    const directInput = nonNegInt(usage.input_tokens)
    const cacheCreate = nonNegInt(usage.cache_creation_input_tokens)
    const cacheRead = nonNegInt(usage.cache_read_input_tokens)
    const uncachedInput = directInput + cacheCreate
    if (outputTokens === 0 && uncachedInput === 0 && cacheRead === 0) return

    const msgId = typeof msg?.id === 'string' && msg.id.trim() ? msg.id.trim() : ''
    const reqId = typeof obj.requestId === 'string' && obj.requestId.trim()
      ? obj.requestId.trim()
      : typeof obj.request_id === 'string' && obj.request_id.trim()
        ? obj.request_id.trim()
        : ''
    const uuid = typeof obj.uuid === 'string' && obj.uuid.trim() ? obj.uuid.trim() : ''
    const msgKey = msgId
      ? `claude:msg:${msgId}`
      : reqId
        ? `claude:req:${reqId}`
        : uuid
          ? `claude:uuid:${uuid}`
          : `claude:line:${file.fileKey}:${ts}:${outputTokens}:${uncachedInput}:${cacheRead}`

    const explicitDuration = typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs)
      ? obj.durationMs
      : typeof obj.duration_ms === 'number' && Number.isFinite(obj.duration_ms)
        ? obj.duration_ms
        : null
    const isToday = ts >= this.dayStartMs && ts <= now + 60_000
    const prev = this.claudeMessages.get(msgKey)

    if (!prev) {
      const boundaryMs = file.callBoundaryMs
      file.callBoundaryMs = null
      const state: ClaudeMessageState = {
        output: outputTokens,
        input: uncachedInput,
        cacheRead,
        dayStartMs: isToday ? this.dayStartMs : -1,
        boundaryMs,
        firstTs: ts
      }
      setBoundedMap(this.claudeMessages, msgKey, state)
      if (isToday) {
        const bucket = this.dayCounters.claude
        bucket.output += outputTokens
        bucket.input += uncachedInput
        bucket.cacheRead += cacheRead
        bucket.samples += 1
      }
      const durationMs = explicitDuration ?? (boundaryMs !== null ? ts - boundaryMs : null)
      if (durationMs !== null) {
        this.upsertSpeed('claude', file.fileKey, msgKey, ts, outputTokens, durationMs, now)
      }
      return
    }

    const deltaOut = Math.max(0, outputTokens - prev.output)
    const deltaIn = Math.max(0, uncachedInput - prev.input)
    const deltaCache = Math.max(0, cacheRead - prev.cacheRead)
    if (deltaOut === 0 && deltaIn === 0 && deltaCache === 0) return

    prev.output += deltaOut
    prev.input += deltaIn
    prev.cacheRead += deltaCache
    if (isToday) {
      const bucket = this.dayCounters.claude
      bucket.output += deltaOut
      bucket.input += deltaIn
      bucket.cacheRead += deltaCache
      if (prev.dayStartMs !== this.dayStartMs) {
        bucket.samples += 1
        prev.dayStartMs = this.dayStartMs
      }
    }
    const durationMs = explicitDuration
      ?? (prev.boundaryMs !== null ? ts - prev.boundaryMs : (ts > prev.firstTs ? ts - prev.firstTs : null))
    if (durationMs !== null) {
      this.upsertSpeed('claude', file.fileKey, msgKey, ts, prev.output, durationMs, now)
    }
  }

  private pollFile(file: TrackedFile, now: number) {
    let st
    try { st = lstatSync(file.path) } catch { return false }
    if (st.isSymbolicLink() || !st.isFile()) return false

    if (st.dev !== file.dev || st.ino !== file.ino || st.size < file.byteOffset) {
      file.dev = st.dev
      file.ino = st.ino
      file.byteOffset = 0
      file.initialized = false
      file.dropFirstPartialLine = false
      file.seenTokenUsageRecord = false
      file.callBoundaryMs = null
      file.lastTotalOutput = null
      file.lastTotalInput = null
      file.lastTotalCached = null
      file.lastStepMs = null
      file.pendingPlanner = null
    }

    if (!file.initialized) {
      if (st.size > this.initialTailBytes) {
        file.byteOffset = st.size - this.initialTailBytes
        file.dropFirstPartialLine = true
      }
      file.initialized = true
    }

    let readAny = false
    if (st.size > file.byteOffset) {
      const toRead = Math.min(st.size - file.byteOffset, this.maxReadChunkBytes)
      const buf = Buffer.allocUnsafe(toRead)
      let fd: number | undefined
      let bytesRead = 0
      try {
        fd = openSync(file.path, 'r')
        bytesRead = readSync(fd, buf, 0, toRead, file.byteOffset)
      } catch {
        return true
      } finally {
        if (fd !== undefined) try { closeSync(fd) } catch { /* ignore */ }
      }
      if (bytesRead > 0) {
        const slice = buf.subarray(0, bytesRead)
        const lastNewline = slice.lastIndexOf(0x0a)
        if (lastNewline === -1) {
          if (st.size - file.byteOffset > TELEMETRY_MAX_LINE_BYTES) {
            file.byteOffset += bytesRead
            file.dropFirstPartialLine = true
          }
        } else {
          readAny = true
          const text = slice.subarray(0, lastNewline).toString('utf8')
          file.byteOffset += lastNewline + 1
          const lines = text.split('\n')
          const startIdx = file.dropFirstPartialLine ? 1 : 0
          file.dropFirstPartialLine = false
          for (let i = startIdx; i < lines.length; i++) {
            const trimmed = lines[i].trim()
            if (!trimmed) continue
            if (file.provider === 'codex') this.processCodexLine(file, trimmed, now)
            else if (file.provider === 'agy') this.processAgyLine(file, trimmed, now)
            else this.processClaudeLine(file, trimmed, now)
          }
        }
      }
    }

    if (file.provider === 'agy' && (readAny || st.mtimeMs !== file.lastMtimeMs)) {
      this.flushPendingAgyAtEof(file, st.mtimeMs, now)
    }
    file.lastMtimeMs = st.mtimeMs
    return true
  }

  sample(now = Date.now(), hasRunningBots = false, forceDiscover = false): Telemetry {
    try {
      const dayStart = localDayStart(now)
      if (dayStart !== this.dayStartMs) this.resetDay(dayStart)

      if (forceDiscover || now - this.lastDiscoveryAt >= this.discoveryIntervalMs) {
        this.discover(now)
      }

      for (const [key, file] of this.tracked) {
        if (!this.pollFile(file, now)) this.tracked.delete(key)
      }

      const retainCutoff = now - HISTORY_RETENTION_MS
      if (this.speedSamples.length) {
        this.speedSamples = this.speedSamples.filter(s => s.at >= retainCutoff && s.at <= now + 60_000)
      }

      const activeCutoff = now - this.activeWindowMs
      const activeSamples = this.speedSamples.filter(s => s.at >= activeCutoff)
      const codexRate = aggregateRate(activeSamples, 'codex')
      const agyRate = aggregateRate(activeSamples, 'agy')
      const claudeRate = aggregateRate(activeSamples, 'claude')
      const totalRate = codexRate + agyRate + claudeRate

      let phase: TelemetryPhase
      let totalTokPerSec: number | null
      if (activeSamples.length > 0 && totalRate > 0) {
        phase = 'active'
        totalTokPerSec = Math.round(totalRate)
      } else if (hasRunningBots) {
        phase = 'waiting'
        totalTokPerSec = null
      } else {
        phase = 'idle'
        totalTokPerSec = 0
      }

      const codex: ProviderTelemetry = {
        tokPerSec: Math.round(codexRate),
        todayOutput: this.dayCounters.codex.output,
        todayInput: this.dayCounters.codex.input,
        todayCacheRead: this.dayCounters.codex.cacheRead,
        samples: this.dayCounters.codex.samples
      }
      const agy: ProviderTelemetry = {
        tokPerSec: Math.round(agyRate),
        todayOutput: this.dayCounters.agy.output,
        todayInput: this.dayCounters.agy.input,
        todayCacheRead: this.dayCounters.agy.cacheRead,
        samples: this.dayCounters.agy.samples
      }
      const claude: ProviderTelemetry = {
        tokPerSec: Math.round(claudeRate),
        todayOutput: this.dayCounters.claude.output,
        todayInput: this.dayCounters.claude.input,
        todayCacheRead: this.dayCounters.claude.cacheRead,
        samples: this.dayCounters.claude.samples
      }

      const outputTokens = codex.todayOutput + agy.todayOutput + claude.todayOutput
      const inputTokens = codex.todayInput + agy.todayInput + claude.todayInput
      const cacheReadTokens = codex.todayCacheRead + agy.todayCacheRead + claude.todayCacheRead
      const totalPrompt = inputTokens + cacheReadTokens
      const cacheHitRate = totalPrompt > 0
        ? Math.min(100, Math.max(0, Math.round((cacheReadTokens / totalPrompt) * 1000) / 10))
        : null

      const currentMinute = Math.floor(now / 60_000) * 60_000
      const history: TelemetryPoint[] = []
      for (let i = TELEMETRY_HISTORY_MINUTES - 1; i >= 0; i--) {
        const bucketStart = currentMinute - i * 60_000
        const bucketEnd = bucketStart + 60_000
        const bucketSamples = this.speedSamples.filter(s => s.at >= bucketStart && s.at < bucketEnd)
        history.push({ at: bucketStart, tokPerSec: Math.round(aggregateRate(bucketSamples)) })
      }

      this.lastSnapshot = {
        phase,
        totalTokPerSec,
        byProvider: { codex, agy, claude },
        today: { outputTokens, inputTokens, cacheReadTokens, cacheHitRate, history },
        updatedAt: now,
        scannedDirs: this.scannedDirCount
      }
      return this.lastSnapshot
    } catch {
      this.lastSnapshot = emptyTelemetry(now, 'unavailable')
      return this.lastSnapshot
    }
  }

  get current(): Telemetry {
    return this.lastSnapshot
  }

  get trackedCount(): number {
    return this.tracked.size
  }

  get scannedDirCount(): number {
    return this.scannedDirsByProviderCount.codex
      + this.scannedDirsByProviderCount.agy
      + this.scannedDirsByProviderCount.claude
  }

  get scannedDirsByProvider(): Record<Provider, number> {
    return { ...this.scannedDirsByProviderCount }
  }
}
