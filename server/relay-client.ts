import { randomBytes, randomUUID } from 'node:crypto'
import { channel, clientProof, derive, ephemeral, hello, hostProof, importKeys, nonce, sign, type Pair } from '../shared/relay.ts'
import { equal, type Access } from './access.ts'
import { HttpError, type Deck } from './deck.ts'
import { parseDecision, type Web } from './http.ts'
import type { MicBridge } from './mic.ts'
import { relayStore } from './relay-store.ts'
import type { WebSocketHandlers } from './ws.ts'

type Peer = {
  clientId: string
  sid: string
  created: number
  queue: Promise<void>
  queued: number
  paired?: boolean
  deviceId?: string
  tunnel?: ReturnType<typeof channel>
  mic?: { id: string; events: WebSocketHandlers }
}

export function relayClient(dir: string, env: NodeJS.ProcessEnv, deck: Deck, web: Web, access: Access, mic: MicBridge) {
  const store = relayStore(dir, env, access)
  const peers = new Map<string, Peer>()
  let socket: WebSocket | undefined
  let pair: { data: Pair; key: CryptoKey; until: number } | undefined
  let online = false
  let enabled = false
  let deckId = ''
  let retry = 0
  let timer: NodeJS.Timeout | undefined
  let heartbeat: NodeJS.Timeout | undefined
  let flush: NodeJS.Timeout | undefined
  let signature = ''
  let lastPush = 0
  let pendingFull = false
  let lastError: string | undefined
  const current = (p: Peer) => peers.get(p.clientId) === p
  const valid = (p: Peer) => current(p) && !!p.deviceId && access.hasRelay(p.deviceId)
  const active = () => [...peers.values()].filter(p => p.tunnel)
  function send(p: Peer, msg: object) {
    if (!current(p) || !socket || socket.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > 8 * 1024 * 1024) return socket.close()
    socket.send(JSON.stringify({ ...msg, deckId, clientId: p.clientId }))
  }
  function leave(p: Peer, reason = 'kick') {
    if (!current(p)) return
    if (reason !== 'left') {
      if (reason !== 'kick') send(p, { t: reason })
      send(p, { t: 'kick' })
    }
    peers.delete(p.clientId)
    p.mic?.events.onClose?.(1001, '')
    if (p.tunnel && !active().length) deck.clients(false, 'relay')
  }
  function hot() {
    const { contextLens: _private, ...snapshot } = web.hotSnapshotPayload()
    return { ...snapshot, channel: 'relay' as const }
  }
  function critical(snapshot: ReturnType<typeof hot>) {
    return JSON.stringify([snapshot.bots, snapshot.standalone, snapshot.items, snapshot.deliveries,
      snapshot.workItemsRevision, snapshot.signals?.items.map(s => [s.id, s.effectiveStatus, s.alerts]),
      snapshot.mic?.active, snapshot.mic?.available])
  }
  function broadcast(kind: 'full' | 'telemetry' = 'full') {
    if (!active().length) return
    pendingFull ||= kind === 'full'
    const snapshot = hot()
    const key = critical(snapshot)
    const wait = lastPush + 1500 - Date.now()
    if (signature === key && wait > 0) {
      flush ??= setTimeout(() => { flush = undefined; broadcast('telemetry') }, wait)
      return
    }
    clearTimeout(flush)
    flush = undefined
    lastPush = Date.now()
    signature = key
    const update = pendingFull ? { type: 'snapshot', snapshot } : { type: 'telemetry', telemetry: snapshot.telemetry }
    pendingFull = false
    for (const p of active()) p.tunnel!.send(update)
  }

  async function request(p: Peer, msg: { id: number; path: string; body?: any }) {
    const { id, path, body } = msg
    const device = p.deviceId!
    const reply = (status: number, data: unknown) => {
      if (valid(p)) p.tunnel!.send({ type: 'response', id, status, data })
    }
    try {
      if (!access.allow('relay:' + device, 120, 60_000)) throw new HttpError(429, '请求过于频繁')
      if (body === undefined) {
        if (path === 'work-items') return reply(200, web.workItemsPayload())
        const item = /^items\/([1-9]\d{0,14})$/.exec(path)
        if (item) {
          if (!access.allow('detail:' + device, 35, 60_000)) throw new HttpError(429, '详情读取过于频繁')
          return reply(200, await deck.detail(Number(item[1])))
        }
      } else {
        if (!access.allow('write:' + device, 24, 60_000)) throw new HttpError(429, '操作过于频繁')
        if (!body || typeof body !== 'object' || Buffer.byteLength(JSON.stringify(body)) > 48 * 1024) throw new HttpError(422, '请求无效')
        if (path === 'items/refresh') return reply(200, await deck.refreshWorkItemsNow())
        const pin = /^items\/([\w-]{1,128})\/pin$/.exec(path)
        if (pin && typeof body.pinned === 'boolean') return reply(200, deck.setPin(pin[1], body.pinned))
        const decide = /^items\/([1-9]\d{0,14})\/decide$/.exec(path)
        if (decide) {
          const result = await deck.decide(Number(decide[1]), parseDecision(body), () => valid(p), true)
          if ('conflict' in result) return reply(409, {
            error: 'question_changed', message: '事项问题已更新或已处理，已拦截旧答复，请核对最新内容',
            ...result, snapshot: hot()
          })
          return reply(200, result)
        }
      }
      reply(403, { error: '远程模式不支持该操作' })
    } catch (error) {
      if (error instanceof HttpError) reply(error.status, { error: error.message })
      else reply(502, { error: '请求未完成，请核对状态' })
    }
  }

  // Adapt a single authenticated stream to the same control/PCM callbacks as USB.
  function audio(p: Peer, msg: { id: string; control?: { type: string }; pcm?: string }) {
    const { id, control, pcm } = msg
    if (typeof id !== 'string' || id.length > 64) return leave(p)
    if (control?.type === 'config') {
      if (p.mic || !access.allow('mic:' + p.deviceId, 24, 60_000)) return leave(p)
      const session = { id, events: {} as WebSocketHandlers }
      p.mic = session
      mic.attachSession({
        get closed() { return !valid(p) || p.mic !== session },
        setHandlers(events) { session.events = events },
        sendJson(data) {
          if (this.closed) return false
          p.tunnel!.send({ type: 'mic', id, data })
          return true
        },
        close(code) {
          if (p.mic !== session) return
          p.mic = undefined
          if (valid(p)) p.tunnel!.send({ type: 'mic', id, code })
        }
      }, p.deviceId!, () => valid(p) && p.mic === session, true)
    }
    if (p.mic?.id !== id) return
    if (control) p.mic.events.onText?.(JSON.stringify(control))
    else if (typeof pcm === 'string' && pcm.length <= 16384) p.mic.events.onBinary?.(Buffer.from(pcm, 'base64url'))
    else leave(p)
  }

  async function receive(p: Peer, msg: any) {
    if (!current(p)) return
    if (p.tunnel) {
      const value = await p.tunnel.receive(msg)
      if (!valid(p) || !value) return
      if (value.type === 'request') void request(p, value)
      else if (value.type === 'mic') audio(p, value)
      else leave(p)
      return
    }
    if (msg.t === 'pair_init' && !p.paired) {
      const { clientPub, nonceC, proof } = msg
      const pending = pair
      if (!pending || !/^[\w-]{87}$/.test(clientPub) || !/^[\w-]{32}$/.test(nonceC) ||
          !access.allow('relay-pair', 24, 60_000) ||
          !equal(proof, await sign(pending.data.c, clientProof(pending.data, clientPub, nonceC)))) return leave(p, 'pair_failed')
      const deviceId = randomUUID(), nonceH = nonce()
      const root = await derive(pending.key, clientPub, deckId, deviceId, nonceC, nonceH)
      const proofH = await sign(pending.data.c, hostProof(pending.data, clientPub, nonceC, deviceId, nonceH))
      if (!current(p) || pending !== pair || pending.until <= Date.now()) return leave(p, 'pair_failed')
      pair = undefined
      p.paired = true
      store.register(deviceId, root)
      root.fill(0)
      return send(p, { t: 'pair_ack', deviceId, nonceH, proofH })
    }
    const { deviceId, at, n, proof } = msg
    if (msg.t !== 'client_hello' || !/^[a-f0-9-]{36}$/.test(deviceId) || !/^[\w-]{32}$/.test(n) ||
        !Number.isSafeInteger(at) || Math.abs(Date.now() - at) > 60_000) return leave(p)
    const root = store.lookup(deviceId)
    if (!root) return leave(p, 'revoked')
    const keys = await importKeys(root)
    if (!equal(proof, await sign(keys.auth, hello('client', deckId, deviceId, p.sid, n, at)))) return leave(p)
    const ack = await sign(keys.auth, hello('host', deckId, deviceId, p.sid, n, at))
    p.deviceId = deviceId
    if (!valid(p)) return leave(p, 'revoked')
    send(p, { t: 'welcome', proof: ack })
    const snapshot = hot()
    if (!active().length) {
      deck.clients(true, 'relay')
      pendingFull = false
      signature = critical(snapshot)
      lastPush = Date.now()
    }
    p.tunnel = channel({ keys, deviceId, deckId }, p.sid, 'h2c', frame => send(p, frame), () => leave(p))
    p.tunnel.send({ type: 'snapshot', snapshot })
  }

  function connect() {
    if (!enabled) return
    let config
    try { config = store.load() } catch {
      lastError = 'Relay 配置或凭据不可用'
      enabled = false
      return
    }
    if (!config) { enabled = false; return }
    deckId = config.deckId
    const ws = new WebSocket(config.url.replace(/^http/, 'ws') + '/ws/host')
    socket = ws
    const deadline = setTimeout(() => ws.close(), 12_000)
    ws.onmessage = async event => {
      if (ws !== socket) return
      try {
        const msg = JSON.parse(event.data)
        if (!online && msg.t === 'host_challenge' && /^[\w-]{43}$/.test(msg.challenge)) {
          const proof = await sign(config.secret, 'host|' + deckId + '|' + msg.challenge)
          ws.send(JSON.stringify({ t: 'host_auth', deckId, proof }))
          return
        }
        if (msg.deckId !== deckId) return ws.close()
        if (msg.t === 'ready' && !online) {
          clearTimeout(deadline)
          online = true
          retry = 0
          heartbeat = setInterval(() => {
            for (const p of peers.values()) {
              if (p.tunnel) p.tunnel.send({ type: 'heartbeat' })
              else if (Date.now() - p.created > 15_000) leave(p)
            }
          }, 8000)
          return
        }
        const clientId = msg.clientId
        if (!online || !/^[a-f0-9-]{36}$/.test(clientId)) return ws.close()
        const p = peers.get(clientId)
        if (msg.t === 'joined' && !p && peers.size < 8) {
          const peer = { clientId, sid: nonce(), created: Date.now(), queue: Promise.resolve(), queued: 0 }
          peers.set(clientId, peer)
          send(peer, { t: 'challenge', sid: peer.sid })
        } else if (p) {
          if (msg.t === 'left') return leave(p, 'left')
          if (++p.queued > 64) return leave(p)
          p.queue = p.queue.then(() => receive(p, msg)).catch(() => {
            lastError = '加密通道校验失败，已断开副屏'
            leave(p)
          }).finally(() => { p.queued-- })
        }
      } catch { ws.close() }
    }
    ws.onclose = () => {
      clearTimeout(deadline)
      if (socket !== ws) return
      disconnect()
      if (enabled) timer = setTimeout(connect, [1000, 2000, 5000, 10000][Math.min(retry++, 3)])
    }
    ws.onerror = () => ws.close()
  }
  function disconnect(reason = 'left') {
    clearTimeout(timer)
    clearTimeout(flush)
    clearInterval(heartbeat)
    flush = undefined
    for (const p of peers.values()) leave(p, reason)
    online = false
    socket?.close()
    socket = undefined
  }
  function stop() {
    enabled = false
    pair = undefined
    disconnect()
  }
  function start() {
    if (!store.config()?.enabled) return
    enabled = true
    connect()
  }
  async function admin(command: string) {
    const [, action, arg, secret] = command.split(' ')
    switch (action) {
      case 'setup':
        store.setup(arg, secret)
        stop()
        start()
        if (!enabled) throw new Error('Relay credentials unavailable')
        break
      case 'pair': {
        const ttlMs = arg === undefined ? 300_000 : Number(arg)
        if (secret !== undefined || (arg !== undefined && !/^[1-9]\d*$/.test(arg)) || ttlMs < 60_000 || ttlMs > 1_800_000) {
          return { error: 'Relay 配对有效期须为 60000 至 1800000 之间的整数毫秒' }
        }
        if (!online) return { error: 'Relay 未连接，请核对地址与主机密钥' }
        const { privateKey, pub } = await ephemeral()
        const data = { d: deckId, c: randomBytes(9).toString('base64url'), p: pub }
        const until = Date.now() + ttlMs
        if (!online) throw new Error('Offline')
        pair = { data, key: privateKey, until }
        return { url: store.config()!.url + '/#pair=' + Buffer.from(JSON.stringify(data)).toString('base64url'), expiresAt: until }
      }
      case 'devices': return access.list().filter(device => device.channel === 'relay')
      case 'revoke':
        if (!access.hasRelay(arg)) return { revoked: false }
        store.revoke(arg)
        for (const p of peers.values()) if (p.deviceId === arg) leave(p, 'revoked')
        return { revoked: true }
      case 'off':
        pair = undefined
        enabled = false
        disconnect('revoked')
        store.off()
        break
      case 'status': break
      default: throw new Error('Invalid Relay command')
    }
    const info = store.config()
    return { url: info?.url, deckId: info?.deckId, enabled, online, clients: active().length, lastError }
  }
  return { start, stop, admin, broadcast }
}
