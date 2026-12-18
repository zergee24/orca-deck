import { readFile } from 'node:fs/promises'
import type { IncomingMessage as Req, ServerResponse as Res } from 'node:http'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import type { Decision, DeckMode } from '../shared/types.ts'
import { Access, equal, token } from './access.ts'
import { Deck, HttpError } from './deck.ts'
import type { MicBridge } from './mic.ts'
import { acceptWebSocketUpgrade, rejectWebSocketUpgrade } from './ws.ts'

export type Entry = { channel: 'lan' | 'usb'; origin: string }
const types: Record<string, string> = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  webmanifest: 'application/manifest+json', png: 'image/png', crt: 'application/x-x509-ca-cert'
}
const csp = "default-src 'self'; script-src 'self' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
function json(res: Res, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data))
}
function cookieValue(req: Req, name: string) {
  return req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(name + '='))?.slice(name.length + 1) ?? ''
}
function cookie(name: string, value: string, secure: boolean, seconds?: number) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}${seconds === undefined ? '' : '; Max-Age=' + seconds}`
}
function isLoopbackAddress(address?: string) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}
function allowedEntryHosts(entry: Entry): { hosts: Set<string>; protocol: string } {
  const parsed = new URL(entry.origin)
  const hosts = new Set<string>([parsed.host])
  if (entry.channel === 'usb' && parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
    const suffix = parsed.port ? ':' + parsed.port : ''
    hosts.add('localhost' + suffix)
    hosts.add('127.0.0.1' + suffix)
  }
  return { hosts, protocol: parsed.protocol }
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
  private ca?: string
  private mic?: MicBridge
  readonly mode: DeckMode

  constructor(deck: Deck, access: Access, dist: string, ca?: string, mode: DeckMode = 'adb', mic?: MicBridge) {
    this.deck = deck; this.access = access; this.dist = dist; this.ca = ca; this.mode = mode; this.mic = mic
  }

  private workItemsRevision(): string {
    const workItems = this.deck.snapshot.workItems ?? []
    const goals = this.deck.snapshot.orchestrationGoals ?? []
    const meta = this.deck.snapshot.workItemsMeta
    const summary = this.deck.snapshot.workItemsSummary
    let hash = 2166136261
    const mix = (text: string) => {
      for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i)
        hash = Math.imul(hash, 16777619)
      }
    }
    for (let i = 0; i < workItems.length; i++) {
      const w = workItems[i]
      mix(w.uid)
      mix(`:${w.number}:${w.version}:${w.updatedAt}:${w.pinned ? 1 : 0}:${w.status}:${w.tags.length};`)
    }
    for (let i = 0; i < goals.length; i++) {
      const g = goals[i]
      mix(`g:${g.id}:${g.completed}:${g.total}:${g.failedCount}:${g.blockedCount};`)
    }
    const syncedAt = meta?.syncedAt ?? 0
    const open = summary?.openCount ?? 0
    const doneToday = summary?.todayCompletedCount ?? 0
    return `${workItems.length}:${goals.length}:${open}:${doneToday}:${syncedAt}:${(hash >>> 0).toString(36)}`
  }

  private snapshotPayload() {
    return {
      ...this.deck.snapshot,
      workItemsRevision: this.workItemsRevision(),
      mode: this.mode,
      ...(this.mic ? { mic: this.mic.status() } : {})
    }
  }

  private hotSnapshotPayload() {
    const { workItems: _workItems, orchestrationGoals: _orchestrationGoals, ...hot } = this.deck.snapshot
    return {
      ...hot,
      workItemsRevision: this.workItemsRevision(),
      mode: this.mode,
      ...(this.mic ? { mic: this.mic.status() } : {})
    }
  }

  private workItemsPayload() {
    return {
      workItems: this.deck.snapshot.workItems ?? [],
      workItemsSummary: this.deck.snapshot.workItemsSummary,
      workItemsMeta: this.deck.snapshot.workItemsMeta,
      orchestrationGoals: this.deck.snapshot.orchestrationGoals ?? [],
      workItemsRevision: this.workItemsRevision()
    }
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
    const payload = JSON.stringify(this.hotSnapshotPayload())
    for (const stream of this.streams) this.send(stream, 'snapshot', payload)
  }

  broadcastTelemetry() {
    if (this.streams.size === 0) return
    const payload = JSON.stringify(this.deck.snapshot.telemetry)
    for (const stream of this.streams) this.send(stream, 'telemetry', payload)
  }

  heartbeat() { for (const stream of this.streams) this.send(stream, 'heartbeat', '{}') }

  revoke(id: string) {
    const found = this.access.revoke(id)
    if (found) {
      for (const stream of this.streams) if (stream.id === id) this.send(stream, 'revoked', '{}')
      this.mic?.disconnectDevice(id)
    }
    return found
  }

  handleUpgrade(entry: Entry, req: Req, socket: Duplex, head: Buffer) {
    const { hosts: allowedHosts, protocol } = allowedEntryHosts(entry)
    const hostHeader = req.headers.host
    if (!hostHeader || !allowedHosts.has(hostHeader)) {
      rejectWebSocketUpgrade(socket, 403, '入口或来源不匹配')
      return
    }
    const requestOrigin = `${protocol}//${hostHeader}`
    if (req.headers['sec-fetch-site'] === 'cross-site' || req.headers.origin !== requestOrigin) {
      rejectWebSocketUpgrade(socket, 403, '入口或来源不匹配')
      return
    }
    if (req.url !== '/api/mic/stream') {
      rejectWebSocketUpgrade(socket, 404, '未找到')
      return
    }
    const secure = entry.channel === 'lan'
    const deviceName = secure ? '__Host-deck' : 'deck_usb'
    const credential = cookieValue(req, deviceName)
    const getDevice = () => this.access.device(credential, entry.channel)
    const device = getDevice()
    if (!device) {
      rejectWebSocketUpgrade(socket, 401, '需要有效设备配对')
      return
    }
    if (!this.mic) {
      rejectWebSocketUpgrade(socket, 503, '麦克风桥接服务未启用')
      return
    }
    const ws = acceptWebSocketUpgrade(req, socket, head)
    if (!ws) return
    this.mic.attachSession(ws, device.id, () => Boolean(getDevice()))
  }

  async handle(entry: Entry, req: Req, res: Res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', csp)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Permissions-Policy', 'screen-wake-lock=(self), camera=(), microphone=(self), geolocation=()')
    try {
      const { hosts: allowedHosts, protocol } = allowedEntryHosts(entry)
      const hostHeader = req.headers.host
      if (!hostHeader || !allowedHosts.has(hostHeader)) throw new HttpError(403, '入口或来源不匹配')
      const requestOrigin = `${protocol}//${hostHeader}`
      if (req.headers['sec-fetch-site'] === 'cross-site'
        || (req.headers.origin !== undefined && req.headers.origin !== requestOrigin)) throw new HttpError(403, '入口或来源不匹配')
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
        if (req.headers.origin !== requestOrigin) throw new HttpError(403, '写入需要严格同源')
        const pairing = path === '/api/pair'
        if (!this.access.allow('post:' + ip, 55, 60_000) ||
            !this.access.allow(pairing ? 'pair-global' : 'write:' + (device?.id ?? ip), pairing ? 12 : 24, 60_000)) {
          throw new HttpError(429, '操作过于频繁')
        }
        const key = pairing ? nonce : credential
        if (!/^[\w-]{43}$/.test(key) || !equal(req.headers['x-csrf-token'], this.access.csrf(key, requestOrigin))) {
          throw new HttpError(403, '会话校验失败，请重新载入')
        }
        if (pairing) {
          if (device) throw new HttpError(409, '设备已配对')
          const input = await body(req)
          fields(input, ['code', 'label'])
          const issued = this.access.pair(input.code, input.label, entry.channel)
          if (!issued) throw new HttpError(403, '配对码无效或已过期')
          res.setHeader('Set-Cookie', [cookie(deviceName, issued, secure, 365 * 86400), cookie(nonceName, '', secure, 0)])
          return json(res, 200, { paired: true, csrf: this.access.csrf(issued, requestOrigin), mode: this.mode })
        }
        if (!device) throw new HttpError(401, '需要有效设备配对')
        const input = await body(req)
        if (path === '/api/focus') {
          fields(input, ['target'])
          return json(res, 200, await this.deck.focus(input.target, valid))
        }
        if (path === '/api/open-link') {
          fields(input, ['url'])
          return json(res, 200, await this.deck.openLink(input.url, valid))
        }
        if (path === '/api/items/refresh') {
          fields(input, [])
          const refreshed = await this.deck.refreshWorkItemsNow()
          if (!valid()) throw new HttpError(401, '设备已撤销')
          return json(res, 200, refreshed)
        }
        const pin = /^\/api\/items\/([A-Za-z0-9_-]{1,128})\/pin$/.exec(path)
        if (pin) {
          fields(input, ['pinned'])
          if (typeof input.pinned !== 'boolean') throw new HttpError(422, '缺少置顶状态')
          return json(res, 200, this.deck.setPin(pin[1], input.pinned))
        }
        const decide = /^\/api\/items\/([1-9]\d{0,14})\/decide$/.exec(path)
        if (decide) {
          fields(input, ['version', 'expectedVersion', 'lastEventId', 'questionEvent', 'questionFingerprint', 'answers'])
          const resolvedVersion = input.version ?? input.expectedVersion
          if (!Number.isSafeInteger(resolvedVersion)
            || (input.version !== undefined && input.expectedVersion !== undefined && input.version !== input.expectedVersion)
            || typeof input.lastEventId !== 'string'
            || typeof input.questionEvent !== 'string'
            || !Array.isArray(input.answers)
            || (input.questionFingerprint !== undefined && typeof input.questionFingerprint !== 'string')) {
            throw new HttpError(422, '缺少题目版本')
          }
          const decisionPayload: Decision = {
            version: resolvedVersion,
            lastEventId: input.lastEventId,
            questionEvent: input.questionEvent,
            ...(input.questionFingerprint !== undefined ? { questionFingerprint: input.questionFingerprint } : {}),
            answers: input.answers
          }
          const result = await this.deck.decide(Number(decide[1]), decisionPayload, valid)
          if ('conflict' in result) {
            return json(res, 409, {
              error: 'question_changed',
              message: '事项问题已更新或已处理，已拦截旧答复，请核对最新内容',
              ...result,
              snapshot: this.snapshotPayload()
            })
          }
          return json(res, 200, result)
        }
        throw new HttpError(404, '未找到')
      }
      if (path === '/api/bootstrap') {
        if (device) return json(res, 200, { paired: true, csrf: this.access.csrf(credential, requestOrigin), mode: this.mode })
        const issued = /^[\w-]{43}$/.test(nonce) ? nonce : token()
        res.setHeader('Set-Cookie', cookie(nonceName, issued, secure, 600))
        return json(res, 200, { paired: false, csrf: this.access.csrf(issued, requestOrigin), mode: this.mode })
      }
      if (path.startsWith('/api/')) {
        if (!device) throw new HttpError(401, '需要有效设备配对')
        if (path === '/api/snapshot' || path === '/api/state') {
          this.mic?.maybeRefresh()
          return json(res, 200, this.snapshotPayload())
        }
        if (path === '/api/work-items') {
          return json(res, 200, this.workItemsPayload())
        }
        if (path === '/api/mic/status') {
          if (!this.mic) {
            return json(res, 200, {
              supported: false, available: false, active: false, deviceName: null, sampleRate: 48000, level: 0, error: null
            })
          }
          const status = await this.mic.refreshDevices(true)
          if (!valid()) throw new HttpError(401, '设备已撤销')
          return json(res, 200, status)
        }
        if (path === '/api/events') {
          if (this.streams.size >= 24 || [...this.streams].filter(stream => stream.id === device.id).length >= 5) throw new HttpError(429, '连接数过多')
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' })
          const stream = { res, id: device.id, valid }
          this.streams.add(stream)
          res.on('close', () => this.remove(stream))
          res.write('retry: 3000\n\n')
          this.deck.clients(true)
          this.mic?.maybeRefresh()
          this.send(stream, 'snapshot', JSON.stringify(this.hotSnapshotPayload()))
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
      if (path.startsWith('/?')) {
        const query = new URLSearchParams(path.slice(2))
        const keys = [...query.keys()]
        if (keys.length === 1 && keys[0] === 'mic' && query.get('mic') === '1') {
          const data = await staticFile(join(this.dist, 'index.html'))
          res.writeHead(200, { 'Content-Type': types.html }).end(data)
          return
        }
        const pairToken = query.get('pair')
        if (pairToken === null || keys.some(key => key !== 'pair')) {
          throw new HttpError(404, '未找到')
        }
        if (entry.channel !== 'usb' || !isLoopbackAddress(req.socket.remoteAddress)) {
          throw new HttpError(403, '仅允许本机回环地址使用一次性直开链接')
        }
        if (!this.access.allow('launch:' + ip, 24, 60_000)) {
          throw new HttpError(429, '操作过于频繁')
        }
        const consumed = this.access.consumeLaunchToken(pairToken, entry.channel, Boolean(device))
        if (!consumed.ok) {
          throw new HttpError(401, '一次性直开链接无效或已过期，请重新运行 npm run open')
        }
        if (consumed.cookie) {
          res.setHeader('Set-Cookie', [cookie(deviceName, consumed.cookie, secure, 365 * 86400), cookie(nonceName, '', secure, 0)])
        }
        res.writeHead(302, { Location: '/' }).end()
        return
      }
      if (path === '/ca.crt') {
        if (!secure || !this.ca) throw new HttpError(404, '此入口无需根证书')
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
      if (error instanceof HttpError) return json(res, error.status, { error: error.message, ...(error.status === 409 ? { snapshot: this.snapshotPayload() } : {}) })
      json(res, 502, { error: 'Mac 或 Orca 请求失败，请在 Mac 核对' })
    }
  }
}
