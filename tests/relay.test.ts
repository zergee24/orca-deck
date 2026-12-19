import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { get } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createRelay } from '../relay/index.ts'
import { channel, clientProof, derive, hello, hostProof, importKeys, ephemeral, nonce, sign, type Device, type Frame, type Pair } from '../shared/relay.ts'
import { fixture, until } from './relay-fixture.ts'

type Fixture = Awaited<ReturnType<typeof fixture>>

async function socket(f: Fixture, role = 'client') {
  const ws = new WebSocket(f.origin.replace('http:', 'ws:') + '/ws/' + role)
  const inbox: any[] = []
  ws.onmessage = event => inbox.push(JSON.parse(event.data))
  await until(() => ws.readyState === WebSocket.OPEN)
  async function next(t: string) {
    await until(() => inbox.length > 0 || ws.readyState === WebSocket.CLOSED)
    const msg = inbox.shift()
    assert.equal(msg?.t, t)
    return msg
  }
  return {
    ws, next, inbox,
    send: (msg: object) => ws.send(JSON.stringify({ deckId: f.deckId, ...msg })),
    closed: () => until(() => ws.readyState === WebSocket.CLOSED)
  }
}
type Link = Awaited<ReturnType<typeof socket>>

async function pair(f: Fixture) {
  const { url, expiresAt } = await f.admin('pair')
  const data: Pair = JSON.parse(Buffer.from(url.split('#pair=')[1], 'base64url').toString())
  assert.equal(data.c.length, 12)
  assert(expiresAt <= Date.now() + 300000 && expiresAt > Date.now() + 290000)
  const link = await socket(f)
  link.send({ t: 'join' })
  await link.next('challenge')
  const local = await ephemeral(), nonceC = nonce()
  const init = { t: 'pair_init', nonceC, clientPub: local.pub, proof: await sign(data.c, clientProof(data, local.pub, nonceC)) }
  link.send(init)
  const ack = await link.next('pair_ack')
  assert(ack.proofH === await sign(data.c, hostProof(data, local.pub, nonceC, ack.deviceId, ack.nonceH)))
  const keys = await importKeys(await derive(local.privateKey, data.p, data.d, ack.deviceId, nonceC, ack.nonceH))
  link.ws.close()
  await link.closed()
  const repeat = await socket(f)
  repeat.send({ t: 'join' })
  await repeat.next('challenge')
  repeat.send(init)
  await repeat.next('pair_failed')
  await repeat.closed()
  return { deckId: data.d, deviceId: ack.deviceId, keys }
}

async function auth(f: Fixture, device: Device) {
  const link = await socket(f)
  link.send({ t: 'join' })
  const { sid } = await link.next('challenge')
  const n = nonce(), at = Date.now()
  const proof = await sign(device.keys.auth, hello('client', f.deckId, device.deviceId, sid, n, at))
  return { ...link, sid, msg: { t: 'client_hello', deviceId: device.deviceId, at, n, proof } }
}
async function connect(f: Fixture, device: Device, alter?: (frame: Frame) => void) {
  const link = await auth(f, device)
  link.send(link.msg)
  const ack = await link.next('welcome')
  assert(ack.proof === await sign(device.keys.auth, hello('host', f.deckId, device.deviceId, link.sid, link.msg.n, link.msg.at)))
  const sent: Frame[] = []
  const tunnel = channel(device, link.sid, 'c2h', frame => {
    sent.push(frame)
    alter?.(frame)
    link.send(frame)
  }, () => assert.fail('send failed'))
  async function receive(type: string) {
    for (;;) {
      const data = await tunnel.receive(await link.next('enc'))
      if (!data) continue
      assert(!JSON.stringify(data).includes('contextLens'))
      if (data.type === type) return data
    }
  }
  const { snapshot } = await receive('snapshot')
  assert.equal(snapshot.channel, 'relay')
  assert.equal(snapshot.items[0].title, '隔离测试事项')
  assert(!('workItems' in snapshot) && !('orchestrationGoals' in snapshot))
  return { ...link, tunnel, sent, receive }
}

test('Relay serves only the exact service worker path with strict headers', async t => {
  const relay = createRelay(randomUUID(), 'public')
  t.after(relay.stop)
  relay.server.listen(0, '127.0.0.1')
  await once(relay.server, 'listening')
  const port = (relay.server.address() as AddressInfo).port
  const origin = 'http://127.0.0.1:' + port
  const sw = await fetch(origin + '/sw.js')
  assert.equal(sw.status, 200)
  assert.equal(sw.headers.get('content-type'), 'text/javascript; charset=utf-8')
  assert.equal(sw.headers.get('cache-control'), 'no-store')
  assert.equal(sw.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(sw.headers.get('referrer-policy'), 'no-referrer')
  assert.match(sw.headers.get('content-security-policy')!, /worker-src 'self' blob:;/)
  assert.match(sw.headers.get('content-security-policy')!, /frame-ancestors 'none'/)
  assert.match(sw.headers.get('permissions-policy')!, /camera=\(\)/)
  assert.equal(await sw.text(), readFileSync('public/sw.js', 'utf8'))
  for (const path of ['/sw.js?', '/sw.js?v=8', '/sw.js/', '/sw.js.map', '/other.js', '/ws/host']) {
    // Send the raw target, including a trailing empty query.
    const [response] = await once(get({ hostname: '127.0.0.1', port, path }), 'response')
    response.resume()
    assert.equal(response.statusCode, 404, path)
  }
  for (const method of ['HEAD', 'POST']) {
    assert.equal((await fetch(origin + '/sw.js', { method })).status, 405)
  }
})

test('Relay health, route allowlist, host HMAC, latest host, deck isolation, capacity and frame cap', async t => {
  assert.throws(() => createRelay(''), /required/)
  const f = await fixture()
  t.after(f.stop)
  assert.deepEqual(await (await fetch(f.origin + '/healthz')).json(), { ok: true })
  for (const path of ['/api/snapshot', '/admin', '/server/ws.ts', '/healthz?extra', '/ws/client?secret=x']) {
    assert.equal((await fetch(f.origin + path)).status, 404)
  }
  const other = randomUUID()
  async function host(secret?: string) {
    const h = await socket(f, 'host')
    const { challenge } = await h.next('host_challenge')
    h.send({ t: 'host_auth', deckId: other, proof: secret && await sign(secret, 'host|' + other + '|' + challenge) })
    return h
  }
  for (const wrong of [undefined, nonce()]) await (await host(wrong)).closed()
  const old = await host(f.secret)
  await old.next('ready')
  const h = await host(f.secret)
  await h.next('ready')
  await old.closed()
  const clients: Link[] = []
  for (let i = 0; i < 8; i++) {
    const client = await socket(f)
    client.send({ t: 'join', deckId: other })
    clients.push(client)
    assert.equal((await h.next('joined')).deckId, other)
  }
  const ninth = await socket(f)
  ninth.send({ t: 'join', deckId: other })
  await ninth.closed()
  clients[0].ws.send('x'.repeat(512 * 1024 + 1))
  await clients[0].closed()
  clients[1].send({ t: 'enc' })
  await clients[1].closed()
  assert.equal((await f.admin('status')).online, true)
  h.ws.close()
  await Promise.all(clients.map(c => c.closed()))
})

test('Relay pair validates minutes in the CLI and milliseconds on the admin socket', async t => {
  const f = await fixture()
  t.after(f.stop)
  for (const ttl of [60_000, 1_800_000]) {
    const start = Date.now()
    const { expiresAt } = await f.admin('pair ' + ttl)
    assert(expiresAt >= start + ttl && expiresAt <= Date.now() + ttl)
  }
  for (const arg of ['59999', '1800001', '1860000', '30m', 'NaN', '6e4', '60000.5', '60000 extra']) {
    const result = await f.admin('pair ' + arg)
    assert(result.error && !result.url && !result.expiresAt, arg)
  }

  const cli = (...args: string[]) => promisify(execFile)(process.execPath, ['server/manage.ts', 'relay', 'pair', ...args], {
    env: { ...process.env, ORCA_DECK_DIR: f.dir }, encoding: 'utf8'
  })
  assert((await cli()).stdout.includes('五分钟内单次有效'))
  assert((await cli('--ttl', '30m')).stdout.includes('30分钟内单次有效'))
  for (const args of [['--ttl'], ['--ttl', '31m'], ['--ttl', '0m'], ['--ttl', '1.5m'], ['--ttl', '30'],
    ['--ttl', '1m', '--ttl', '2m'], ['--other', '1m'], ['60000']]) {
    await assert.rejects(cli(...args), /relay pair \[--ttl/)
  }
})

test('Relay single use, encrypted cold data, no Mac shell, per-session replay, modified byte, revoke and off', async t => {
  const f = await fixture()
  t.after(f.stop)
  const device = await pair(f)
  for (const name of ['devices.json', 'relay-keys.json', 'config.json']) {
    const file = join(f.dir, name)
    const content = readFileSync(file, 'utf8')
    assert(!content.includes(f.secret) && !content.includes(f.env.ORCA_RELAY_MASTER_KEY))
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }
  const first = await connect(f, device)
  for (const path of ['focus', 'open-link', 'deepLink', 'contextLens']) {
    first.tunnel.send({ type: 'request', id: 1, path, body: { url: 'https://example.org/' } })
    assert.equal((await first.receive('response')).status, 403)
  }
  first.tunnel.send({ type: 'request', id: 2, path: 'work-items' })
  assert.equal((await first.receive('response')).data.workItems[0].number, 1701)
  first.send(first.sent[0])
  await first.closed()
  const stale = await auth(f, device)
  assert.notEqual(stale.sid, first.sid)
  stale.send(first.msg)
  await stale.closed()
  assert.equal(stale.inbox.length, 0)
  const other = await connect(f, device)
  other.send(first.sent[0])
  await other.closed()
  const corrupt = await connect(f, device, frame => {
    const bytes = Buffer.from(frame.ct, 'base64url')
    bytes[0] ^= 1
    frame.ct = bytes.toString('base64url')
  })
  corrupt.tunnel.send({ type: 'request', id: 1, path: 'work-items' })
  await corrupt.closed()
  assert.equal(corrupt.inbox.length, 0)
  const connected = await connect(f, device)
  assert((await f.admin('revoke ' + device.deviceId)).revoked)
  await connected.next('revoked')
  await connected.closed()
  const denied = await auth(f, device)
  denied.send(denied.msg)
  await denied.next('revoked')
  await denied.closed()
  const nextDevice = await pair(f)
  const live = await connect(f, nextDevice)
  assert.equal((await f.admin('off')).enabled, false)
  await live.next('revoked')
  await live.closed()
  assert.deepEqual(await f.admin('devices'), [])
})

test('Relay hot changes bypass coalescing, MIC is owned and released per connection', async t => {
  const f = await fixture()
  t.after(f.stop)
  const one = await connect(f, await pair(f))
  const two = await connect(f, await pair(f))
  const config = { type: 'mic', id: 'one', control: { type: 'config', sampleRate: 48000, channels: 1 } }
  one.tunnel.send(config)
  assert.equal((await one.receive('mic')).data.type, 'ready')
  two.tunnel.send({ ...config, id: 'two' })
  assert.equal((await two.receive('mic')).data.code, 'busy')
  two.ws.close()
  await two.closed()
  assert.equal(f.mic.status().active, true)
  f.runtime.deck.syncContextLens()
  await pause(80)
  assert.equal(one.inbox.length, 0)
  const started = Date.now()
  f.runtime.deck.snapshot.signals!.items[0].effectiveStatus = 'error'
  f.runtime.deck.syncSignals()
  assert.equal((await one.receive('snapshot')).snapshot.signals.items[0].effectiveStatus, 'error')
  assert(Date.now() - started < 100)
  for (let i = 0; i < 10; i++) {
    f.runtime.deck.snapshot.telemetry!.totalTokPerSec = i
    f.runtime.deck.syncSignals()
  }
  await pause(300)
  assert.equal(one.inbox.length, 0)
  assert.equal((await one.receive('snapshot')).snapshot.telemetry.totalTokPerSec, 9)
  assert(Date.now() - started >= 1450)
  one.ws.close()
  await until(() => !f.mic.status().active)
})

test('Relay large snapshots split into authenticated frames and reject nonsequential responses', async () => {
  const keys = await importKeys(crypto.getRandomValues(new Uint8Array(32)))
  const device = { deckId: randomUUID(), deviceId: randomUUID(), keys }
  const frames: Frame[] = []
  const sid = nonce()
  const host = channel(device, sid, 'h2c', frame => frames.push(frame), () => assert.fail())
  const tablet = channel(device, sid, 'c2h', () => assert.fail(), () => assert.fail())
  const value = { long: '示例'.repeat(90000) }
  host.send(value)
  await until(() => !host.pending)
  assert.equal(frames.length, 2)
  for (const frame of frames) assert(Buffer.byteLength(JSON.stringify(frame)) < 512 * 1024)
  await assert.rejects(tablet.receive(frames[1]))
  assert.equal(await tablet.receive(frames[0]), undefined)
  assert.deepEqual(await tablet.receive(frames[1]), value)
  await assert.rejects(tablet.receive(frames[0]))
})
