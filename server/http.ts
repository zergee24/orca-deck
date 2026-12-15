import { readFile } from 'node:fs/promises'
import type { IncomingMessage as Req, ServerResponse as Res } from 'node:http'
import { join } from 'node:path'
import type { Decision } from '../shared/types.ts'
import { Access, equal, token } from './access.ts'
import { Deck, HttpError } from './deck.ts'

export type Entry = { channel: 'lan' | 'usb'; origin: string }
const types: Record<string, string> = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  webmanifest: 'application/manifest+json', png: 'image/png', crt: 'application/x-x509-ca-cert'
}
const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
function json(res: Res, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data))
}
function cookieValue(req: Req, name: string) {
  return req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(name + '='))?.slice(name.length + 1) ?? ''
}
function cookie(name: string, value: string, secure: boolean, seconds?: number) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}${seconds === undefined ? '' : '; Max-Age=' + seconds}`
}

async function body(req: Req) {
  if (req.headers['content-type'] !== 'application/json') throw new HttpError(415, '需要 JSON')
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > 48 * 1024) throw new HttpError(413, '请求过长')
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString())
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* Invalid JSON returns a generic response. */ }
  throw new HttpError(400, '无效 JSON')
}

function fields(value: object, allowed: string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new HttpError(422, '请求包含未知字段')
}

async function staticFile(path: string) {
  try { return await readFile(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, '未找到')
    throw error
  }
}

type Stream = { res: Res; id: string; valid: () => boolean }
export class Web {
  private streams = new Set<Stream>()
  private deck: Deck
  private access: Access
  private dist: string
  private ca: string

  constructor(deck: Deck, access: Access, dist: string, ca: string) {
    this.deck = deck; this.access = access; this.dist = dist; this.ca = ca
  }

  private send(stream: Stream, event: string, data: string) {
    if (!stream.valid()) {
      stream.res.end('event: revoked\ndata: {}\n\n')
      this.remove(stream)
    } else if (stream.res.writableLength > 1024 * 1024) {
      stream.res.destroy()
      this.remove(stream)
    } else stream.res.write(`event: ${event}\ndata: ${data}\n\n`)
  }

  private remove(stream: Stream) {
    this.streams.delete(stream)
    this.deck.clients(this.streams.size > 0)
  }

  broadcast() {
    const payload = JSON.stringify(this.deck.snapshot)
    for (const stream of this.streams) this.send(stream, 'snapshot', payload)
  }

  heartbeat() { for (const stream of this.streams) this.send(stream, 'heartbeat', '{}') }

  revoke(id: string) {
    const found = this.access.revoke(id)
    if (found) for (const stream of this.streams) if (stream.id === id) this.send(stream, 'revoked', '{}')
    return found
  }

  async handle(entry: Entry, req: Req, res: Res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', csp)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Permissions-Policy', 'screen-wake-lock=(self), camera=(), microphone=(), geolocation=()')
    try {
      const allowedHost = new URL(entry.origin).host
      if (req.headers.host !== allowedHost || req.headers['sec-fetch-site'] === 'cross-site'
        || (req.headers.origin !== undefined && req.headers.origin !== entry.origin)) throw new HttpError(403, '入口或来源不匹配')
      const path = req.url
      if (!path) throw new HttpError(404, '未找到')
      if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, '不支持此方法')
      const secure = entry.channel === 'lan'
      const deviceName = secure ? '__Host-deck' : 'deck_usb'
      const nonceName = secure ? '__Host-deck-pair' : 'deck_usb_pair'
      const credential = cookieValue(req, deviceName)
      const nonce = cookieValue(req, nonceName)
      const getDevice = () => this.access.device(credential, entry.channel)
      const device = getDevice()
      const valid = () => !!getDevice()
      const ip = req.socket.remoteAddress ?? entry.channel
      if (req.method === 'POST') {
        if (req.headers.origin !== entry.origin) throw new HttpError(403, '写入需要严格同源')
        const pairing = path === '/api/pair'
        if (!this.access.allow('post:' + ip, 55, 60_000) ||
            !this.access.allow(pairing ? 'pair-global' : 'write:' + (device?.id ?? ip), pairing ? 12 : 24, 60_000)) {
          throw new HttpError(429, '操作过于频繁')
        }
        const key = pairing ? nonce : credential
        if (!/^[\w-]{43}$/.test(key) || !equal(req.headers['x-csrf-token'], this.access.csrf(key, entry.origin))) {
          throw new HttpError(403, '会话校验失败，请重新载入')
        }
        if (pairing) {
          if (device) throw new HttpError(409, '设备已配对')
          const input = await body(req)
          fields(input, ['code', 'label'])
          const issued = this.access.pair(input.code, input.label, entry.channel)
          if (!issued) throw new HttpError(403, '配对码无效或已过期')
          res.setHeader('Set-Cookie', [cookie(deviceName, issued, secure, 365 * 86400), cookie(nonceName, '', secure, 0)])
          return json(res, 200, { paired: true, csrf: this.access.csrf(issued, entry.origin) })
        }
        if (!device) throw new HttpError(401, '需要有效设备配对')
        const input = await body(req)
        if (path === '/api/focus') {
          fields(input, ['target'])
          return json(res, 200, await this.deck.focus(input.target, valid))
        }
        const decide = /^\/api\/items\/([1-9]\d{0,14})\/decide$/.exec(path)
        if (decide) {
          fields(input, ['version', 'lastEventId', 'questionEvent', 'answers'])
          if (!Number.isSafeInteger(input.version) || typeof input.lastEventId !== 'string' ||
            typeof input.questionEvent !== 'string' || !Array.isArray(input.answers)) throw new HttpError(422, '缺少题目版本')
          const result = await this.deck.decide(Number(decide[1]), input as Decision, valid)
          if ('conflict' in result) return json(res, 409, { error: '原题已有变化，请重新确认', ...result, snapshot: this.deck.snapshot })
          return json(res, 200, result)
        }
        throw new HttpError(404, '未找到')
      }
      if (path === '/api/bootstrap') {
        if (device) return json(res, 200, { paired: true, csrf: this.access.csrf(credential, entry.origin) })
        const issued = /^[\w-]{43}$/.test(nonce) ? nonce : token()
        res.setHeader('Set-Cookie', cookie(nonceName, issued, secure, 600))
        return json(res, 200, { paired: false, csrf: this.access.csrf(issued, entry.origin) })
      }
      if (path.startsWith('/api/')) {
        if (!device) throw new HttpError(401, '需要有效设备配对')
        if (path === '/api/snapshot' || path === '/api/state') return json(res, 200, this.deck.snapshot)
        if (path === '/api/events') {
          if (this.streams.size >= 24 || [...this.streams].filter(stream => stream.id === device.id).length >= 5) throw new HttpError(429, '连接数过多')
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' })
          const stream = { res, id: device.id, valid }
          this.streams.add(stream)
          res.on('close', () => this.remove(stream))
          res.write('retry: 3000\n\n')
          this.deck.clients(true)
          this.send(stream, 'snapshot', JSON.stringify(this.deck.snapshot))
          return
        }
        const avatar = /^\/api\/bots\/([A-Za-z0-9_-]{1,128})\/avatar(?:\?v=[A-Za-z0-9_-]{1,32})?$/.exec(path)
        if (avatar) {
          const entry = this.deck.avatar(avatar[1])
          if (!entry) throw new HttpError(404, '未找到')
          const etag = `"${entry.rev}"`
          const headers: Record<string, string> = {
            'Cache-Control': 'private, max-age=300, must-revalidate',
            ETag: etag
          }
          if (entry.mime === 'image/svg+xml') headers['Content-Security-Policy'] = "default-src 'none'; sandbox"
          if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, headers).end()
            return
          }
          const data = await staticFile(entry.file)
          if (!valid()) throw new HttpError(401, '设备已撤销')
          res.writeHead(200, { ...headers, 'Content-Type': entry.mime }).end(data)
          return
        }
        const item = /^\/api\/items\/([1-9]\d{0,14})$/.exec(path)
        if (item) {
          if (!this.access.allow('detail:' + device.id, 35, 60_000)) throw new HttpError(429, '详情读取过于频繁')
          const detail = await this.deck.detail(Number(item[1]))
          if (!valid()) throw new HttpError(401, '设备已撤销')
          return json(res, 200, detail)
        }
        throw new HttpError(404, '未找到')
      }
      if (path === '/ca.crt') {
        if (!secure) throw new HttpError(404, '此入口无需根证书')
        const data = await staticFile(this.ca)
        res.writeHead(200, { 'Content-Type': types.crt, 'Content-Disposition': 'attachment; filename=orca-deck-ca.crt' }).end(data)
        return
      }
      const file = path === '/' ? 'index.html' : path.slice(1)
      if (!/^(?:index\.html|manifest\.webmanifest|sw\.js|icon-(?:192|512)\.png|assets\/[A-Za-z0-9_-]+\.(?:js|css))$/.test(file)) throw new HttpError(404, '未找到')
      const data = await staticFile(join(this.dist, file))
      res.writeHead(200, { 'Content-Type': types[file.split('.').at(-1) ?? ''] }).end(data)
    } catch (error) {
      if (res.destroyed || res.headersSent) return res.destroy()
      if (error instanceof HttpError) return json(res, error.status, { error: error.message, ...(error.status === 409 ? { snapshot: this.deck.snapshot } : {}) })
      json(res, 502, { error: 'Mac 或 Orca 请求失败，请在 Mac 核对' })
    }
  }
}
