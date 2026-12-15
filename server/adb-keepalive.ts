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

export type ExecFn = (file: string, args: string[], timeoutMs: number) => Promise<CommandResult>
export type ProbePortFn = (port: number, timeoutMs: number) => Promise<boolean>
export type ExistsFn = (path: string) => boolean
export type LogFn = (message: string) => void

export interface AdbKeepaliveOptions {
  usbPort?: number
  intervalMs?: number
  commandTimeoutMs?: number
  probeTimeoutMs?: number
  env?: NodeJS.ProcessEnv
  home?: string
  exec?: ExecFn
  probePort?: ProbePortFn
  exists?: ExistsFn
  log?: LogFn
}

const DEFAULT_INTERVAL_MS = 10_000
const DEFAULT_COMMAND_TIMEOUT_MS = 3_000
const DEFAULT_PROBE_TIMEOUT_MS = 350
const COMMON_ADB_PORTS = [5480, 5037]
const SAFE_SERIAL = /^[A-Za-z0-9._:-]+$/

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

function defaultExists(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

export function resolveAdbBinary(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  exists: ExistsFn = defaultExists
): string | null {
  const explicit = env.ORCA_DECK_ADB_BIN?.trim()
  if (explicit) return exists(explicit) ? explicit : null

  const candidates: string[] = []
  const pathEnv = env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim()
    if (trimmed) candidates.push(join(trimmed, 'adb'))
  }
  candidates.push(
    join(home, 'Library/Android/sdk/platform-tools/adb'),
    '/opt/homebrew/bin/adb',
    '/usr/local/bin/adb'
  )

  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (exists(candidate)) return candidate
  }
  return null
}

export function parseAdbServerPortsFromPs(psOutput: string): number[] {
  const ports: number[] = []
  const seen = new Set<number>()
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    // Only match actual adb daemon / server processes, not arbitrary commands containing "adb"
    const match = line.match(/^(?:\S*\/)?adb\s+(.+)$/)
    if (!match) continue
    const args = match[1]
    if (!/\b(?:fork-server|nodaemon)\b/.test(args) || !/\bserver\b/.test(args)) continue

    let port = 5037
    const listenMatch = args.match(/-L\s+tcp:(?:(?:localhost|127\.0\.0\.1):)?(\d+)\b/)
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

export class AdbKeepalive {
  private readonly usbPort: number
  private readonly intervalMs: number
  private readonly commandTimeoutMs: number
  private readonly probeTimeoutMs: number
  private readonly env: NodeJS.ProcessEnv
  private readonly home: string
  private readonly exec: ExecFn
  private readonly probePort: ProbePortFn
  private readonly exists: ExistsFn
  private readonly log: LogFn

  private timer?: ReturnType<typeof setInterval>
  private inFlight = false
  private stopped = false
  private noAdbLogged = false
  private knownDevices = new Set<string>()
  private activeState = new Map<string, string>()

  constructor(options: AdbKeepaliveOptions = {}) {
    this.usbPort = options.usbPort ?? 3722
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    this.env = options.env ?? process.env
    this.home = options.home ?? homedir()
    this.exec = options.exec ?? defaultExec
    this.probePort = options.probePort ?? defaultProbePort
    this.exists = options.exists ?? defaultExists
    this.log = options.log ?? (message => console.log(message))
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
    const configured = this.env.ORCA_DECK_ADB_PORT?.trim()
    if (configured) {
      const port = Number(configured)
      if (!isValidPort(port)) return []
      // Only query the configured port if it is listening or no other adb server is running.
      if (await this.probePort(port, this.probeTimeoutMs)) return [port]
      const ps = await this.exec('/bin/ps', ['-axo', 'args'], this.commandTimeoutMs)
      const running = ps.code === 0 ? parseAdbServerPortsFromPs(ps.stdout) : []
      return running.length === 0 ? [port] : []
    }

    const ps = await this.exec('/bin/ps', ['-axo', 'args'], this.commandTimeoutMs)
    const psPorts = ps.code === 0 ? parseAdbServerPortsFromPs(ps.stdout) : []
    const candidates = psPorts.length > 0 ? psPorts : COMMON_ADB_PORTS
    const listening: number[] = []
    for (const port of candidates) {
      if (await this.probePort(port, this.probeTimeoutMs)) listening.push(port)
    }
    return listening
  }

  async tick(): Promise<void> {
    if (this.inFlight || this.stopped) return
    this.inFlight = true
    try {
      const adbBin = resolveAdbBinary(this.env, this.home, this.exists)
      if (!adbBin) {
        if (!this.noAdbLogged) {
          this.noAdbLogged = true
          this.log('[adb-keepalive] 未找到 adb 可执行文件，跳过 USB reverse 自动保活')
        }
        return
      }
      this.noAdbLogged = false

      const ports = await this.discoverPorts()
      if (!ports.length) {
        this.markMissingDevices(new Set())
        return
      }

      const targetSerial = this.env.ORCA_DECK_ADB_SERIAL?.trim() || undefined
      const portDevices: { port: number; serials: string[] }[] = []
      for (const port of ports) {
        if (this.stopped) return
        const devicesRes = await this.exec(adbBin, ['-P', String(port), 'devices', '-l'], this.commandTimeoutMs)
        if (devicesRes.code !== 0) continue
        const serials = parsePhysicalDevices(devicesRes.stdout, targetSerial)
        if (serials.length > 0) portDevices.push({ port, serials })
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
