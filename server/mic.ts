import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { MicStatus } from '../shared/types.ts'
import type { WebSocketConnection } from './ws.ts'

const execFileAsync = promisify(execFile)

export type AudioDeviceInfo = {
  id: number
  uid: string
  name: string
  outputChannels: number
  inputChannels: number
  sampleRate: number
  isVirtual: boolean
}

export type MicBridgeOptions = {
  configDir: string
  rootDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  onStatusChange?: (status: MicStatus) => void
  probeCacheMs?: number
  heartbeatTimeoutMs?: number
  sinkExitTimeoutMs?: number
  log?: (line: string) => void
}

export type MicSocket = Pick<WebSocketConnection, 'setHandlers' | 'closed' | 'close' | 'sendJson'>

type MicSession = {
  id: number
  deviceId: string
  ws: MicSocket
  isValid: () => boolean
  configured: boolean
  configuring: boolean
  remote: boolean
  disposed: boolean
  sampleRate: number
  channels: 1 | 2
  child: ChildProcess | null
  stderrTail: string
  heartbeatTimer: NodeJS.Timeout | null
  exitPromise: Promise<void> | null
}

const DEFAULT_SAMPLE_RATE = 48_000
const DEFAULT_PROBE_CACHE_MS = 30_000
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000
const DEFAULT_SINK_EXIT_TIMEOUT_MS = 800
const LEVEL_BROADCAST_INTERVAL_MS = 250
const STDIN_HIGH_WATER_BYTES = 64 * 1024

export function selectVirtualMicDevice(
  devices: readonly AudioDeviceInfo[],
  preferredName?: string
): AudioDeviceInfo | null {
  const preferred = preferredName?.trim()
  if (preferred) {
    const eligible = devices.filter(d => d.outputChannels > 0)
    const exact = eligible.find(d => d.name === preferred)
    if (exact) return exact
    const lowered = preferred.toLowerCase()
    const ciExact = eligible.find(d => d.name.toLowerCase() === lowered)
    if (ciExact) return ciExact
    const contains = eligible.find(d => d.name.toLowerCase().includes(lowered))
    if (contains) return contains
    return null
  }

  // Default: strictly match BlackHole virtual duplex devices; never borrow unrelated meeting virtual devices.
  const virtualDuplex = devices.filter(d => d.isVirtual && d.outputChannels > 0 && d.inputChannels > 0)
  const exact2ch = virtualDuplex.find(d => d.name.toLowerCase() === 'blackhole 2ch')
  if (exact2ch) return exact2ch
  const contains2ch = virtualDuplex.find(d => d.name.toLowerCase().includes('blackhole 2ch'))
  if (contains2ch) return contains2ch
  const anyBlackHole = virtualDuplex.find(d => d.name.toLowerCase().includes('blackhole'))
  return anyBlackHole ?? null
}

export function computePcm16Level(buf: Buffer): number {
  const sampleCount = Math.floor(buf.length / 2)
  if (sampleCount <= 0) return 0
  let sumSq = 0
  for (let i = 0; i < sampleCount; i++) {
    const sample = buf.readInt16LE(i * 2) / 32768
    sumSq += sample * sample
  }
  const rms = Math.sqrt(sumSq / sampleCount)
  if (!Number.isFinite(rms) || rms <= 0.001) return 0
  // Gentle perceptual scaling so normal speech maps cleanly into 0.15..0.95
  return Math.min(1, Number((Math.pow(Math.min(1, rms * 3.2), 0.72)).toFixed(3)))
}

export class MicBridge {
  private readonly configDir: string
  private readonly rootDir: string
  private readonly env: NodeJS.ProcessEnv
  private readonly platform: NodeJS.Platform
  private readonly onStatusChange?: (status: MicStatus) => void
  private readonly probeCacheMs: number
  private readonly heartbeatTimeoutMs: number
  private readonly sinkExitTimeoutMs: number
  private readonly log: (line: string) => void

  private binaryPath: string | null = null
  private compileInFlight: Promise<string | null> | null = null
  private probeInFlight: Promise<MicStatus> | null = null
  private lastProbeAt = 0

  private available = false
  private active = false
  private deviceName: string | null = null
  private sampleRate = DEFAULT_SAMPLE_RATE
  private level = 0
  private error: string | null = null

  private draining: Promise<void> | null = null
  private nextSessionId = 1
  private readonly sessions = new Set<MicSession>()
  private activeSession: MicSession | null = null
  private lastBroadcastAt = 0
  private lastBroadcastSig = ''
  private stopped = false
  private readonly abortController = new AbortController()
  private autoProbe = false

  constructor(options: MicBridgeOptions) {
    this.configDir = resolve(options.configDir)
    this.rootDir = resolve(options.rootDir ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'))
    this.env = options.env ?? process.env
    this.platform = options.platform ?? process.platform
    this.onStatusChange = options.onStatusChange
    this.probeCacheMs = options.probeCacheMs ?? DEFAULT_PROBE_CACHE_MS
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    this.sinkExitTimeoutMs = options.sinkExitTimeoutMs ?? DEFAULT_SINK_EXIT_TIMEOUT_MS
    this.log = options.log ?? (() => {})
  }

  get supported(): boolean {
    return this.platform === 'darwin'
  }

  start() {
    this.autoProbe = true
    if (this.supported && !this.stopped) {
      void this.refreshDevices(false)
    }
  }

  maybeRefresh() {
    if (this.autoProbe && this.supported && !this.stopped) {
      void this.refreshDevices(false)
    }
  }

  status(): MicStatus {
    return {
      supported: this.supported,
      available: this.available,
      active: this.active,
      deviceName: this.deviceName,
      sampleRate: this.sampleRate,
      level: this.active ? this.level : 0,
      error: this.error
    }
  }

  private emitStatus(immediate: boolean) {
    if (!this.onStatusChange) return
    const current = this.status()
    const sig = JSON.stringify([
      current.supported,
      current.available,
      current.active,
      current.deviceName,
      current.sampleRate,
      current.error,
      Math.round(current.level * 20)
    ])
    const now = Date.now()
    if (!immediate) {
      if (sig === this.lastBroadcastSig) return
      if (now - this.lastBroadcastAt < LEVEL_BROADCAST_INTERVAL_MS) return
    } else if (sig === this.lastBroadcastSig) {
      return
    }
    this.lastBroadcastSig = sig
    this.lastBroadcastAt = now
    this.onStatusChange(current)
  }

  async ensureBinary(): Promise<string | null> {
    if (!this.supported) return null
    const override = this.env.ORCA_DECK_AUDIO_SINK_BIN?.trim()
    if (override) {
      const resolved = resolve(override)
      this.binaryPath = resolved
      return resolved
    }
    if (this.compileInFlight) return this.compileInFlight

    this.compileInFlight = (async () => {
      const sourcePath = join(this.rootDir, 'native', 'orca-deck-audio-sink.swift')
      const sourceContent = readFileSync(sourcePath)
      const sourceHash = createHash('sha256').update(sourceContent).digest('hex')

      const binDir = join(this.configDir, 'bin')
      const binPath = join(binDir, 'orca-deck-audio-sink')
      const hashPath = join(binDir, 'orca-deck-audio-sink.sha256')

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
      await execFileAsync(swiftc, ['-O', sourcePath, '-o', tmpPath], {
        timeout: 60_000,
        signal: this.abortController.signal
      })
      if (this.stopped) return null
      chmodSync(tmpPath, 0o700)
      renameSync(tmpPath, binPath)
      writeFileSync(hashPath, sourceHash + '\n', { mode: 0o600 })
      this.binaryPath = binPath
      return binPath
    })()

    try {
      return await this.compileInFlight
    } finally {
      this.compileInFlight = null
    }
  }

  async refreshDevices(force = false): Promise<MicStatus> {
    if (this.stopped || !this.supported) return this.status()
    const now = Date.now()
    if (!force && this.lastProbeAt > 0 && now - this.lastProbeAt < this.probeCacheMs) {
      return this.status()
    }
    if (this.probeInFlight) return this.probeInFlight

    this.probeInFlight = (async () => {
      try {
        const bin = await this.ensureBinary()
        if (!bin || this.stopped) return this.status()
        const { stdout } = await execFileAsync(bin, ['--list-devices'], {
          timeout: 5_000,
          signal: this.abortController.signal
        })
        if (this.stopped) return this.status()
        const parsed = JSON.parse(stdout)
        if (!Array.isArray(parsed)) throw new Error('Invalid device list output')
        const preferred = this.env.ORCA_DECK_MIC_DEVICE?.trim()
        const matched = selectVirtualMicDevice(parsed as AudioDeviceInfo[], preferred)
        this.lastProbeAt = Date.now()
        if (matched) {
          this.available = true
          this.deviceName = matched.name
          if (!this.active && Number.isFinite(matched.sampleRate) && matched.sampleRate >= 8000 && matched.sampleRate <= 96000) {
            this.sampleRate = Math.round(matched.sampleRate)
          }
          if (!this.active) this.error = null
        } else {
          this.available = false
          this.deviceName = null
          if (!this.active) this.error = null
        }
      } catch (err) {
        if (this.stopped) return this.status()
        this.lastProbeAt = Date.now()
        this.available = false
        this.deviceName = null
        const detail = err instanceof Error ? err.message : String(err)
        this.log(`ORCA DECK mic probe failed: ${detail}`)
        if (!this.active) this.error = '原生音频桥接初始化失败，请检查 macOS 命令行工具'
      }
      this.emitStatus(true)
      return this.status()
    })()

    try {
      return await this.probeInFlight
    } finally {
      this.probeInFlight = null
    }
  }

  attachSession(ws: MicSocket, deviceId: string, isValid: () => boolean, remote = false) {
    if (this.stopped) {
      ws.close(1001, 'Server shutting down')
      return
    }

    const session: MicSession = {
      id: this.nextSessionId++,
      deviceId,
      ws,
      isValid,
      remote,
      configured: false,
      configuring: false,
      disposed: false,
      sampleRate: DEFAULT_SAMPLE_RATE,
      channels: 1,
      child: null,
      stderrTail: '',
      heartbeatTimer: null,
      exitPromise: null
    }
    this.sessions.add(session)

    const bumpHeartbeat = () => {
      if (session.disposed) return
      if (session.heartbeatTimer) clearTimeout(session.heartbeatTimer)
      session.heartbeatTimer = setTimeout(() => {
        void this.teardownSession(session, 1001, 'heartbeat timeout')
      }, this.heartbeatTimeoutMs)
      session.heartbeatTimer.unref()
    }
    bumpHeartbeat()

    ws.setHandlers({
      onText: text => {
        bumpHeartbeat()
        if (!session.isValid()) {
          void this.teardownSession(session, 4001, 'revoked')
          return
        }
        let msg: Record<string, unknown>
        try {
          const parsed = JSON.parse(text)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object expected')
          msg = parsed as Record<string, unknown>
        } catch {
          ws.sendJson({ type: 'error', code: 'invalid_message', message: '无效的控制消息格式' })
          void this.teardownSession(session, 1008, 'invalid message')
          return
        }

        if (msg.type === 'ping') {
          ws.sendJson({ type: 'pong' })
          return
        }
        if (msg.type === 'stop') {
          void this.teardownSession(session, 1000, 'stopped')
          return
        }
        if (msg.type === 'config') {
          if (session.configured || session.configuring) return
          void this.configureSession(session, msg, bumpHeartbeat)
          return
        }
        ws.sendJson({ type: 'error', code: 'unknown_message', message: '不支持的控制消息类型' })
      },
      onBinary: pcm => {
        bumpHeartbeat()
        if (!session.isValid()) {
          void this.teardownSession(session, 4001, 'revoked')
          return
        }
        if (session.disposed || this.activeSession !== session || !session.child?.stdin) return
        if (pcm.length < 2) return
        const aligned = (pcm.length & 1) === 0 ? pcm : pcm.subarray(0, pcm.length - 1)
        const stdin = session.child.stdin
        if (stdin.writable && !stdin.destroyed && stdin.writableLength < STDIN_HIGH_WATER_BYTES) {
          stdin.write(aligned)
        }
        const instant = computePcm16Level(aligned)
        this.level = Number((this.level * 0.55 + instant * 0.45).toFixed(3))
        this.emitStatus(false)
      },
      onPing: () => bumpHeartbeat(),
      onPong: () => bumpHeartbeat(),
      onClose: () => {
        void this.teardownSession(session)
      },
      onError: () => {
        void this.teardownSession(session)
      }
    })
  }

  private async configureSession(
    session: MicSession,
    msg: Record<string, unknown>,
    bumpHeartbeat: () => void
  ) {
    session.configuring = true
    try {
      const sampleRate = msg.sampleRate
      const channels = msg.channels
      if (
        typeof sampleRate !== 'number'
        || !Number.isInteger(sampleRate)
        || sampleRate < 8000
        || sampleRate > 96000
        || (channels !== 1 && channels !== 2)
      ) {
        session.ws.sendJson({
          type: 'error',
          code: 'invalid_config',
          message: '音频参数无效（采样率需 8000–96000Hz，声道需 1 或 2）'
        })
        await this.teardownSession(session, 1008, 'invalid config')
        return
      }

      if (!this.supported) {
        session.ws.sendJson({
          type: 'error',
          code: 'unsupported_platform',
          message: '当前服务端平台不支持 CoreAudio 虚拟麦克风'
        })
        await this.teardownSession(session, 4002, 'unsupported')
        return
      }

      await this.refreshDevices(true)
      bumpHeartbeat()

      if (session.disposed || this.stopped || session.ws.closed || !session.isValid()) {
        await this.teardownSession(session)
        return
      }

      if (!this.available || !this.deviceName || !this.binaryPath) {
        const preferred = this.env.ORCA_DECK_MIC_DEVICE?.trim()
        const targetLabel = preferred || 'BlackHole 2ch'
        session.ws.sendJson({
          type: 'error',
          code: 'no_virtual_device',
          message: `未检测到 ${targetLabel} 虚拟麦克风，请先在 Mac 安装`
        })
        await this.teardownSession(session, 4003, 'no_virtual_device')
        return
      }

      // A stop can arrive before the previous sink has actually exited.
      while (this.draining) await this.draining
      if (session.disposed || this.stopped || session.ws.closed || !session.isValid()) {
        await this.teardownSession(session)
        return
      }
      if (session.remote && this.activeSession && this.activeSession !== session) {
        session.ws.sendJson({ type: 'error', code: 'busy', message: '麦克风正在其他设备上使用' })
        await this.teardownSession(session, 1008, 'busy')
        return
      }
      while (this.activeSession && this.activeSession !== session && !session.disposed) {
        await this.teardownSession(this.activeSession, 4000, 'replaced')
      }

      if (session.disposed || this.stopped || session.ws.closed || !session.isValid()) {
        await this.teardownSession(session)
        return
      }

      const targetDevice = this.deviceName
      const child = spawn(
        this.binaryPath,
        ['--device', targetDevice, '--sample-rate', String(sampleRate), '--channels', String(channels)],
        { stdio: ['pipe', 'ignore', 'pipe'] }
      )

      session.child = child
      session.sampleRate = sampleRate
      session.channels = channels
      session.configured = true
      session.exitPromise = new Promise<void>(resolveExit => {
        let resolved = false
        const done = () => {
          if (resolved) return
          resolved = true
          resolveExit()
        }
        child.once('exit', (code, signal) => {
          done()
          if (!session.disposed && this.activeSession === session) {
            this.error = 'Mac 音频桥接进程已意外退出'
            session.ws.sendJson({
              type: 'error',
              code: 'sink_exited',
              message: `Mac 音频桥接进程已退出（code=${code ?? 'null'}, signal=${signal ?? 'none'}）`
            })
            void this.teardownSession(session, 1011, 'sink exited')
          }
        })
        child.once('error', err => {
          done()
          if (!session.disposed) {
            this.error = '无法启动 Mac 音频桥接进程'
            this.log(`ORCA DECK audio sink error: ${err.message}`)
            session.ws.sendJson({
              type: 'error',
              code: 'sink_spawn_failed',
              message: '无法启动 Mac 音频桥接进程'
            })
            void this.teardownSession(session, 1011, 'spawn failed')
          }
        })
      })

      child.stdin?.on('error', () => {
        // Ignore EPIPE when the child exits before stdin drains.
      })
      child.stderr?.on('data', chunk => {
        session.stderrTail = (session.stderrTail + chunk.toString('utf8')).slice(-512)
      })

      this.activeSession = session
      this.active = true
      this.sampleRate = sampleRate
      this.level = 0
      this.error = null
      this.emitStatus(true)

      session.ws.sendJson({
        type: 'ready',
        deviceName: targetDevice,
        sampleRate,
        channels
      })
    } finally {
      session.configuring = false
    }
  }

  private async teardownSession(session: MicSession, closeCode?: number, closeReason?: string) {
    if (session.disposed) {
      await session.exitPromise
      return
    }
    session.disposed = true
    if (session.heartbeatTimer) {
      clearTimeout(session.heartbeatTimer)
      session.heartbeatTimer = null
    }
    this.sessions.delete(session)

    if (this.activeSession === session) {
      this.activeSession = null
      this.active = false
      this.level = 0
      this.emitStatus(true)
    }

    if (!session.ws.closed) {
      if (closeCode !== undefined) session.ws.close(closeCode, closeReason ?? '')
      else session.ws.close(1000, '')
    }

    const child = session.child
    session.child = null
    if (child) {
      const exit = this.terminateChild(child, session.exitPromise)
      this.draining = exit
      try { await exit } finally { if (this.draining === exit) this.draining = null }
    }
  }

  private async terminateChild(child: ChildProcess, exitPromise: Promise<void> | null) {
    if (child.exitCode !== null || child.signalCode !== null) {
      await exitPromise
      return
    }

    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end()
      }
    } catch {
      // Ignore stdin close errors.
    }

    const waitExit = exitPromise ?? new Promise<void>(resolveExit => {
      child.once('exit', () => resolveExit())
      child.once('error', () => resolveExit())
    })

    let sigtermTimer: NodeJS.Timeout | null = null
    let sigkillTimer: NodeJS.Timeout | null = null

    sigtermTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM') } catch { /* already exited */ }
      }
      sigkillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL') } catch { /* already exited */ }
        }
      }, this.sinkExitTimeoutMs)
      sigkillTimer.unref()
    }, this.sinkExitTimeoutMs)
    sigtermTimer.unref()

    try {
      await waitExit
    } finally {
      if (sigtermTimer) clearTimeout(sigtermTimer)
      if (sigkillTimer) clearTimeout(sigkillTimer)
    }
  }

  disconnectDevice(deviceId: string) {
    for (const session of [...this.sessions]) {
      if (session.deviceId === deviceId) {
        void this.teardownSession(session, 4001, 'revoked')
      }
    }
  }

  async stop() {
    this.stopped = true
    this.abortController.abort()
    const teardowns = [...this.sessions].map(session => this.teardownSession(session, 1001, 'shutdown'))
    await Promise.all([
      ...teardowns,
      this.draining,
      this.probeInFlight?.catch(() => {}),
      this.compileInFlight?.catch(() => {})
    ])
    this.active = false
    this.level = 0
  }
}
