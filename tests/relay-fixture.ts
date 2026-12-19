import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
import { token } from '../server/access.ts'
import { sendAdminCommand } from '../server/manage.ts'
import { MicBridge } from '../server/mic.ts'
import { startDeckServer } from '../server/runtime.ts'
import { bot, item, stub } from './fixtures.ts'

export async function until(fn: () => boolean | Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await pause(25)
  }
  assert.fail('Condition not reached: ' + fn.toString())
}

export async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'deck-r-'))
  const secret = token()
  const frames: string[] = []
  const env = { ORCA_DECK_DIR: dir, ORCA_RELAY_HOST_SECRET: secret, ORCA_RELAY_MASTER_KEY: token() }
  const child = fork(new URL('./relay-process.ts', import.meta.url), [], { env, execArgv: [] })
  child.on('message', msg => { if (typeof msg === 'object' && msg && 'frame' in msg) frames.push(String(msg.frame)) })
  const [{ port }] = await once(child, 'message')
  const origin = 'http://127.0.0.1:' + port
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const usbPort = (probe.address() as AddressInfo).port
  probe.close()
  await once(probe, 'close')
  const sink = join(dir, 'sink.mjs')
  // Use a pipe reader instead of opening any CoreAudio device. Report sample counts, never record audio.
  const counts = join(dir, 'counts')
  writeFileSync(counts, '')
  writeFileSync(sink, '#!' + process.execPath + '\n' + [
    'import { appendFileSync } from "node:fs"',
    'const mark = value => appendFileSync(' + JSON.stringify(counts) + ', value)',
    'if (process.argv.includes("--list-devices")) {',
    '  console.log(JSON.stringify([{ id: 1, uid: "test", name: "BlackHole 2ch", inputChannels: 2, outputChannels: 2, sampleRate: 48000, isVirtual: true }]))',
    '} else {',
    '  if (process.argv[3] !== "BlackHole 2ch") process.exit(1)',
    '  mark("+")',
    '  process.stdin.on("data", b => { if (b.length >= 256 && b.some(v => v)) mark(".") })',
    '  process.stdin.on("end", () => mark("-"))',
    '}'
  ].join('\n'), { mode: 0o700 })
  const mic = new MicBridge({ configDir: dir, platform: 'darwin', env: { ORCA_DECK_AUDIO_SINK_BIN: sink } })
  const bots = [bot, ...['星图', '云帆', '望远镜', '罗盘', '时钟'].map((name, i) => ({ id: 'demo' + i, name }))]
  const mocked = stub(bots, bots.map((b, i) => ({
    bot: b.name, botHome: true, worktreeId: b.id, agents: [{
      terminalHandle: 'term_' + i, displayName: ['阅读清单', '编排图册', '绘制航线', '整理观测笔记', '检查坐标', '记录时间'][i],
      state: ['waiting', 'working', 'working', 'done', 'done', 'waiting'][i], updatedAt: Date.now()
    }]
  })))
  const runtime = await startDeckServer({
    dir, env, argv: ['--mode', 'browser', '--port', String(usbPort)], orca: mocked.cli, mic, startDeckLoop: false, log: () => {}
  })
  const admin = async (cmd: string) => JSON.parse(await sendAdminCommand(dir, 'relay ' + cmd))
  const deck = runtime.deck
  let lens = 0, shell = 0
  runtime.contextLens.setClientsActive = active => { if (active) lens++ }
  deck.focus = deck.openLink = async () => { shell++; throw new Error('Unexpected shell command') }
  async function seed(version: number) {
    mocked.current(item(version))
    await deck.refreshWorkItemsNow()
    deck.snapshot.contextLens = { ...deck.snapshot.contextLens!, active: true, permissionMissing: true, reason: 'PrivateWindowMarker' }
    deck.syncSignals()
    deck.snapshot.signals!.items = [{
      id: 'weather', group: '观测站', title: '云层观测', headline: '今日天空晴朗', status: 'ok', effectiveStatus: 'ok',
      activeDays: 'daily', priority: 1, staleAfterSec: 600, effectiveStaleAfterSec: 600, updatedAt: Date.now(),
      metrics: [], alerts: [], deepLink: 'https://example.org/sky'
    }]
  }
  const stop = async () => {
    try {
      await runtime.stop()
      assert.equal(lens, 0)
      assert.equal(shell, 0)
    } finally {
      if (child.connected) child.disconnect()
      rmSync(dir, { recursive: true, force: true })
    }
  }
  try {
    assert.equal((await admin('status')).enabled, false)
    await mic.refreshDevices(true)
    await deck.tick()
    await seed(3)
    const { deckId } = await admin('setup ' + origin)
    await until(async () => (await admin('status')).online)
    assert(deckId)
    return { dir, env, secret, origin, deckId, frames, admin, runtime, mic, mocked, seed, stop,
      counts: () => readFileSync(counts, 'utf8') }
  } catch (error) { await stop(); throw error }
}
