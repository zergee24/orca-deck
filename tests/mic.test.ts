import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Access } from '../server/access.ts'
import { Deck } from '../server/deck.ts'
import { Web } from '../server/http.ts'
import { computePcm16Level, MicBridge, selectVirtualMicDevice, type AudioDeviceInfo } from '../server/mic.ts'
import { TelemetrySampler } from '../server/telemetry.ts'
import {
  computeWebSocketAccept,
  encodeClosePayload,
  encodeServerFrame,
  WS_OPCODE,
  WsFrameDecoder,
  WsProtocolError
} from '../server/ws.ts'
import { bot, stub } from './fixtures.ts'

function maskClientFrame(opcode: number, payload: Buffer, opts: { fin?: boolean; mask?: boolean; force64?: boolean } = {}): Buffer {
  const fin = opts.fin ?? true
  const masked = opts.mask ?? true
  const len = payload.length
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
  let header: Buffer
  if (!opts.force64 && len < 126) {
    header = Buffer.from([b0, (masked ? 0x80 : 0x00) | len])
  } else if (!opts.force64 && len < 65536) {
    header = Buffer.alloc(4)
    header[0] = b0
    header[1] = (masked ? 0x80 : 0x00) | 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = b0
    header[1] = (masked ? 0x80 : 0x00) | 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  if (!masked) return Buffer.concat([header, payload])
  const key = randomBytes(4)
  const maskedBody = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) maskedBody[i] = payload[i] ^ key[i & 3]
  return Buffer.concat([header, key, maskedBody])
}

class RawWsTestClient {
  readonly socket: Socket
  readonly decoder = new WsFrameDecoder({ requireMask: false })
  readonly events: Array<ReturnType<WsFrameDecoder['push']>[number]> = []
  private waiters: Array<() => void> = []
  closed = false

  constructor(socket: Socket, leftover: Buffer) {
    this.socket = socket
    socket.on('data', (chunk: Buffer) => {
      const parsed = this.decoder.push(chunk)
      if (parsed.length > 0) {
        this.events.push(...parsed)
        const pending = this.waiters.splice(0)
        for (const fn of pending) fn()
      }
    })
    socket.on('close', () => {
      this.closed = true
      const pending = this.waiters.splice(0)
      for (const fn of pending) fn()
    })
    if (leftover.length > 0) {
      const parsed = this.decoder.push(leftover)
      this.events.push(...parsed)
    }
  }

  sendText(text: string) {
    this.socket.write(maskClientFrame(WS_OPCODE.TEXT, Buffer.from(text, 'utf8')))
  }

  sendBinary(buf: Buffer) {
    this.socket.write(maskClientFrame(WS_OPCODE.BINARY, buf))
  }

  sendPing(buf: Buffer) {
    this.socket.write(maskClientFrame(WS_OPCODE.PING, buf))
  }

  sendClose(code = 1000, reason = '') {
    this.socket.write(maskClientFrame(WS_OPCODE.CLOSE, encodeClosePayload(code, reason)))
  }

  async nextEvent(timeoutMs = 3000) {
    if (this.events.length > 0) return this.events.shift()!
    return await new Promise<ReturnType<WsFrameDecoder['push']>[number] | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WS event')), timeoutMs)
      const check = () => {
        if (this.events.length > 0) {
          clearTimeout(timer)
          resolve(this.events.shift()!)
        } else if (this.closed) {
          clearTimeout(timer)
          resolve(null)
        } else {
          this.waiters.push(check)
        }
      }
      this.waiters.push(check)
    })
  }

  async waitClosed(timeoutMs = 3000) {
    if (this.closed) return
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for socket close')), timeoutMs)
      this.socket.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}

async function rawUpgrade(
  port: number,
  options: { path?: string; host?: string; origin?: string; cookie?: string; secFetchSite?: string } = {}
): Promise<{ status: number; headers: string; client?: RawWsTestClient }> {
  const key = randomBytes(16).toString('base64')
  const expectedAccept = computeWebSocketAccept(key)
  const path = options.path ?? '/api/mic/stream'
  const host = options.host ?? `127.0.0.1:${port}`
  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: ${host}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13'
  ]
  if (options.origin !== undefined) lines.push(`Origin: ${options.origin}`)
  if (options.cookie !== undefined) lines.push(`Cookie: ${options.cookie}`)
  if (options.secFetchSite !== undefined) lines.push(`Sec-Fetch-Site: ${options.secFetchSite}`)
  lines.push('', '')

  return await new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.write(lines.join('\r\n'))
    })
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx === -1) return
      socket.off('data', onData)
      const headerText = buf.subarray(0, idx).toString('utf8')
      const leftover = buf.subarray(idx + 4)
      const firstLine = headerText.split('\r\n')[0] ?? ''
      const statusMatch = /^HTTP\/1\.1 (\d{3})/.exec(firstLine)
      const status = statusMatch ? Number(statusMatch[1]) : 0
      if (status === 101) {
        assert.match(headerText, new RegExp(`Sec-WebSocket-Accept: ${expectedAccept.replace(/[+]/g, '\\+')}`))
        resolve({ status, headers: headerText, client: new RawWsTestClient(socket, leftover) })
      } else {
        socket.destroy()
        resolve({ status, headers: headerText })
      }
    }
    socket.on('data', onData)
  })
}

function createMockSinkBinary(dir: string, stateFile: string, devices: AudioDeviceInfo[]): string {
  const scriptPath = join(dir, 'mock-audio-sink.mjs')
  const script = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const stateFile = ${JSON.stringify(stateFile)};
const devices = ${JSON.stringify(devices)};
if (args.includes('--list-devices')) {
  process.stdout.write(JSON.stringify(devices) + '\\n');
  process.exit(0);
}
const sessionId = process.pid + '-' + Date.now();
appendFileSync(stateFile, JSON.stringify({ event: 'start', pid: process.pid, args }) + '\\n');
let totalBytes = 0;
const chunks = [];
process.stdin.on('data', chunk => {
  totalBytes += chunk.length;
  chunks.push(chunk);
  appendFileSync(stateFile, JSON.stringify({ event: 'pcm', pid: process.pid, bytes: chunk.length, hex: chunk.subarray(0, 16).toString('hex') }) + '\\n');
});
const finish = (reason) => {
  appendFileSync(stateFile, JSON.stringify({ event: 'exit', pid: process.pid, reason, totalBytes }) + '\\n');
  process.exit(0);
};
process.stdin.on('end', () => finish('eof'));
process.on('SIGTERM', () => finish('sigterm'));
process.on('SIGINT', () => finish('sigint'));
`
  writeFileSync(scriptPath, script, 'utf8')
  chmodSync(scriptPath, 0o700)
  return scriptPath
}

async function waitForCondition(fn: () => boolean, timeoutMs = 3000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

function readJsonLines(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => JSON.parse(l) as Record<string, unknown>)
}

test('RFC 6455 WsFrameDecoder handles masked short, 126, 127, fragmented + ping, and rejects unmasked/oversized frames', () => {
  const decoder = new WsFrameDecoder({ maxPayloadBytes: 128 * 1024, requireMask: true })

  // 1) Short text frame split across arbitrary byte boundaries
  const shortFrame = maskClientFrame(WS_OPCODE.TEXT, Buffer.from('hello mic', 'utf8'))
  assert.deepEqual(decoder.push(shortFrame.subarray(0, 3)), [])
  const shortEvents = decoder.push(shortFrame.subarray(3))
  assert.deepEqual(shortEvents, [{ type: 'text', data: 'hello mic' }])

  // 2) 126-length (16-bit extended) binary PCM frame (1920 bytes = 20ms @ 48kHz mono Int16)
  const pcm1920 = Buffer.alloc(1920)
  for (let i = 0; i < 960; i++) pcm1920.writeInt16LE((i * 17) % 32767, i * 2)
  const mediumFrame = maskClientFrame(WS_OPCODE.BINARY, pcm1920)
  const mediumEvents = decoder.push(mediumFrame)
  assert.equal(mediumEvents.length, 1)
  assert.equal(mediumEvents[0].type, 'binary')
  assert.deepEqual(mediumEvents[0].data, pcm1920)

  // 3) 127-length (64-bit extended) binary frame (70KB)
  const big70k = randomBytes(70_000)
  const bigFrame = maskClientFrame(WS_OPCODE.BINARY, big70k, { force64: true })
  const bigEvents = decoder.push(bigFrame)
  assert.equal(bigEvents.length, 1)
  assert.equal(bigEvents[0].type, 'binary')
  assert.deepEqual(bigEvents[0].data, big70k)

  // 4) Fragmented text message with interleaved Ping control frame
  const frag1 = maskClientFrame(WS_OPCODE.TEXT, Buffer.from('{"type":', 'utf8'), { fin: false })
  const ping = maskClientFrame(WS_OPCODE.PING, Buffer.from('hb', 'utf8'))
  const frag2 = maskClientFrame(WS_OPCODE.CONTINUATION, Buffer.from('"ping"}', 'utf8'), { fin: true })
  const interleaved = decoder.push(Buffer.concat([frag1, ping, frag2]))
  assert.equal(interleaved.length, 2)
  assert.equal(interleaved[0].type, 'ping')
  assert.equal(interleaved[0].data.toString('utf8'), 'hb')
  assert.deepEqual(interleaved[1], { type: 'text', data: '{"type":"ping"}' })

  // 5) Unmasked client frame must throw WsProtocolError(1002)
  const unmasked = maskClientFrame(WS_OPCODE.TEXT, Buffer.from('bad'), { mask: false })
  assert.throws(
    () => decoder.push(unmasked),
    (err: unknown) => err instanceof WsProtocolError && err.code === 1002
  )

  // 6) Oversized frame (>128KB) must throw WsProtocolError(1009)
  const strictDecoder = new WsFrameDecoder({ maxPayloadBytes: 1024, requireMask: true })
  const oversized = maskClientFrame(WS_OPCODE.BINARY, Buffer.alloc(2048))
  assert.throws(
    () => strictDecoder.push(oversized),
    (err: unknown) => err instanceof WsProtocolError && err.code === 1009
  )

  // 7) Server frame encoder round-trip via unmasked decoder
  const serverDecoder = new WsFrameDecoder({ requireMask: false })
  const encoded = encodeServerFrame(WS_OPCODE.TEXT, Buffer.from('{"type":"ready"}', 'utf8'))
  assert.deepEqual(serverDecoder.push(encoded), [{ type: 'text', data: '{"type":"ready"}' }])
})

test('selectVirtualMicDevice matches BlackHole 2ch strictly by default and ignores unrelated virtual devices', () => {
  const otherVirtual: AudioDeviceInfo = {
    id: 10, uid: 'other-virt', name: 'MeetingVirtualAudio', outputChannels: 2, inputChannels: 2, sampleRate: 48000, isVirtual: true
  }
  const speakers: AudioDeviceInfo = {
    id: 11, uid: 'built-in', name: 'Built-in Speakers', outputChannels: 2, inputChannels: 0, sampleRate: 48000, isVirtual: false
  }
  const blackhole: AudioDeviceInfo = {
    id: 12, uid: 'BlackHole2ch_UID', name: 'BlackHole 2ch', outputChannels: 2, inputChannels: 2, sampleRate: 48000, isVirtual: true
  }

  assert.equal(selectVirtualMicDevice([otherVirtual, speakers]), null)
  assert.equal(selectVirtualMicDevice([otherVirtual, speakers, blackhole])?.name, 'BlackHole 2ch')
  // Explicit user override via ORCA_DECK_MIC_DEVICE is respected
  assert.equal(selectVirtualMicDevice([otherVirtual, speakers], 'MeetingVirtualAudio')?.name, 'MeetingVirtualAudio')

  // PCM16 RMS level sanity check
  assert.equal(computePcm16Level(Buffer.alloc(1920)), 0)
  const loud = Buffer.alloc(1920)
  for (let i = 0; i < 960; i++) loud.writeInt16LE(Math.round(Math.sin(i * 0.2) * 16000), i * 2)
  const level = computePcm16Level(loud)
  assert(level > 0.5 && level <= 1, `expected loud level > 0.5, got ${level}`)
})

test('WebSocket /api/mic/stream enforces 401 unpaired, 403 cross-origin/host, Ping-Pong, PCM bridge, single-active takeover, and 0-process cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-mic-test-'))
  const stateFile = join(dir, 'sink-events.jsonl')
  const devices: AudioDeviceInfo[] = [
    { id: 1, uid: 'dac', name: 'USB DAC', outputChannels: 2, inputChannels: 0, sampleRate: 48000, isVirtual: false },
    { id: 2, uid: 'bh2ch', name: 'BlackHole 2ch', outputChannels: 2, inputChannels: 2, sampleRate: 48000, isVirtual: true }
  ]
  const mockBin = createMockSinkBinary(dir, stateFile, devices)

  const access = new Access(dir)
  const mocked = stub([bot], [])
  const deck = new Deck(mocked.cli, dir, () => web.broadcast(), undefined, undefined, new TelemetrySampler({ codexDirs: [], agyDirs: [], claudeDirs: [] }))
  const mic = new MicBridge({
    configDir: dir,
    platform: 'darwin',
    env: { ORCA_DECK_AUDIO_SINK_BIN: mockBin },
    onStatusChange: () => web.broadcast(),
    heartbeatTimeoutMs: 4000,
    sinkExitTimeoutMs: 500
  })
  const web = new Web(deck, access, join(process.cwd(), 'dist'), undefined, 'adb', mic)
  let origin = ''
  const server = createServer((req, res) => void web.handle({ channel: 'usb', origin }, req, res))
  server.on('upgrade', (req, socket, head) => web.handleUpgrade({ channel: 'usb', origin }, req, socket, head))

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  origin = `http://127.0.0.1:${port}`

  try {
    // 1) Unpaired /api/bootstrap must NOT leak mic status
    const bootRes = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/api/bootstrap', headers: { Host: `127.0.0.1:${port}` } }, res => {
        const chunks: Buffer[] = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) }))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(bootRes.status, 200)
    assert.equal('mic' in bootRes.body, false)

    // Pair two devices
    const pair1 = access.pair(access.pairCode().code, 'Tablet-A', 'usb')!
    const pair2 = access.pair(access.pairCode().code, 'Tablet-B', 'usb')!
    const cookie1 = `deck_usb=${pair1}`
    const cookie2 = `deck_usb=${pair2}`

    // 2) Security rejections: unpaired -> 401, cross-origin -> 403, cross-site -> 403, bad host -> 403
    assert.equal((await rawUpgrade(port, { origin })).status, 401)
    assert.equal((await rawUpgrade(port, { origin, cookie: 'deck_usb=invalid' })).status, 401)
    assert.equal((await rawUpgrade(port, { origin: 'https://evil.example', cookie: cookie1 })).status, 403)
    assert.equal((await rawUpgrade(port, { origin, cookie: cookie1, secFetchSite: 'cross-site' })).status, 403)
    assert.equal((await rawUpgrade(port, { host: 'evil.example:3722', origin: 'http://evil.example:3722', cookie: cookie1 })).status, 403)
    assert.equal((await rawUpgrade(port, { origin, cookie: cookie1, path: '/api/other' })).status, 404)

    // Before opening mic, zero audio-sink child processes have been spawned
    assert.equal(readJsonLines(stateFile).length, 0)

    // 3) Connect Tablet-A, verify Ping -> Pong, send config, verify ready & PCM forwarding
    const conn1 = await rawUpgrade(port, { origin, cookie: cookie1 })
    assert.equal(conn1.status, 101)
    const ws1 = conn1.client!

    ws1.sendPing(Buffer.from('ping-check', 'utf8'))
    const pongEvt = await ws1.nextEvent()
    assert.equal(pongEvt?.type, 'pong')
    assert.equal(pongEvt.data.toString('utf8'), 'ping-check')

    ws1.sendText(JSON.stringify({ type: 'config', sampleRate: 48000, channels: 1 }))
    const readyEvt = await ws1.nextEvent()
    assert.equal(readyEvt?.type, 'text')
    assert.deepEqual(JSON.parse(readyEvt.data), {
      type: 'ready',
      deviceName: 'BlackHole 2ch',
      sampleRate: 48000,
      channels: 1
    })

    // Send a loud Int16 PCM frame
    const pcmFrame = Buffer.alloc(1920)
    for (let i = 0; i < 960; i++) pcmFrame.writeInt16LE(Math.round(Math.sin(i * 0.25) * 14000), i * 2)
    ws1.sendBinary(pcmFrame)

    await waitForCondition(() => readJsonLines(stateFile).some(e => e.event === 'pcm' && e.bytes === 1920))
    const sinkEvents1 = readJsonLines(stateFile)
    const start1 = sinkEvents1.find(e => e.event === 'start')!
    assert.deepEqual(start1.args, ['--device', 'BlackHole 2ch', '--sample-rate', '48000', '--channels', '1'])
    const pcmEvent1 = sinkEvents1.find(e => e.event === 'pcm')!
    assert.equal(pcmEvent1.hex, pcmFrame.subarray(0, 16).toString('hex'))
    assert.equal(mic.status().active, true)
    assert(mic.status().level > 0.2, `expected active mic level > 0.2, got ${mic.status().level}`)

    // 4) Single-active takeover by Tablet-B must close Tablet-A (4000) and cleanly exit child 1
    const conn2 = await rawUpgrade(port, { origin, cookie: cookie2 })
    assert.equal(conn2.status, 101)
    const ws2 = conn2.client!
    ws2.sendText(JSON.stringify({ type: 'config', sampleRate: 44100, channels: 1 }))

    const readyEvt2 = await ws2.nextEvent()
    assert.equal(readyEvt2?.type, 'text')
    assert.deepEqual(JSON.parse(readyEvt2.data), {
      type: 'ready',
      deviceName: 'BlackHole 2ch',
      sampleRate: 44100,
      channels: 1
    })

    const closeEvt1 = await ws1.nextEvent()
    assert.equal(closeEvt1?.type, 'close')
    assert.equal(closeEvt1.code, 4000)
    await ws1.waitClosed()

    await waitForCondition(() => readJsonLines(stateFile).some(e => e.event === 'exit' && e.pid === start1.pid && e.reason === 'eof'))

    // 5) Wait for child 2 startup, then stopping Tablet-B sends EOF to child 2, exits cleanly (0 processes left), resets status
    await waitForCondition(() => readJsonLines(stateFile).filter(e => e.event === 'start').length >= 2)
    const start2 = readJsonLines(stateFile).filter(e => e.event === 'start')[1]!
    ws2.sendText(JSON.stringify({ type: 'stop' }))
    await ws2.waitClosed()
    await waitForCondition(() => readJsonLines(stateFile).some(e => e.event === 'exit' && e.pid === start2.pid && e.reason === 'eof'))
    assert.equal(mic.status().active, false)
    assert.equal(mic.status().level, 0)

    // 6) Revoking a paired device immediately terminates its active mic session and exits the audio sink child
    const conn3 = await rawUpgrade(port, { origin, cookie: cookie2 })
    assert.equal(conn3.status, 101)
    const ws3 = conn3.client!
    ws3.sendText(JSON.stringify({ type: 'config', sampleRate: 48000, channels: 1 }))
    const readyEvt3 = await ws3.nextEvent()
    assert.equal(readyEvt3?.type, 'text')
    assert.equal(JSON.parse(readyEvt3.data).type, 'ready')
    await waitForCondition(() => readJsonLines(stateFile).filter(e => e.event === 'start').length >= 3)
    const start3 = readJsonLines(stateFile).filter(e => e.event === 'start')[2]!
    const tabletB = access.list().find(d => d.label === 'Tablet-B')!
    assert.equal(web.revoke(tabletB.id), true)
    await ws3.waitClosed()
    await waitForCondition(() => readJsonLines(stateFile).some(e => e.event === 'exit' && e.pid === start3.pid && e.reason === 'eof'))
    assert.equal(mic.status().active, false)
  } finally {
    await mic.stop()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('WebSocket /api/mic/stream returns no_virtual_device when BlackHole 2ch is absent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-mic-novirt-'))
  const stateFile = join(dir, 'sink-events.jsonl')
  const devices: AudioDeviceInfo[] = [
    { id: 1, uid: 'dac', name: 'USB DAC', outputChannels: 2, inputChannels: 0, sampleRate: 48000, isVirtual: false },
    { id: 2, uid: 'meeting', name: 'OtherVirtualAudio', outputChannels: 2, inputChannels: 2, sampleRate: 48000, isVirtual: true }
  ]
  const mockBin = createMockSinkBinary(dir, stateFile, devices)

  const access = new Access(dir)
  const mocked = stub([bot], [])
  const deck = new Deck(mocked.cli, dir, () => web.broadcast(), undefined, undefined, new TelemetrySampler({ codexDirs: [], agyDirs: [], claudeDirs: [] }))
  const mic = new MicBridge({
    configDir: dir,
    platform: 'darwin',
    env: { ORCA_DECK_AUDIO_SINK_BIN: mockBin },
    onStatusChange: () => web.broadcast()
  })
  const web = new Web(deck, access, join(process.cwd(), 'dist'), undefined, 'adb', mic)
  let origin = ''
  const server = createServer((req, res) => void web.handle({ channel: 'usb', origin }, req, res))
  server.on('upgrade', (req, socket, head) => web.handleUpgrade({ channel: 'usb', origin }, req, socket, head))

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  origin = `http://127.0.0.1:${port}`

  try {
    const cookie = `deck_usb=${access.pair(access.pairCode().code, 'Tablet', 'usb')!}`
    const conn = await rawUpgrade(port, { origin, cookie })
    assert.equal(conn.status, 101)
    const ws = conn.client!
    ws.sendText(JSON.stringify({ type: 'config', sampleRate: 48000, channels: 1 }))

    const errEvt = await ws.nextEvent()
    assert.equal(errEvt?.type, 'text')
    const payload = JSON.parse(errEvt.data)
    assert.equal(payload.type, 'error')
    assert.equal(payload.code, 'no_virtual_device')
    await ws.waitClosed()

    assert.equal(mic.status().available, false)
    assert.equal(mic.status().active, false)
    assert.equal(readJsonLines(stateFile).length, 0)
  } finally {
    await mic.stop()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})
