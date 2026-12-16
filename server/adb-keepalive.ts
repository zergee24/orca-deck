import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

export type CommandResult = {
  code: number | string | null
  stdout: string
  stderr: string
}

export type BinaryProbeResult =
  | { status: 'found'; path: string }
  | { status: 'missing' }
  | { status: 'error'; path: string; code: string }

export type CheckExecutableFn = (path: string) => 'ok' | 'missing' | string
export type ExecFn = (file: string, args: string[], timeoutMs: number) => Promise<CommandResult>
export type ProbePortFn = (port: number, timeoutMs: number) => Promise<boolean>
export type ExistsFn = (path: string) => boolean
export type LogFn = (message: string) => void
export type NowFn = () => number

export interface AdbKeepaliveOptions {
  usbPort?: number
  intervalMs?: number
  commandTimeoutMs?: number
  startTimeoutMs?: number
  probeTimeoutMs?: number
  startRetryBaseMs?: number
  startRetryMaxMs?: number
  env?: NodeJS.ProcessEnv
  home?: string
  exec?: ExecFn
  probePort?: ProbePortFn
  exists?: ExistsFn
  checkExecutable?: CheckExecutableFn
  log?: LogFn
  now?: NowFn
}

const DEFAULT_INTERVAL_MS = 10_000
const DEFAULT_COMMAND_TIMEOUT_MS = 3_000
const DEFAULT_START_TIMEOUT_MS = 8_000
const DEFAULT_PROBE_TIMEOUT_MS = 350
const DEFAULT_START_RETRY_BASE_MS = 30_000
const DEFAULT_START_RETRY_MAX_MS = 300_000
const DEFAULT_ADB_PORT = 5037
const COMMON_ADB_PORTS = [5480, 5037]
const SAFE_SERIAL = /^[A-Za-z0-9._:-]+$/

type ServerInspection = {
  psOk: boolean
  psDetail: string
  psPorts: number[]
  listeningPorts: number[]
  configuredPort: number | null
  invalidConfiguredPort: string | null
}

function defaultExec(file: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  return new Promise(resolve => {
    execFile(file, args, { shell: false, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' || typeof error.code === 'string' ? error.code : null) : 0,
        stdout: stdout ?? '',
        stderr: stderr ?? ''
      })
    })
  })
}

function defaultProbePort(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

function defaultCheckExecutable(path: string): 'ok' | 'missing' | string {
  try {
    accessSync(path, constants.X_OK)
    return 'ok'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing'
    return code || 'UNKNOWN'
  }
}

function adaptExistsToCheck(exists: ExistsFn): CheckExecutableFn {
  return path => {
    try {
      return exists(path) ? 'ok' : 'missing'
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing'
      return code || 'UNKNOWN'
    }
  }
}

export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

export function getAdbBinaryCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string[] {
  const explicit = env.ORCA_DECK_ADB_PATH?.trim() || env.ORCA_DECK_ADB_BIN?.trim()
  if (explicit) return [explicit]

  const candidates: string[] = []
  const pathEnv = env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim()
    if (trimmed) candidates.push(join(trimmed, 'adb'))
  }

  for (const sdkVar of [env.ANDROID_HOME, env.ANDROID_SDK_ROOT]) {
    const sdkRoot = sdkVar?.trim()
    if (sdkRoot) candidates.push(join(sdkRoot, 'platform-tools', 'adb'))
  }

  candidates.push(
    join(home, 'Library/Android/sdk/platform-tools/adb'),
    join(home, 'Android/Sdk/platform-tools/adb'),
    '/opt/homebrew/bin/adb',
    '/usr/local/bin/adb',
    '/opt/homebrew/share/android-commandlinetools/platform-tools/adb',
    '/usr/local/share/android-commandlinetools/platform-tools/adb',
    '/usr/bin/adb'
  )

  const seen = new Set<string>()
  const unique: string[] = []
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    unique.push(candidate)
  }
  return unique
}

export function probeAdbBinary(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  checkExecutable: CheckExecutableFn = defaultCheckExecutable
): BinaryProbeResult {
  let firstError: { path: string; code: string } | null = null
  for (const candidate of getAdbBinaryCandidates(env, home)) {
    let outcome: 'ok' | 'missing' | string
    try {
      outcome = checkExecutable(candidate)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      outcome = code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : (code || 'UNKNOWN')
    }
    if (outcome === 'ok') return { status: 'found', path: candidate }
    if (outcome !== 'missing' && !firstError) {
      firstError = { path: candidate, code: outcome }
    }
  }
  if (firstError) return { status: 'error', path: firstError.path, code: firstError.code }
  return { status: 'missing' }
}

export function resolveAdbBinary(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  exists?: ExistsFn
): string | null {
  const check = exists ? adaptExistsToCheck(exists) : defaultCheckExecutable
  const result = probeAdbBinary(env, home, check)
  return result.status === 'found' ? result.path : null
}

export function parseAdbServerPortsFromPs(psOutput: string): number[] {
  const ports: number[] = []
  const seen = new Set<number>()
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    // Only match actual adb daemon / server processes, not arbitrary commands containing "adb"
    const match = line.match(/^(?:(?:\S*\/)|(?:\/(?:(?!\s-).)*\/))?adb\s+(.+)$/)
    if (!match) continue
    const args = match[1]
    if (!/\b(?:fork-server|nodaemon)\b/.test(args) || !/\bserver\b/.test(args)) continue

    let port = DEFAULT_ADB_PORT
    const listenMatch = args.match(/-L\s+tcp:(?:(?:localhost|127\.0\.0\.1|\[::1\]):)?(\d+)\b/)
    const portFlagMatch = args.match(/(?:^|\s)-P\s*(\d+)\b/)
    if (listenMatch) port = Number(listenMatch[1])
    else if (portFlagMatch) port = Number(portFlagMatch[1])

    if (isValidPort(port) && !seen.has(port)) {
      seen.add(port)
      ports.push(port)
    }
  }
  return ports
}

export function parsePhysicalDevices(devicesOutput: string, onlySerial?: string): string[] {
  const filter = onlySerial?.trim() || undefined
  const serials: string[] = []
  const seen = new Set<string>()
  for (const rawLine of devicesOutput.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const [serial, state] = parts
    if (state !== 'device') continue
    if (serial.startsWith('emulator-')) continue
    if (serial.startsWith('-') || !SAFE_SERIAL.test(serial)) continue
    if (filter && serial !== filter) continue
    if (!seen.has(serial)) {
      seen.add(serial)
      serials.push(serial)
    }
  }
  return serials
}

export function hasReverseMapping(reverseListOutput: string, usbPort: number): boolean {
  const spec = `tcp:${usbPort}`
  for (const rawLine of reverseListOutput.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    if (parts.length >= 3 && parts[1] === spec && parts[2] === spec) return true
  }
  return false
}

function dedupePorts(ports: (number | null | undefined)[]): number[] {
  const result: number[] = []
  const seen = new Set<number>()
  for (const port of ports) {
    if (typeof port !== 'number' || !isValidPort(port) || seen.has(port)) continue
    seen.add(port)
    result.push(port)
  }
  return result
}

export class AdbKeepalive {
  private readonly usbPort: number
  private readonly intervalMs: number
  private readonly commandTimeoutMs: number
  private readonly startTimeoutMs: number
  private readonly probeTimeoutMs: number
  private readonly startRetryBaseMs: number
  private readonly startRetryMaxMs: number
  private readonly env: NodeJS.ProcessEnv
  private readonly home: string
  private readonly exec: ExecFn
  private readonly probePort: ProbePortFn
  private readonly checkExecutable: CheckExecutableFn
  private readonly log: LogFn
  private readonly now: NowFn

  private timer?: ReturnType<typeof setInterval>
  private inFlight = false
  private stopped = false
  private lastResolvedAdbBin: string | null = null
  private binaryWarningKey: string | null = null
  private psWarningKey: string | null = null
  private configWarningKey: string | null = null
  private autoStartErrorKey: string | null = null
  private lastActivePort: number | null = null
  private consecutiveStartFailures = 0
  private nextStartAllowedAt = 0
  private knownDevices = new Set<string>()
  private activeState = new Map<string, string>()

  constructor(options: AdbKeepaliveOptions = {}) {
    this.usbPort = options.usbPort ?? 3722
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
    this.startTimeoutMs = options.startTimeoutMs ?? Math.max(this.commandTimeoutMs, DEFAULT_START_TIMEOUT_MS)
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    this.startRetryBaseMs = options.startRetryBaseMs ?? DEFAULT_START_RETRY_BASE_MS
    this.startRetryMaxMs = options.startRetryMaxMs ?? DEFAULT_START_RETRY_MAX_MS
    this.env = options.env ?? process.env
    this.home = options.home ?? homedir()
    this.exec = options.exec ?? defaultExec
    this.probePort = options.probePort ?? defaultProbePort
    this.checkExecutable = options.checkExecutable
      ?? (options.exists ? adaptExistsToCheck(options.exists) : defaultCheckExecutable)
    this.log = options.log ?? (message => console.log(message))
    this.now = options.now ?? (() => Date.now())
  }

  start() {
    if (this.timer) return
    this.stopped = false
    void this.tick()
    this.timer = setInterval(() => void this.tick(), this.intervalMs)
  }

  stop() {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  async discoverPorts(): Promise<number[]> {
    const inspection = await this.inspectServers()
    return inspection.listeningPorts
  }

  private async inspectServers(): Promise<ServerInspection> {
    const rawConfigured = this.env.ORCA_DECK_ADB_PORT?.trim()
    let configuredPort: number | null = null
    let invalidConfiguredPort: string | null = null
    if (rawConfigured) {
      const parsed = Number(rawConfigured)
      if (isValidPort(parsed)) configuredPort = parsed
      else invalidConfiguredPort = rawConfigured
    }

    if (invalidConfiguredPort !== null) {
      return {
        psOk: true,
        psDetail: '',
        psPorts: [],
        listeningPorts: [],
        configuredPort: null,
        invalidConfiguredPort
      }
    }

    if (configuredPort !== null && await this.probePort(configuredPort, this.probeTimeoutMs)) {
      return {
        psOk: true,
        psDetail: '',
        psPorts: [configuredPort],
        listeningPorts: [configuredPort],
        configuredPort,
        invalidConfiguredPort: null
      }
    }

    const ps = await this.exec('/bin/ps', ['-axo', 'args'], this.commandTimeoutMs)
    const psOk = ps.code === 0
    const psDetail = psOk ? '' : (ps.stderr.trim() || String(ps.code))
    const psPorts = psOk ? parseAdbServerPortsFromPs(ps.stdout) : []

    if (configuredPort !== null) {
      // Explicit port is not listening; check if another adb server owns USB before allowing auto-start.
      const otherCandidates = dedupePorts([...psPorts, this.lastActivePort, ...COMMON_ADB_PORTS])
        .filter(port => port !== configuredPort)
      const otherListening: number[] = []
      for (const port of otherCandidates) {
        if (await this.probePort(port, this.probeTimeoutMs)) otherListening.push(port)
      }
      const activePorts = dedupePorts([...psPorts, ...otherListening])
      return {
        psOk,
        psDetail,
        psPorts: activePorts,
        listeningPorts: [],
        configuredPort,
        invalidConfiguredPort: null
      }
    }

    const probeCandidates = psPorts.length > 0
      ? dedupePorts([this.lastActivePort && psPorts.includes(this.lastActivePort) ? this.lastActivePort : null, ...psPorts])
      : dedupePorts([this.lastActivePort, ...COMMON_ADB_PORTS])

    const listeningPorts: number[] = []
    for (const port of probeCandidates) {
      if (await this.probePort(port, this.probeTimeoutMs)) listeningPorts.push(port)
    }

    return {
      psOk,
      psDetail,
      psPorts,
      listeningPorts,
      configuredPort: null,
      invalidConfiguredPort: null
    }
  }

  private selectAutoStartPort(configuredPort: number | null): number {
    if (configuredPort !== null) return configuredPort
    if (this.lastActivePort !== null) return this.lastActivePort
    return DEFAULT_ADB_PORT
  }

  private resetAutoStartBackoff() {
    this.consecutiveStartFailures = 0
    this.nextStartAllowedAt = 0
    this.autoStartErrorKey = null
  }

  private recordAutoStartFailure(port: number, detail: string) {
    this.consecutiveStartFailures += 1
    const delayMs = Math.min(
      this.startRetryMaxMs,
      this.startRetryBaseMs * 2 ** (this.consecutiveStartFailures - 1)
    )
    this.nextStartAllowedAt = this.now() + delayMs
    const key = `start-failed:${port}:${detail}`
    if (this.autoStartErrorKey !== key) {
      this.autoStartErrorKey = key
      this.log(`[adb-keepalive] 自动拉起 adb server 失败 (${detail}，adb-port=${port})，${Math.round(delayMs / 1000)}s 后重试`)
    }
  }

  private async tryAutoStartServer(adbBin: string, configuredPort: number | null): Promise<number[] | null> {
    if (this.now() < this.nextStartAllowedAt) return null

    // Double-check no adb server started concurrently before spawning a single daemon.
    const recheck = await this.inspectServers()
    if (this.stopped) return null
    if (recheck.listeningPorts.length > 0) {
      this.resetAutoStartBackoff()
      return recheck.listeningPorts
    }
    if (!recheck.psOk || recheck.psPorts.length > 0) {
      return null
    }

    const targetPort = this.selectAutoStartPort(configuredPort)
    const startRes = await this.exec(adbBin, ['-P', String(targetPort), 'start-server'], this.startTimeoutMs)
    if (this.stopped) return null

    if (startRes.code !== 0) {
      const detail = startRes.stderr.trim() || startRes.stdout.trim() || String(startRes.code)
      this.recordAutoStartFailure(targetPort, detail)
      return null
    }

    const ready = await this.probePort(targetPort, this.probeTimeoutMs)
    if (!ready) {
      this.recordAutoStartFailure(targetPort, 'start-server 退出但端口未就绪')
      return null
    }

    this.resetAutoStartBackoff()
    this.lastActivePort = targetPort
    this.log(`[adb-keepalive] 未检测到活跃 adb server，已自动拉起单一守护进程 (adb-port=${targetPort})`)
    return [targetPort]
  }

  async tick(): Promise<void> {
    if (this.inFlight || this.stopped) return
    this.inFlight = true
    try {
      const binaryProbe = probeAdbBinary(this.env, this.home, this.checkExecutable)
      if (binaryProbe.status === 'error') {
        const key = `probe-error:${binaryProbe.code}:${binaryProbe.path}`
        if (this.binaryWarningKey !== key) {
          this.binaryWarningKey = key
          this.log(`[adb-keepalive] adb 可执行文件探测失败 (${binaryProbe.code}: ${binaryProbe.path})，稍后重试`)
        }
        return
      }
      if (binaryProbe.status === 'missing') {
        if (this.lastResolvedAdbBin) {
          const key = `temporarily-unavailable:${this.lastResolvedAdbBin}`
          if (this.binaryWarningKey !== key) {
            this.binaryWarningKey = key
            this.log(`[adb-keepalive] 已知 adb 路径暂时不可访问，等待恢复 (${this.lastResolvedAdbBin})`)
          }
        } else {
          const key = 'missing'
          if (this.binaryWarningKey !== key) {
            this.binaryWarningKey = key
            this.log('[adb-keepalive] 未找到 adb 可执行文件，跳过 USB reverse 自动保活')
          }
        }
        return
      }

      const adbBin = binaryProbe.path
      this.lastResolvedAdbBin = adbBin
      this.binaryWarningKey = null

      const inspection = await this.inspectServers()
      if (this.stopped) return

      if (inspection.invalidConfiguredPort !== null) {
        const key = `invalid-port:${inspection.invalidConfiguredPort}`
        if (this.configWarningKey !== key) {
          this.configWarningKey = key
          this.log(`[adb-keepalive] ORCA_DECK_ADB_PORT 配置非法 (${inspection.invalidConfiguredPort})，跳过 USB reverse 保活`)
        }
        this.markMissingDevices(new Set())
        return
      }
      this.configWarningKey = null

      if (inspection.psOk) {
        this.psWarningKey = null
      }

      let ports = inspection.listeningPorts
      if (ports.length > 0) {
        this.resetAutoStartBackoff()
      } else if (!inspection.psOk) {
        const key = `ps-error:${inspection.psDetail}`
        if (this.psWarningKey !== key) {
          this.psWarningKey = key
          this.log(`[adb-keepalive] 进程巡检失败 (${inspection.psDetail})，暂不自动拉起 adb server`)
        }
        this.markMissingDevices(new Set())
        return
      } else if (inspection.psPorts.length > 0) {
        // Active adb server exists (e.g. binding or running on another port); never spawn a competing daemon.
        this.markMissingDevices(new Set())
        return
      } else {
        const startedPorts = await this.tryAutoStartServer(adbBin, inspection.configuredPort)
        if (!startedPorts || startedPorts.length === 0) {
          this.markMissingDevices(new Set())
          return
        }
        ports = startedPorts
      }

      const targetSerial = this.env.ORCA_DECK_ADB_SERIAL?.trim() || undefined
      const portDevices: { port: number; serials: string[] }[] = []
      let firstResponsivePort: number | null = null
      for (const port of ports) {
        if (this.stopped) return
        const devicesRes = await this.exec(adbBin, ['-P', String(port), 'devices', '-l'], this.commandTimeoutMs)
        if (devicesRes.code !== 0) continue
        if (firstResponsivePort === null) firstResponsivePort = port
        const serials = parsePhysicalDevices(devicesRes.stdout, targetSerial)
        if (serials.length > 0) portDevices.push({ port, serials })
      }

      if (portDevices.length > 0) {
        this.lastActivePort = portDevices[0].port
      } else if (firstResponsivePort !== null) {
        this.lastActivePort = firstResponsivePort
      }

      const seenNow = new Set<string>()
      const handledSerials = new Set<string>()
      for (const { port, serials } of portDevices) {
        for (const serial of serials) {
          if (this.stopped || handledSerials.has(serial)) continue
          handledSerials.add(serial)
          seenNow.add(serial)
          await this.ensureReverse(adbBin, port, serial)
        }
      }

      this.markMissingDevices(seenNow)
    } finally {
      this.inFlight = false
    }
  }

  private async ensureReverse(adbBin: string, port: number, serial: string): Promise<void> {
    const listRes = await this.exec(adbBin, ['-P', String(port), '-s', serial, 'reverse', '--list'], this.commandTimeoutMs)
    if (listRes.code !== 0) {
      this.recordError(serial, port, `reverse --list 失败 (${listRes.stderr.trim() || String(listRes.code)})`)
      return
    }

    if (hasReverseMapping(listRes.stdout, this.usbPort)) {
      const stateKey = `synced:${port}`
      if (this.activeState.get(serial) !== stateKey) {
        const action = this.knownDevices.has(serial) ? '已恢复就绪' : '已就绪'
        this.log(`[adb-keepalive] USB reverse ${action} tcp:${this.usbPort} -> tcp:${this.usbPort} (device=${serial}, adb-port=${port})`)
        this.activeState.set(serial, stateKey)
      }
      this.knownDevices.add(serial)
      return
    }

    const spec = `tcp:${this.usbPort}`
    const addRes = await this.exec(adbBin, ['-P', String(port), '-s', serial, 'reverse', spec, spec], this.commandTimeoutMs)
    if (addRes.code === 0) {
      const action = this.knownDevices.has(serial) ? '已自动恢复' : '已自动建立'
      this.log(`[adb-keepalive] USB reverse ${action} ${spec} -> ${spec} (device=${serial}, adb-port=${port})`)
      this.knownDevices.add(serial)
      this.activeState.set(serial, `synced:${port}`)
    } else {
      this.recordError(serial, port, `reverse 建立失败 (${addRes.stderr.trim() || String(addRes.code)})`)
    }
  }

  private recordError(serial: string, port: number, detail: string) {
    const errorKey = `error:${port}:${detail}`
    if (this.activeState.get(serial) !== errorKey) {
      this.log(`[adb-keepalive] ${detail} (device=${serial}, adb-port=${port})`)
      this.activeState.set(serial, errorKey)
    }
  }

  private markMissingDevices(seenNow: Set<string>) {
    for (const [serial, state] of this.activeState.entries()) {
      if (!seenNow.has(serial)) {
        if (state.startsWith('synced:')) {
          this.log(`[adb-keepalive] 真机离线或连接中断，等待重连 (device=${serial})`)
        }
        this.activeState.delete(serial)
      }
    }
  }
}
