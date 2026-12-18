import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  emptySignalsSnapshot,
  type DeckSignalView,
  type SignalActiveDays,
  type SignalAlert,
  type SignalMetric,
  type SignalMetricTone,
  type SignalRawStatus,
  type SignalsSnapshot,
  type SignalStatus
} from '../shared/types.ts'
import { defaultConfigDir } from './config.ts'

export const MAX_SIGNAL_FILE_BYTES = 256 * 1024
export const MAX_SIGNAL_FILES = 32
export const MIN_VALID_TIMESTAMP_MS = 1_000_000_000_000
export const MAX_FUTURE_DRIFT_MS = 5 * 60 * 1000
export const DEFAULT_STALE_AFTER_SEC = 3600
export const WEEKEND_RELAX_SEC = 48 * 3600
export const DEFAULT_SIGNAL_DEBOUNCE_MS = 300
export const DEFAULT_SIGNAL_POLL_MS = 10_000
export const MAX_SIGNAL_METRICS = 8
export const MAX_SIGNAL_ALERTS = 12

export const SIGNAL_FIELD_LIMITS = {
  title: 24,
  group: 8,
  headline: 40,
  metricLabel: 8,
  metricValue: 12,
  metricDelta: 12,
  alertText: 60
} as const

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/
const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s]/

const EFFECTIVE_STATUS_ORDER: readonly SignalStatus[] = ['error', 'warn', 'stale', 'unknown', 'ok']

export type ExpectedSignalDef = {
  id: string
  group: string
  title: string
  staleAfterSec: number
  activeDays: SignalActiveDays
  itemNumber?: number
  priority: number
}

type RawSignalEntry =
  | {
    kind: 'valid'
    id: string
    fileId: string
    group?: string
    title?: string
    status: SignalRawStatus
    headline: string
    updatedAt: unknown
    staleAfterSec?: number
    activeDays?: SignalActiveDays
    priority?: number
    metrics: SignalMetric[]
    alerts: SignalAlert[]
    itemNumber?: number
    deepLink?: string
  }
  | {
    kind: 'corrupt'
    id: string
    fileId: string
    headline: string
    errorDetail: string
  }

type DiskState = {
  expected: ExpectedSignalDef[]
  entries: RawSignalEntry[]
  errors: string[]
}

export function truncateText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const chars = Array.from(clean)
  if (chars.length <= maxChars) return clean
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('')
  return chars.slice(0, maxChars - 1).join('') + '…'
}

export function sanitizeDeepLink(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048 || CONTROL_OR_SPACE_RE.test(trimmed)) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (!parsed.hostname) return undefined
    return parsed.toString()
  }
  if (parsed.protocol === 'orca:') {
    if (!/^orca:\/\/[^\s]+$/i.test(trimmed)) return undefined
    return trimmed
  }
  return undefined
}

export function isValidSignalTimestamp(updatedAt: unknown, now: number): updatedAt is number {
  return typeof updatedAt === 'number'
    && Number.isFinite(updatedAt)
    && Number.isSafeInteger(updatedAt)
    && updatedAt >= MIN_VALID_TIMESTAMP_MS
    && updatedAt <= now + MAX_FUTURE_DRIFT_MS
}

export function isWeekendRelaxWindow(now: number): boolean {
  const date = new Date(now)
  const day = date.getDay()
  const hour = date.getHours()
  return day === 6 || day === 0 || (day === 1 && hour < 12)
}

function nextMondayNoonMs(now: number): number | null {
  const date = new Date(now)
  if (date.getDay() !== 1 || date.getHours() >= 12) return null
  const noon = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12, 0, 0, 0)
  return noon.getTime()
}

export function computeEffectiveStaleAfterSec(
  staleAfterSec: number,
  activeDays: SignalActiveDays,
  now: number
): number {
  const base = Number.isFinite(staleAfterSec) && staleAfterSec > 0 ? Math.floor(staleAfterSec) : DEFAULT_STALE_AFTER_SEC
  if (activeDays === 'weekdays' && isWeekendRelaxWindow(now)) {
    return base + WEEKEND_RELAX_SEC
  }
  return base
}

function parseRawStatus(raw: unknown): SignalRawStatus {
  if (raw === 'ok' || raw === 'warn' || raw === 'error' || raw === 'unknown') return raw
  return 'unknown'
}

function parseActiveDays(raw: unknown): SignalActiveDays | undefined {
  if (raw === 'daily' || raw === 'weekdays') return raw
  return undefined
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw
  return undefined
}

function parsePriority(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw)
  return undefined
}

function parseMetricTone(raw: unknown): SignalMetricTone | undefined {
  if (raw === 'ok' || raw === 'warn' || raw === 'error' || raw === 'neutral') return raw
  return undefined
}

function sanitizeMetrics(raw: unknown): SignalMetric[] {
  if (!Array.isArray(raw)) return []
  const out: SignalMetric[] = []
  for (const item of raw) {
    if (out.length >= MAX_SIGNAL_METRICS) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    const label = truncateText(obj.label, SIGNAL_FIELD_LIMITS.metricLabel)
    const rawValue = typeof obj.value === 'number' && Number.isFinite(obj.value) ? String(obj.value) : obj.value
    const value = truncateText(rawValue, SIGNAL_FIELD_LIMITS.metricValue)
    if (!label || !value) continue
    const delta = truncateText(obj.delta, SIGNAL_FIELD_LIMITS.metricDelta) || undefined
    const tone = parseMetricTone(obj.tone)
    out.push({
      label,
      value,
      ...(delta ? { delta } : {}),
      ...(tone ? { tone } : {})
    })
  }
  return out
}

function sanitizeAlerts(raw: unknown): SignalAlert[] {
  if (!Array.isArray(raw)) return []
  const out: SignalAlert[] = []
  for (const item of raw) {
    if (out.length >= MAX_SIGNAL_ALERTS) break
    if (typeof item === 'string') {
      const text = truncateText(item, SIGNAL_FIELD_LIMITS.alertText)
      if (text) out.push({ level: 'warn', text })
      continue
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    const text = truncateText(obj.text ?? obj.message, SIGNAL_FIELD_LIMITS.alertText)
    if (!text) continue
    const level: 'warn' | 'error' = obj.level === 'error' ? 'error' : 'warn'
    out.push({ level, text })
  }
  return out
}

function isPathInsideDir(realDir: string, realTarget: string): boolean {
  const rel = relative(realDir, realTarget)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

export function resolveSignalsPaths(options: {
  configDir?: string
  signalsDir?: string
  expectedFile?: string
  env?: NodeJS.ProcessEnv
} = {}): { signalsDir: string; expectedFile: string } {
  const env = options.env ?? process.env
  const configDir = resolve(options.configDir ?? defaultConfigDir(env))
  const signalsDir = resolve(
    options.signalsDir?.trim()
      || env.ORCA_DECK_SIGNALS_DIR?.trim()
      || join(configDir, 'signals')
  )
  const expectedFile = resolve(
    options.expectedFile?.trim()
      || env.ORCA_DECK_SIGNALS_EXPECTED?.trim()
      || join(configDir, 'signals.expected.json')
  )
  return { signalsDir, expectedFile }
}

function readExpectedManifest(expectedFile: string, errors: string[]): ExpectedSignalDef[] {
  let lstat
  try {
    lstat = lstatSync(expectedFile)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    errors.push('预期信号清单读取失败')
    return []
  }

  let stat = lstat
  if (lstat.isSymbolicLink()) {
    try {
      const parentReal = realpathSync(dirname(expectedFile))
      const targetReal = realpathSync(expectedFile)
      if (!isPathInsideDir(parentReal, targetReal)) {
        errors.push('预期信号清单拒绝符号链接逃逸')
        return []
      }
      stat = statSync(expectedFile)
    } catch {
      errors.push('预期信号清单符号链接无效')
      return []
    }
  }

  if (!stat.isFile()) {
    errors.push('预期信号清单不是普通文件')
    return []
  }
  if (stat.size > MAX_SIGNAL_FILE_BYTES) {
    errors.push('预期信号清单超过 256KB 上限')
    return []
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(expectedFile, 'utf8'))
  } catch {
    errors.push('预期信号清单 JSON 解析失败')
    return []
  }

  if (!Array.isArray(parsed)) {
    errors.push('预期信号清单须为 JSON 数组')
    return []
  }

  const seen = new Set<string>()
  const defs: ExpectedSignalDef[] = []
  for (const row of parsed) {
    if (defs.length >= MAX_SIGNAL_FILES) break
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const obj = row as Record<string, unknown>
    const id = typeof obj.id === 'string' ? obj.id.trim() : ''
    if (!SAFE_ID_RE.test(id) || seen.has(id)) continue
    seen.add(id)
    defs.push({
      id,
      group: truncateText(obj.group, SIGNAL_FIELD_LIMITS.group) || '态势',
      title: truncateText(obj.title, SIGNAL_FIELD_LIMITS.title) || truncateText(id, SIGNAL_FIELD_LIMITS.title),
      staleAfterSec: parsePositiveInt(obj.staleAfterSec) ?? DEFAULT_STALE_AFTER_SEC,
      activeDays: parseActiveDays(obj.activeDays) ?? 'daily',
      itemNumber: parsePositiveInt(obj.itemNumber),
      priority: parsePriority(obj.priority) ?? 50
    })
  }
  return defs
}

function readDiskState(signalsDir: string, expectedFile: string): DiskState {
  const errors: string[] = []
  const expected = readExpectedManifest(expectedFile, errors)
  const entries: RawSignalEntry[] = []

  let dirLstat
  try {
    dirLstat = lstatSync(signalsDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { expected, entries, errors }
    }
    errors.push('信号目录不可访问')
    return { expected, entries, errors }
  }

  let realDir: string
  try {
    if (dirLstat.isSymbolicLink()) {
      const parentReal = realpathSync(dirname(signalsDir))
      realDir = realpathSync(signalsDir)
      if (!isPathInsideDir(parentReal, realDir)) {
        errors.push('信号目录拒绝符号链接逃逸')
        return { expected, entries, errors }
      }
      if (!statSync(signalsDir).isDirectory()) return { expected, entries, errors }
    } else if (!dirLstat.isDirectory()) {
      return { expected, entries, errors }
    } else {
      realDir = realpathSync(signalsDir)
    }
  } catch {
    errors.push('信号目录校验失败')
    return { expected, entries, errors }
  }

  let names: string[]
  try {
    names = readdirSync(signalsDir)
      .filter(name => !name.startsWith('.') && name.endsWith('.json'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  } catch {
    errors.push('信号目录读取失败')
    return { expected, entries, errors }
  }

  if (names.length > MAX_SIGNAL_FILES) {
    errors.push(`信号文件超过上限（${MAX_SIGNAL_FILES}），已截断多余文件`)
    names = names.slice(0, MAX_SIGNAL_FILES)
  }

  for (const name of names) {
    const fileId = basename(name, '.json')
    if (!SAFE_ID_RE.test(fileId)) {
      errors.push(`跳过非法信号文件名：${name}`)
      continue
    }
    const fullPath = join(signalsDir, name)
    let fileLstat
    try {
      fileLstat = lstatSync(fullPath)
    } catch {
      continue
    }

    if (fileLstat.isSymbolicLink()) {
      let targetReal: string
      try {
        targetReal = realpathSync(fullPath)
      } catch {
        const msg = `信号 ${fileId} 符号链接无效，已拒绝读取`
        errors.push(msg)
        entries.push({
          kind: 'corrupt',
          id: fileId,
          fileId,
          headline: '信号文件安全校验失败（符号链接无效）',
          errorDetail: msg
        })
        continue
      }
      if (!isPathInsideDir(realDir, targetReal)) {
        const msg = `信号 ${fileId} 符号链接逃逸目录，已拒绝读取`
        errors.push(msg)
        entries.push({
          kind: 'corrupt',
          id: fileId,
          fileId,
          headline: '信号文件安全校验失败（符号链接逃逸）',
          errorDetail: msg
        })
        continue
      }
    }

    let fileStat
    try {
      fileStat = fileLstat.isSymbolicLink() ? statSync(fullPath) : fileLstat
    } catch {
      continue
    }
    if (!fileStat.isFile()) continue

    if (fileStat.size > MAX_SIGNAL_FILE_BYTES) {
      const msg = `信号 ${fileId} 超过 256KB 上限（${fileStat.size} bytes）`
      errors.push(msg)
      entries.push({
        kind: 'corrupt',
        id: fileId,
        fileId,
        headline: '信号文件超过 256KB 大小限制',
        errorDetail: msg
      })
      continue
    }

    let rawText: string
    try {
      rawText = readFileSync(fullPath, 'utf8')
    } catch {
      const msg = `信号 ${fileId} 文件读取失败`
      errors.push(msg)
      entries.push({
        kind: 'corrupt',
        id: fileId,
        fileId,
        headline: '信号文件读取失败',
        errorDetail: msg
      })
      continue
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      const msg = `信号 ${fileId} JSON 解析失败`
      errors.push(msg)
      entries.push({
        kind: 'corrupt',
        id: fileId,
        fileId,
        headline: '信号文件损坏（JSON 解析失败）',
        errorDetail: msg
      })
      continue
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const msg = `信号 ${fileId} 根节点须为 JSON 对象`
      errors.push(msg)
      entries.push({
        kind: 'corrupt',
        id: fileId,
        fileId,
        headline: '信号文件格式异常（非对象）',
        errorDetail: msg
      })
      continue
    }

    const obj = parsed as Record<string, unknown>
    const declaredId = typeof obj.id === 'string' && SAFE_ID_RE.test(obj.id.trim()) ? obj.id.trim() : fileId

    entries.push({
      kind: 'valid',
      id: declaredId,
      fileId,
      group: truncateText(obj.group, SIGNAL_FIELD_LIMITS.group) || undefined,
      title: truncateText(obj.title, SIGNAL_FIELD_LIMITS.title) || undefined,
      status: parseRawStatus(obj.status),
      headline: truncateText(obj.headline, SIGNAL_FIELD_LIMITS.headline),
      updatedAt: obj.updatedAt,
      staleAfterSec: parsePositiveInt(obj.staleAfterSec),
      activeDays: parseActiveDays(obj.activeDays),
      priority: parsePriority(obj.priority),
      metrics: sanitizeMetrics(obj.metrics),
      alerts: sanitizeAlerts(obj.alerts),
      itemNumber: parsePositiveInt(obj.itemNumber),
      deepLink: sanitizeDeepLink(obj.deepLink)
    })
  }

  return { expected, entries, errors }
}

function compareSignals(a: DeckSignalView, b: DeckSignalView): number {
  const statusDiff = EFFECTIVE_STATUS_ORDER.indexOf(a.effectiveStatus) - EFFECTIVE_STATUS_ORDER.indexOf(b.effectiveStatus)
  if (statusDiff !== 0) return statusDiff
  const priorityDiff = b.priority - a.priority
  if (priorityDiff !== 0) return priorityDiff
  const timeDiff = (b.updatedAt ?? -1) - (a.updatedAt ?? -1)
  if (timeDiff !== 0) return timeDiff
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function evaluateDiskState(state: DiskState, now: number): SignalsSnapshot {
  const expectedById = new Map<string, ExpectedSignalDef>()
  for (const def of state.expected) expectedById.set(def.id, def)

  const seenIds = new Set<string>()
  const byId = new Map<string, DeckSignalView>()
  let nextExpiryAt: number | null = null

  const considerExpiry = (ts: number) => {
    if (ts > now && (nextExpiryAt === null || ts < nextExpiryAt)) {
      nextExpiryAt = ts
    }
  }

  for (const entry of state.entries) {
    const expected = expectedById.get(entry.id) ?? expectedById.get(entry.fileId)
    seenIds.add(entry.id)
    seenIds.add(entry.fileId)

    if (entry.kind === 'corrupt') {
      const staleAfterSec = expected?.staleAfterSec ?? DEFAULT_STALE_AFTER_SEC
      const activeDays = expected?.activeDays ?? 'daily'
      const view: DeckSignalView = {
        id: entry.id,
        group: expected?.group ?? '态势',
        title: expected?.title ?? truncateText(entry.id, SIGNAL_FIELD_LIMITS.title),
        status: 'unknown',
        effectiveStatus: 'unknown',
        headline: truncateText(entry.headline, SIGNAL_FIELD_LIMITS.headline),
        updatedAt: null,
        staleAfterSec,
        effectiveStaleAfterSec: computeEffectiveStaleAfterSec(staleAfterSec, activeDays, now),
        activeDays,
        priority: expected?.priority ?? 50,
        metrics: [],
        alerts: [{ level: 'warn', text: truncateText(entry.errorDetail, SIGNAL_FIELD_LIMITS.alertText) }],
        ...(expected?.itemNumber !== undefined ? { itemNumber: expected.itemNumber } : {}),
        corrupt: true,
        errorDetail: entry.errorDetail
      }
      byId.set(view.id, view)
      continue
    }

    const group = entry.group ?? expected?.group ?? '态势'
    const title = entry.title ?? expected?.title ?? truncateText(entry.id, SIGNAL_FIELD_LIMITS.title)
    const staleAfterSec = entry.staleAfterSec ?? expected?.staleAfterSec ?? DEFAULT_STALE_AFTER_SEC
    const activeDays = entry.activeDays ?? expected?.activeDays ?? 'daily'
    const effectiveStaleAfterSec = computeEffectiveStaleAfterSec(staleAfterSec, activeDays, now)
    const priority = entry.priority ?? expected?.priority ?? 50
    const itemNumber = entry.itemNumber ?? expected?.itemNumber

    let effectiveStatus: SignalStatus
    let headline = entry.headline || (entry.status === 'ok' ? '运行正常' : entry.status === 'warn' ? '存在告警' : entry.status === 'error' ? '存在故障' : '状态待核')
    let stale = false
    let timestampError = false
    let updatedAt: number | null = null

    if (!isValidSignalTimestamp(entry.updatedAt, now)) {
      effectiveStatus = 'unknown'
      timestampError = true
      headline = entry.headline
        ? truncateText(`时间戳异常 · ${entry.headline}`, SIGNAL_FIELD_LIMITS.headline)
        : '时间戳异常'
    } else {
      const ts = entry.updatedAt
      updatedAt = ts
      const expiryMs = ts + effectiveStaleAfterSec * 1000
      if (now - ts > effectiveStaleAfterSec * 1000) {
        effectiveStatus = 'stale'
        stale = true
      } else {
        effectiveStatus = entry.status
        considerExpiry(expiryMs)
        if (activeDays === 'weekdays') {
          const mondayNoon = nextMondayNoonMs(now)
          if (mondayNoon !== null && ts + staleAfterSec * 1000 <= mondayNoon) {
            considerExpiry(mondayNoon)
          }
        }
      }
    }

    const view: DeckSignalView = {
      id: entry.id,
      group,
      title,
      status: entry.status,
      effectiveStatus,
      headline,
      updatedAt,
      staleAfterSec,
      effectiveStaleAfterSec,
      activeDays,
      priority,
      metrics: entry.metrics,
      alerts: entry.alerts,
      ...(itemNumber !== undefined ? { itemNumber } : {}),
      ...(entry.deepLink ? { deepLink: entry.deepLink } : {}),
      ...(stale ? { stale: true } : {}),
      ...(timestampError ? { timestampError: true } : {})
    }

    const existing = byId.get(view.id)
    if (!existing || compareSignals(view, existing) < 0) {
      byId.set(view.id, view)
    }
  }

  for (const def of state.expected) {
    if (seenIds.has(def.id) || byId.has(def.id)) continue
    const effectiveStaleAfterSec = computeEffectiveStaleAfterSec(def.staleAfterSec, def.activeDays, now)
    byId.set(def.id, {
      id: def.id,
      group: def.group,
      title: def.title,
      status: 'unknown',
      effectiveStatus: 'stale',
      headline: '从未上报或信号文件缺失',
      updatedAt: null,
      staleAfterSec: def.staleAfterSec,
      effectiveStaleAfterSec,
      activeDays: def.activeDays,
      priority: def.priority,
      metrics: [],
      alerts: [{ level: 'warn', text: '预期信号文件缺失，请检查本机生产者任务' }],
      ...(def.itemNumber !== undefined ? { itemNumber: def.itemNumber } : {}),
      missing: true,
      stale: true
    })
  }

  const items = [...byId.values()].sort(compareSignals)
  const summary = { total: items.length, ok: 0, warn: 0, error: 0, stale: 0, unknown: 0 }
  for (const item of items) {
    summary[item.effectiveStatus]++
  }

  return {
    items,
    summary,
    errors: [...state.errors],
    nextExpiryAt
  }
}

export function readSignalsSnapshot(options: {
  signalsDir: string
  expectedFile: string
  now?: number
}): SignalsSnapshot {
  const now = options.now ?? Date.now()
  const disk = readDiskState(options.signalsDir, options.expectedFile)
  return evaluateDiskState(disk, now)
}

export type SignalsEngineOptions = {
  configDir?: string
  signalsDir?: string
  expectedFile?: string
  env?: NodeJS.ProcessEnv
  now?: () => number
  onChange?: (snapshot: SignalsSnapshot) => void
  debounceMs?: number
  pollMs?: number
}

export class SignalsEngine {
  readonly signalsDir: string
  readonly expectedFile: string
  private nowFn: () => number
  private onChange?: (snapshot: SignalsSnapshot) => void
  private debounceMs: number
  private pollMs: number
  private diskState: DiskState = { expected: [], entries: [], errors: [] }
  private snapshot: SignalsSnapshot = emptySignalsSnapshot()
  private lastSig = ''
  private started = false
  private watchers = new Map<string, FSWatcher>()
  private debounceTimer?: NodeJS.Timeout
  private expiryTimer?: NodeJS.Timeout
  private pollTimer?: NodeJS.Timeout

  constructor(options: SignalsEngineOptions = {}) {
    const paths = resolveSignalsPaths(options)
    this.signalsDir = paths.signalsDir
    this.expectedFile = paths.expectedFile
    this.nowFn = options.now ?? (() => Date.now())
    this.onChange = options.onChange
    this.debounceMs = options.debounceMs ?? DEFAULT_SIGNAL_DEBOUNCE_MS
    this.pollMs = options.pollMs ?? DEFAULT_SIGNAL_POLL_MS
    this.refresh(this.nowFn(), false)
  }

  current(): SignalsSnapshot {
    return this.snapshot
  }

  refresh(now = this.nowFn(), emit = true): SignalsSnapshot {
    this.diskState = readDiskState(this.signalsDir, this.expectedFile)
    if (this.started) this.ensureWatchers()
    return this.applySnapshot(evaluateDiskState(this.diskState, now), now, emit)
  }

  reevaluate(now = this.nowFn(), emit = true): SignalsSnapshot {
    return this.applySnapshot(evaluateDiskState(this.diskState, now), now, emit)
  }

  checkExpiry(now = this.nowFn()): boolean {
    const before = this.lastSig
    this.reevaluate(now, true)
    return this.lastSig !== before
  }

  start() {
    if (this.started) return
    this.started = true
    this.refresh(this.nowFn(), true)
    this.ensureWatchers()
    if (this.pollMs > 0) {
      this.pollTimer = setInterval(() => {
        this.refresh(this.nowFn(), true)
      }, this.pollMs)
      this.pollTimer.unref?.()
    }
  }

  stop() {
    this.started = false
    clearTimeout(this.debounceTimer)
    clearTimeout(this.expiryTimer)
    clearInterval(this.pollTimer)
    this.debounceTimer = undefined
    this.expiryTimer = undefined
    this.pollTimer = undefined
    for (const watcher of this.watchers.values()) {
      try { watcher.close() } catch { /* ignore */ }
    }
    this.watchers.clear()
  }

  private scheduleRefresh() {
    if (!this.started) return
    clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      this.refresh(this.nowFn(), true)
    }, this.debounceMs)
    this.debounceTimer.unref?.()
  }

  private scheduleExpiry(now: number) {
    clearTimeout(this.expiryTimer)
    this.expiryTimer = undefined
    if (!this.started) return
    const target = this.snapshot.nextExpiryAt
    if (target === null) return
    const delay = Math.max(15, Math.min(target - now + 25, 60_000))
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined
      this.reevaluate(this.nowFn(), true)
    }, delay)
    this.expiryTimer.unref?.()
  }

  private ensureWatchers() {
    const candidateDirs = new Set<string>([
      this.signalsDir,
      dirname(this.signalsDir),
      dirname(this.expectedFile)
    ])
    for (const [dir, watcher] of this.watchers) {
      try {
        if (!statSync(dir).isDirectory()) {
          watcher.close()
          this.watchers.delete(dir)
        }
      } catch {
        try { watcher.close() } catch { /* ignore */ }
        this.watchers.delete(dir)
      }
    }
    for (const dir of candidateDirs) {
      if (this.watchers.has(dir)) continue
      try {
        if (!statSync(dir).isDirectory()) continue
        const watcher = watch(dir, () => this.scheduleRefresh())
        watcher.on('error', () => {
          try { watcher.close() } catch { /* ignore */ }
          this.watchers.delete(dir)
        })
        watcher.unref?.()
        this.watchers.set(dir, watcher)
      } catch {
        // Optional directory may not exist yet; poll & parent watcher will attach later.
      }
    }
  }

  private applySnapshot(next: SignalsSnapshot, now: number, emit: boolean): SignalsSnapshot {
    const sig = JSON.stringify(next)
    const changed = sig !== this.lastSig
    this.snapshot = next
    this.lastSig = sig
    if (this.started) this.scheduleExpiry(now)
    if (emit && changed) {
      this.onChange?.(next)
    }
    return next
  }
}
