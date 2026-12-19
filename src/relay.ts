import { channel, clientProof, decode, derive, encode, ephemeral, hello, hostProof, importKeys, nonce, sign, type Device, type Pair } from '../shared/relay.ts'
import type { Snapshot, Telemetry } from '../shared/types.ts'
import type { CaptureSocket } from './mic.ts'

export const remote = document.documentElement.dataset.channel === 'relay'
export const phone = () => remote && matchMedia('(max-width: 760px)').matches
export function localJump(url?: string) {
  if (!phone()) return
  if (url && /^https:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer')
  else if (!url || /^orca:\/\//i.test(url)) window.open('orca://', '_self', 'noopener,noreferrer')
}

let fragment = remote ? location.hash.slice(1) : ''
if (fragment) history.replaceState(null, '', '/')

function storage(action: 'get' | 'save' | 'clear', device?: Device): Promise<Device | undefined> {
  return new Promise((resolve, reject) => {
    const db = indexedDB.open('orca-deck-relay', 1)
    db.onupgradeneeded = () => db.result.createObjectStore('devices')
    db.onerror = () => reject(db.error)
    db.onsuccess = () => {
      const tx = db.result.transaction('devices', 'readwrite')
      const store = tx.objectStore('devices')
      const read = store.get('current')
      read.onsuccess = () => {
        if (action === 'save') store.put(device, 'current')
        if (action === 'clear' && read.result?.deviceId === device?.deviceId) store.delete('current')
      }
      tx.onabort = () => reject(tx.error)
      tx.oncomplete = () => resolve(read.result)
      db.result.close()
    }
  })
}

type Response = { status: number; data: any }
type Events = {
  snapshot: (s: Snapshot) => void
  telemetry: (data: Telemetry) => void
  touch: () => void
  state: (state: string, reset?: boolean) => void
}
export class RelayTransport {
  private device?: Device
  private pair?: Pair
  private socket?: WebSocket
  private tunnel?: ReturnType<typeof channel>
  private events?: Events
  private timer?: ReturnType<typeof setTimeout>
  private deadline?: ReturnType<typeof setTimeout>
  private attempt = 0
  private counter = 0
  private requests = new Map<number, (response?: Response) => void>()
  private capture?: { id: string; socket: CaptureSocket }
  private loading = true

  async start(events: Events) {
    this.events = events
    try {
      if (fragment) {
        const raw = fragment
        fragment = ''
        if (!raw.startsWith('pair=')) throw new Error()
        const data = JSON.parse(new TextDecoder().decode(decode(raw.slice(5))))
        if (!/^[a-f0-9-]{36}$/.test(data.d) || !/^[\w-]{12}$/.test(data.c) || !/^[\w-]{87}$/.test(data.p)) throw new Error()
        this.pair = data
      } else this.device = await storage('get')
      this.loading = false
      this.resume()
    } catch { events.state('请重新扫码或检查浏览器存储权限', true) }
  }

  private drop(message: string) {
    clearTimeout(this.timer)
    clearTimeout(this.deadline)
    const ws = this.socket
    this.socket = undefined
    this.tunnel = undefined
    ws?.close()
    this.events?.state(message)
    this.capture = undefined
    for (const finish of this.requests.values()) finish()
  }
  scan = () => {
    if (!this.events || !location.hash.startsWith('#pair=')) return
    fragment = location.hash.slice(1)
    history.replaceState(null, '', '/')
    this.drop('正在配对')
    this.events.state('正在配对', true)
    this.device = undefined
    void this.start(this.events)
  }
  pause = () => this.drop('连接已暂停')
  resume = () => {
    if (this.loading || document.hidden || this.socket || !navigator.onLine) return
    clearTimeout(this.timer)
    if (!this.device && !this.pair) return this.events?.state('等待配对', true)
    this.connect()
  }
  private retry(message: string) {
    this.drop(message)
    this.timer = setTimeout(this.resume, [1000, 2000, 5000, 10000][Math.min(this.attempt++, 3)])
  }

  private connect() {
    const pair = this.pair
    const deckId = pair?.d ?? this.device!.deckId
    const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws/client')
    this.socket = ws
    const active = () => this.socket === ws
    const send = (msg: object) => {
      if (active() && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ...msg, deckId }))
    }
    const watch = () => {
      clearTimeout(this.deadline)
      this.deadline = setTimeout(() => this.retry('正在重连'), 24_000)
    }
    watch()
    let sid = '', n = '', at = 0
    let temp: Awaited<ReturnType<typeof ephemeral>> | undefined
    const nonceC = nonce()
    const authenticate = async (device: Device) => {
      n = nonce()
      at = Date.now()
      const proof = await sign(device.keys.auth, hello('client', deckId, device.deviceId, sid, n, at))
      send({ t: 'client_hello', deviceId: device.deviceId, n, at, proof })
    }
    const fail = () => { if (active()) this.retry('加密校验失败，正在重连') }
    const receive = async (msg: any) => {
      if (!active() || msg.deckId !== deckId) return
      if (msg.t === 'revoked' || msg.t === 'pair_failed') {
        const old = this.device
        this.pair = this.device = undefined
        const error = msg.t === 'revoked' ? '此设备已撤销' : '配对码无效或已过期'
        this.drop(error)
        this.events?.state(error, true)
        if (old) await storage('clear', old).catch(() => this.events?.state('请清除此站点数据', true))
        return
      }
      if (this.tunnel) {
        const data = await this.tunnel.receive(msg)
        if (!active() || !data) return
        watch()
        if (data.type === 'snapshot') {
          if (data.snapshot?.channel !== 'relay' || 'contextLens' in data.snapshot) return fail()
          this.events?.snapshot(data.snapshot)
        }
        if (data.type === 'heartbeat' || data.type === 'telemetry') this.events?.touch()
        if (data.type === 'telemetry') this.events?.telemetry(data.telemetry)
        if (data.type === 'response') this.requests.get(data.id)?.(data)
        if (data.type === 'mic' && data.id === this.capture?.id) {
          const mic = this.capture!.socket
          if (data.data) mic.onmessage?.(new MessageEvent('message', { data: JSON.stringify(data.data) }))
          else {
            this.capture = undefined
            mic.onclose?.(new CloseEvent('close', { code: data.code }))
          }
        }
        return
      }
      if (msg.t === 'challenge' && !sid && /^[\w-]{32}$/.test(msg.sid)) {
        sid = msg.sid
        if (!pair) return authenticate(this.device!)
        temp = await ephemeral()
        const proof = await sign(pair.c, clientProof(pair, temp.pub, nonceC))
        return send({ t: 'pair_init', clientPub: temp.pub, nonceC, label: 'Remote', proof })
      }
      if (msg.t === 'pair_ack' && temp && pair && !n) {
        const { deviceId, nonceH, proofH } = msg
        if (!/^[a-f0-9-]{36}$/.test(deviceId) || !/^[\w-]{32}$/.test(nonceH) ||
            proofH !== await sign(pair.c, hostProof(pair, temp.pub, nonceC, deviceId, nonceH))) {
          this.pair = undefined
          this.drop('配对认证失败')
          return this.events?.state('配对认证失败', true)
        }
        const keys = await importKeys(await derive(temp.privateKey, pair.p, deckId, deviceId, nonceC, nonceH))
        temp = undefined
        if (!active()) return
        const device = { deckId, deviceId, keys }
        await storage('save', device)
        this.device = device
        this.pair = undefined
        if (active()) await authenticate(device)
        return
      }
      if (msg.t !== 'welcome' || !sid || !n || !this.device) return fail()
      const device = this.device
      if (msg.proof !== await sign(device.keys.auth, hello('host', deckId, device.deviceId, sid, n, at))) return fail()
      if (!active()) return
      this.tunnel = channel(device, sid, 'c2h', send, fail)
      this.attempt = 0
      this.events?.state('online')
    }
    let queue = Promise.resolve()
    ws.onopen = () => send({ t: 'join' })
    ws.onmessage = event => { queue = queue.then(() => receive(JSON.parse(event.data))).catch(fail) }
    ws.onclose = () => { void queue.finally(() => { if (active()) this.retry('正在重连') }) }
  }

  request(path: string, body?: object, signal?: AbortSignal): Promise<Response> {
    const tunnel = this.tunnel
    if (!tunnel || signal?.aborted) return Promise.reject(new Error('Relay offline'))
    const id = ++this.counter
    return new Promise((resolve, reject) => {
      const abort = () => finish()
      const timer = setTimeout(abort, body ? 90000 : 30000)
      const finish = (response?: Response) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        this.requests.delete(id)
        if (response) resolve(response)
        else reject(new Error('Relay interrupted'))
      }
      signal?.addEventListener('abort', abort)
      this.requests.set(id, finish)
      tunnel.send({ type: 'request', id, path, body })
    })
  }

  openMic = (): CaptureSocket => {
    const id = crypto.randomUUID()
    const tunnel = this.tunnel
    const ws = this.socket
    const active = () => !!tunnel && tunnel === this.tunnel && this.capture?.id === id
    const socket: CaptureSocket = {
      get readyState() { return active() ? WebSocket.OPEN : WebSocket.CLOSED },
      get bufferedAmount() { return (ws?.bufferedAmount ?? 0) + (tunnel?.pending ?? 0) },
      onopen: null, onmessage: null, onclose: null, onerror: null,
      send(data) {
        if (active()) tunnel!.send({ type: 'mic', id, ...(typeof data === 'string'
          ? { control: JSON.parse(data) } : { pcm: encode(new Uint8Array(data)) }) })
      },
      close: () => { if (active()) this.capture = undefined }
    }
    this.capture = { id, socket }
    queueMicrotask(() => active() ? socket.onopen?.(new Event('open')) : socket.onclose?.(new CloseEvent('close', { code: 1008 })))
    return socket
  }
}

export const relay = remote ? new RelayTransport() : undefined
