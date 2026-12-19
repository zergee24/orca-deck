export type MicClientPhase = 'off' | 'connecting' | 'on' | 'reconnecting' | 'error'

export type MicClientSnapshot = {
  phase: MicClientPhase
  deviceName: string | null
  sampleRate: number | null
  error: string | null
  code: string | null
}

export type CaptureSocket = {
  readonly readyState: number
  readonly bufferedAmount: number
  send(data: string | ArrayBuffer): void
  close(code?: number, reason?: string): void
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onerror: ((event: Event) => void) | null
  onclose: ((event: CloseEvent) => void) | null
}

export type MicClientCallbacks = {
  openMic?: () => CaptureSocket
  onState: (state: MicClientSnapshot) => void
  onLevel: (level: number) => void
}

const WORKLET_NAME = 'orca-mic-capture'

const WORKLET_SOURCE = `
class OrcaMicCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const targetFrames = (options && options.processorOptions && options.processorOptions.frameSize) || 960;
    this.frameSize = Math.max(256, Math.min(4096, Math.round(targetFrames)));
    this.chunk = new Int16Array(this.frameSize);
    this.offset = 0;
    this.sumSq = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];
    for (let i = 0; i < channel.length; i++) {
      const clamped = Math.max(-1, Math.min(1, channel[i]));
      this.sumSq += clamped * clamped;
      this.chunk[this.offset++] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      if (this.offset >= this.frameSize) {
        const ab = new ArrayBuffer(this.frameSize * 2);
        const view = new DataView(ab);
        for (let j = 0; j < this.frameSize; j++) {
          view.setInt16(j * 2, this.chunk[j], true);
        }
        const rms = Math.sqrt(this.sumSq / this.frameSize);
        const level = rms <= 0.001 ? 0 : Math.min(1, Math.pow(Math.min(1, rms * 3.2), 0.72));
        this.port.postMessage({ pcm: ab, level }, [ab]);
        this.offset = 0;
        this.sumSq = 0;
      }
    }
    return true;
  }
}
registerProcessor('${WORKLET_NAME}', OrcaMicCaptureProcessor);
`

export function mapMicMediaError(error: unknown): { code: string; message: string } {
  const name = typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return { code: 'permission_denied', message: '请在平板浏览器允许麦克风权限后再试' }
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return { code: 'device_not_found', message: '未检测到平板麦克风设备' }
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return { code: 'device_busy', message: '平板麦克风正被其他应用占用，请关闭后重试' }
  }
  return { code: 'capture_failed', message: '无法启动平板麦克风采集，请检查浏览器权限' }
}

export function mapMicServerError(code: string | null | undefined, fallback?: string): string {
  switch (code) {
    case 'no_virtual_device':
      return 'Mac 端尚未安装 BlackHole 2ch 虚拟麦克风，请先在 Mac 运行 npm run setup:mic 安装'
    case 'unsupported_platform':
      return '当前 Mac 服务端平台不支持 CoreAudio 虚拟麦克风'
    case 'replaced':
      return '麦克风已被另一台设备接管'
    case 'revoked':
      return '当前设备配对已撤销，请重新配对'
    default:
      return fallback || '麦克风连接异常，请稍后重试'
  }
}

function encodeFloat32ToLeInt16(input: Float32Array): { pcm: ArrayBuffer; level: number } {
  const ab = new ArrayBuffer(input.length * 2)
  const view = new DataView(ab)
  let sumSq = 0
  for (let i = 0; i < input.length; i++) {
    const clamped = Math.max(-1, Math.min(1, input[i]))
    sumSq += clamped * clamped
    const sample = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767)
    view.setInt16(i * 2, sample, true)
  }
  const rms = Math.sqrt(sumSq / Math.max(1, input.length))
  const level = rms <= 0.001 ? 0 : Math.min(1, Math.pow(Math.min(1, rms * 3.2), 0.72))
  return { pcm: ab, level }
}

const TERMINAL_CLOSE_CODES = new Set([1008, 4000, 4001, 4002, 4003])
const MAX_RECONNECT_ATTEMPTS = 6
const LEVEL_THROTTLE_MS = 33
const PING_INTERVAL_MS = 4000

export class RemoteMicClient {
  private readonly callbacks: MicClientCallbacks
  private desiredOn = false
  private state: MicClientSnapshot = {
    phase: 'off',
    deviceName: null,
    sampleRate: null,
    error: null,
    code: null
  }
  private stream: MediaStream | null = null
  private audioCtx: AudioContext | null = null
  private sourceNode: MediaStreamAudioSourceNode | null = null
  private captureNode: AudioNode | null = null
  private silentGain: GainNode | null = null
  private generation = 0
  private ws: CaptureSocket | null = null
  private wsReady = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private reconnectAttempt = 0
  private smoothLevel = 0
  private lastLevelEmitAt = 0
  private disposed = false

  constructor(callbacks: MicClientCallbacks) {
    this.callbacks = callbacks
  }

  get active(): boolean {
    return this.desiredOn
  }

  private emitState(patch: Partial<MicClientSnapshot>) {
    this.state = { ...this.state, ...patch }
    if (!this.disposed) this.callbacks.onState(this.state)
  }

  private emitLevel(rawLevel: number, force = false) {
    const now = performance.now()
    const coeff = rawLevel > this.smoothLevel ? 0.58 : 0.24
    this.smoothLevel = rawLevel === 0 && force ? 0 : this.smoothLevel + (rawLevel - this.smoothLevel) * coeff
    if (this.smoothLevel < 0.005) this.smoothLevel = 0
    if (force || now - this.lastLevelEmitAt >= LEVEL_THROTTLE_MS) {
      this.lastLevelEmitAt = now
      if (!this.disposed) this.callbacks.onLevel(Number(this.smoothLevel.toFixed(3)))
    }
  }

  async toggle(): Promise<void> {
    if (this.desiredOn) {
      this.stop()
      return
    }
    await this.start()
  }

  async start(): Promise<void> {
    if (this.desiredOn || this.disposed) return
    if (!window.isSecureContext) {
      this.emitState({
        phase: 'error',
        error: '麦克风需要安全上下文，请通过 localhost 或 HTTPS 访问',
        code: 'insecure_context'
      })
      return
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      this.emitState({
        phase: 'error',
        error: '当前浏览器不支持麦克风采集',
        code: 'unsupported_browser'
      })
      return
    }

    const generation = ++this.generation
    this.desiredOn = true
    this.reconnectAttempt = 0
    this.emitState({ phase: 'connecting', error: null, code: null })

    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: { ideal: 48000 }
        }
      })
    } catch (error) {
      if (!this.desiredOn || generation !== this.generation) return
      const mapped = mapMicMediaError(error)
      this.desiredOn = false
      this.emitState({ phase: 'error', error: mapped.message, code: mapped.code })
      return
    }

    if (!this.desiredOn || this.disposed || generation !== this.generation) {
      for (const track of stream.getTracks()) track.stop()
      return
    }

    this.stream = stream
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (stream !== this.stream || !this.desiredOn) return
        this.teardownAll('error', '平板麦克风已被系统中断', 'track_ended')
      }, { once: true })
    }

    try {
      await this.setupAudioGraph(stream)
    } catch {
      if (generation !== this.generation) return
      this.teardownAll('error', '音频采集初始化失败，请刷新页面后重试', 'audio_graph_failed')
      return
    }

    if (generation !== this.generation) return
    if (!this.desiredOn || this.disposed) {
      this.teardownAll('off', null, null)
      return
    }

    this.openSocket()
  }

  private async setupAudioGraph(stream: MediaStream): Promise<void> {
    const AudioCtxCtor = window.AudioContext
      ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtxCtor) throw new Error('AudioContext unavailable')

    let ctx: AudioContext
    try {
      ctx = new AudioCtxCtor({ sampleRate: 48000, latencyHint: 'interactive' })
    } catch {
      ctx = new AudioCtxCtor()
    }
    this.audioCtx = ctx
    if (ctx.state === 'suspended') {
      await ctx.resume()
    }

    if (this.audioCtx !== ctx) return
    const source = ctx.createMediaStreamSource(stream)
    const silentGain = ctx.createGain()
    silentGain.gain.value = 0

    let captureNode: AudioNode | null = null
    const targetFrameSize = Math.max(256, Math.round(ctx.sampleRate * 0.02))

    if (typeof AudioWorkletNode !== 'undefined' && ctx.audioWorklet) {
      let blobUrl: string | null = null
      try {
        const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' })
        blobUrl = URL.createObjectURL(blob)
        await ctx.audioWorklet.addModule(blobUrl)
        if (this.audioCtx !== ctx) return
        const worklet = new AudioWorkletNode(ctx, WORKLET_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          processorOptions: { frameSize: targetFrameSize }
        })
        worklet.port.onmessage = event => {
          const payload = event.data as { pcm?: ArrayBuffer; level?: number } | null
          if (this.audioCtx !== ctx || !payload?.pcm) return
          this.handleAudioChunk(payload.pcm, typeof payload.level === 'number' ? payload.level : 0)
        }
        captureNode = worklet
      } catch {
        captureNode = null
      } finally {
        if (blobUrl) URL.revokeObjectURL(blobUrl)
      }
    }

    if (this.audioCtx !== ctx) return
    if (!captureNode) {
      // Fallback for older Android WebViews without AudioWorklet support
      const processor = ctx.createScriptProcessor(1024, 1, 1)
      processor.onaudioprocess = event => {
        if (!this.desiredOn) return
        const input = event.inputBuffer.getChannelData(0)
        const { pcm, level } = encodeFloat32ToLeInt16(input)
        this.handleAudioChunk(pcm, level)
      }
      captureNode = processor
    }

    source.connect(captureNode)
    captureNode.connect(silentGain)
    silentGain.connect(ctx.destination)

    this.sourceNode = source
    this.captureNode = captureNode
    this.silentGain = silentGain
  }

  private handleAudioChunk(pcm: ArrayBuffer, level: number) {
    if (!this.desiredOn || this.disposed) return
    this.emitLevel(level)
    if (this.wsReady && this.ws && this.ws.readyState === WebSocket.OPEN) {
      // Drop frames if socket send buffer backs up to keep voice latency low
      if (this.ws.bufferedAmount < 64 * 1024) {
        this.ws.send(pcm)
      }
    }
  }

  private openSocket() {
    this.closeSocketOnly()
    if (!this.desiredOn || this.disposed || !this.audioCtx) return

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${protocol}//${location.host}/api/mic/stream`
    const ws: CaptureSocket = this.callbacks.openMic?.() ?? new WebSocket(url)
    this.ws = ws
    this.wsReady = false

    let serverErrorHandled = false

    ws.onopen = () => {
      if (this.ws !== ws || !this.desiredOn) {
        ws.close(1000, 'cancelled')
        return
      }
      const rate = Math.min(96000, Math.max(8000, Math.round(this.audioCtx?.sampleRate ?? 48000)))
      ws.send(JSON.stringify({ type: 'config', sampleRate: rate, channels: 1 }))
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }))
        }
      }, PING_INTERVAL_MS)
    }

    ws.onmessage = event => {
      if (this.ws !== ws || typeof event.data !== 'string') return
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>
      } catch {
        return
      }
      if (msg.type === 'ready') {
        this.wsReady = true
        this.reconnectAttempt = 0
        this.emitState({
          phase: 'on',
          deviceName: typeof msg.deviceName === 'string' ? msg.deviceName : null,
          sampleRate: typeof msg.sampleRate === 'number' ? msg.sampleRate : null,
          error: null,
          code: null
        })
      } else if (msg.type === 'error') {
        serverErrorHandled = true
        const code = typeof msg.code === 'string' ? msg.code : 'server_error'
        const message = mapMicServerError(code, typeof msg.message === 'string' ? msg.message : undefined)
        this.teardownAll('error', message, code)
      }
    }

    ws.onclose = event => {
      if (this.ws !== ws) return
      this.ws = null
      this.wsReady = false
      if (this.pingTimer) {
        clearInterval(this.pingTimer)
        this.pingTimer = null
      }
      if (!this.desiredOn || serverErrorHandled || this.disposed) return

      if (this.callbacks.openMic || TERMINAL_CLOSE_CODES.has(event.code)) {
        const code = event.code === 4000 ? 'replaced'
          : event.code === 4001 ? 'revoked'
          : event.code === 4002 ? 'unsupported_platform'
          : event.code === 4003 ? 'no_virtual_device'
          : 'closed'
        this.teardownAll('error', mapMicServerError(code), code)
        return
      }

      const trackLive = Boolean(this.stream?.getAudioTracks().some(track => track.readyState === 'live'))
      if (trackLive && this.reconnectAttempt < MAX_RECONNECT_ATTEMPTS) {
        const delay = Math.min(8000, 1000 * Math.pow(2, this.reconnectAttempt))
        this.reconnectAttempt++
        this.emitState({ phase: 'reconnecting', error: null, code: null })
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null
          this.openSocket()
        }, delay)
      } else {
        this.teardownAll('error', 'Mac 麦克风通道连接已断开，请点击重试', 'disconnected')
      }
    }

    ws.onerror = () => {
      // onclose will handle cleanup or retry
    }
  }

  private closeSocketOnly() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    const ws = this.ws
    this.ws = null
    this.wsReady = false
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'stop' }))
        }
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, 'user_stop')
        }
      } catch {
        // Ignore close errors.
      }
    }
  }

  private teardownAll(nextPhase: MicClientPhase, error: string | null, code: string | null) {
    this.generation++
    this.desiredOn = false
    this.closeSocketOnly()

    try { this.sourceNode?.disconnect() } catch { /* ignore */ }
    try { this.captureNode?.disconnect() } catch { /* ignore */ }
    try { this.silentGain?.disconnect() } catch { /* ignore */ }
    if (this.captureNode && 'onaudioprocess' in this.captureNode) {
      (this.captureNode as ScriptProcessorNode).onaudioprocess = null
    }
    this.sourceNode = null
    this.captureNode = null
    this.silentGain = null

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try { track.stop() } catch { /* ignore */ }
      }
      this.stream = null
    }

    if (this.audioCtx) {
      const ctx = this.audioCtx
      this.audioCtx = null
      void ctx.close().catch(() => {})
    }

    this.emitLevel(0, true)
    this.emitState({
      phase: nextPhase,
      deviceName: nextPhase === 'on' ? this.state.deviceName : null,
      sampleRate: nextPhase === 'on' ? this.state.sampleRate : null,
      error,
      code
    })
  }

  stop() {
    this.teardownAll('off', null, null)
  }

  dispose() {
    this.disposed = true
    this.teardownAll('off', null, null)
  }
}
