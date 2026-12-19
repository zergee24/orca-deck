import { createServer } from 'node:http'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isIP } from 'node:net'
import { pathToFileURL } from 'node:url'
import { acceptWebSocketUpgrade, rejectWebSocketUpgrade, type WebSocketConnection } from '../server/ws.ts'

const MAX_CLIENTS_PER_DECK = 8
const MAX_FRAME = 512 * 1024
const UUID = /^[a-f0-9-]{36}$/
const mime: Record<string, string> = {
  html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css',
  png: 'image/png', webmanifest: 'application/manifest+json'
}
type Peer = {
  ws: WebSocketConnection
  id: string
  deck?: DeckRoute
  host: boolean
  challenge: string
  pong: number
  ping: number
}
type DeckRoute = { id: string; host: Peer; clients: Map<string, Peer> }

export function createRelay(secret: string, dist = 'dist', proxy = false) {
  if (!secret?.trim()) throw new Error('ORCA_RELAY_HOST_SECRET required')
  const decks = new Map<string, DeckRoute>()
  const peers = new Set<Peer>()
  const rates = new Map<string, { until: number; count: number }>()
  function allow(key: string, limit: number) {
    const entry = rates.get(key)
    if (entry && Date.now() < entry.until) return ++entry.count <= limit
    if (rates.size >= 8192 && !entry) return false
    rates.set(key, { until: Date.now() + 60_000, count: 1 })
    return true
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Permissions-Policy', 'screen-wake-lock=(self), camera=(), microphone=(self), geolocation=()')
    if (req.method !== 'GET') return res.writeHead(405).end()
    if (req.url === '/healthz') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}')
    const path = req.url === '/' ? '/index.html' : req.url
    if (!path || !/^\/(?:index\.html|sw\.js|manifest\.webmanifest|icon-(192|512)\.png|assets\/[\w-]+\.(js|css))$/.test(path)) {
      return res.writeHead(404).end()
    }
    try {
      const data = await readFile(join(dist, path))
      const body = path === '/index.html' ? data.toString().replace('<html ', '<html data-channel="relay" ') :
        path === '/manifest.webmanifest' ? JSON.stringify({ ...JSON.parse(data.toString()), orientation: 'any' }) : data
      const type = path === '/sw.js' ? 'text/javascript; charset=utf-8' : mime[path.split('.').at(-1)!]
      res.writeHead(200, { 'Content-Type': type }).end(body)
    } catch { res.writeHead(404).end() }
  })

  function send(peer: Peer, value: object, source: Peer = peer) {
    const text = JSON.stringify(value)
    if (peer.ws.bufferedAmount > 4 * MAX_FRAME || Buffer.byteLength(text) > MAX_FRAME) return source.ws.close(1009)
    peer.ws.sendText(text)
  }
  function leave(peer: Peer) {
    peers.delete(peer)
    const route = peer.deck
    if (!route) return
    if (peer.host) {
      if (decks.get(route.id) === route) decks.delete(route.id)
      for (const client of route.clients.values()) client.ws.close(1012)
    } else {
      route.clients.delete(peer.id)
      send(route.host, { t: 'left', deckId: route.id, clientId: peer.id })
    }
  }

  function receive(peer: Peer, raw: string) {
    const msg = JSON.parse(raw)
    const { deckId, t } = msg
    if (typeof deckId !== 'string' || !UUID.test(deckId)) return peer.ws.close(1008)
    if (!peer.deck) {
      if (peer.host) {
        const expected = createHmac('sha256', secret).update('host|' + deckId + '|' + peer.challenge).digest('base64url')
        if (t !== 'host_auth' || typeof msg.proof !== 'string' || Buffer.byteLength(msg.proof) !== expected.length ||
            !timingSafeEqual(Buffer.from(msg.proof), Buffer.from(expected))) return peer.ws.close(1008)
        decks.get(deckId)?.host.ws.close(1012)
        peer.deck = { id: deckId, host: peer, clients: new Map() }
        decks.set(deckId, peer.deck)
        return send(peer, { t: 'ready', deckId })
      }
      const route = decks.get(deckId)
      if (t !== 'join' || !route || route.clients.size >= MAX_CLIENTS_PER_DECK) return peer.ws.close(1013)
      peer.deck = route
      route.clients.set(peer.id, peer)
      return send(route.host, { t: 'joined', deckId, clientId: peer.id })
    }
    if (peer.deck.id !== deckId) return peer.ws.close(1008)
    if (t === 'enc') {
      if (typeof msg.ct !== 'string' || !msg.ct || !UUID.test(msg.deviceId) || !Number.isSafeInteger(msg.seq) ||
          msg.seq < 1 || !/^[\w-]{16}$/.test(msg.iv) || !/^[\w-]{32}$/.test(msg.sid)) return peer.ws.close(1008)
    } else if (raw.length > 2048) return peer.ws.close(1009)
    if (peer.host) {
      const client = peer.deck.clients.get(msg.clientId)
      if (!client) return
      if (t === 'kick') return client.ws.close(4003)
      if (!['challenge', 'pair_ack', 'welcome', 'enc', 'revoked', 'pair_failed'].includes(t)) return peer.ws.close(1008)
      send(client, msg)
    } else {
      if (!['pair_init', 'client_hello', 'enc'].includes(t)) return peer.ws.close(1008)
      send(peer.deck.host, { ...msg, clientId: peer.id }, peer)
    }
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    const host = req.url === '/ws/host'
    if (!host && req.url !== '/ws/client') return rejectWebSocketUpgrade(socket, 404, 'Not found')
    const ip = proxy ? String(req.headers['x-real-ip'] ?? '') : req.socket.remoteAddress ?? ''
    if (!isIP(ip) || !allow('connect:' + ip, 120) || peers.size >= 1024) return rejectWebSocketUpgrade(socket, 503, 'Busy')
    const ws = acceptWebSocketUpgrade(req, socket, head, { maxPayloadBytes: MAX_FRAME })
    if (!ws) return
    const peer: Peer = { ws, host, id: randomUUID(), challenge: randomBytes(32).toString('base64url'), pong: Date.now(), ping: Date.now() }
    peers.add(peer)
    const check = () => {
      if (!allow('messages:' + ip, 36000)) ws.close(1008)
      return !ws.closed
    }
    ws.setHandlers({
      onPong: () => { if (check()) peer.pong = Date.now() },
      onPing: check,
      onText: raw => {
        if (!check()) return
        try { receive(peer, raw) } catch { ws.close(1008) }
      },
      onBinary: () => ws.close(1003),
      onClose: () => {
        leave(peer)
        setTimeout(() => socket.destroy(), 1000).unref()
      }
    })
    if (host) send(peer, { t: 'host_challenge', challenge: peer.challenge })
  })
  const sweep = setInterval(() => {
    const now = Date.now()
    for (const peer of peers) {
      if (now - peer.pong >= 60_000 || (!peer.deck && now - peer.ping >= 10_000)) peer.ws.destroy()
      else if (now - peer.ping >= 25_000) {
        peer.ping = now
        peer.ws.ping()
      }
    }
    for (const [key, entry] of rates) if (entry.until < now) rates.delete(key)
  }, 1000).unref()
  function stop() {
    clearInterval(sweep)
    server.close()
    for (const peer of peers) peer.ws.close(1001)
    server.closeAllConnections()
  }
  return { server, stop }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { server, stop } = createRelay(process.env.ORCA_RELAY_HOST_SECRET ?? '', 'dist', process.env.ORCA_RELAY_TRUST_PROXY === '1')
  server.listen(Number(process.env.PORT ?? 8787), process.env.ORCA_RELAY_BIND || '127.0.0.1')
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
