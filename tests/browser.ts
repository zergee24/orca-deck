import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { emptyContextLensSnapshot, emptySignalsSnapshot } from '../shared/types.ts'
import { Access } from '../server/access.ts'
import { Deck } from '../server/deck.ts'
import { Web } from '../server/http.ts'
import { MicBridge } from '../server/mic.ts'
import { readSignalsSnapshot } from '../server/signals.ts'
import { TelemetrySampler } from '../server/telemetry.ts'
import { aggregateWorkItems } from '../server/items.ts'
import { bot, chat, item, stub, worktree } from './fixtures.ts'

const directory = mkdtempSync(join(tmpdir(), 'deck-browser-'))
const at = Date.now()
const agent = (
  name: string,
  offset: number,
  state: string,
  unread = false,
  sortAt?: number,
  extra: Record<string, unknown> = {}
) => ({
  terminalHandle: 'term_' + name, displayName: name, state, updatedAt: at - offset, activity: { unread, sortAt }, ...extra
})
const active = { id: 'active', name: '运行卡' }
const fault = { id: 'fault', name: '故障卡' }
const waitBot = { id: 'waiting', name: '等待卡' }
const unread = { id: 'unread', name: '未读卡' }
const empty = { id: 'empty', name: '空闲卡' }
const home = (owner: typeof bot, agents: ReturnType<typeof agent>[]) =>
  ({ bot: owner.name, botHome: true, worktreeId: owner.id, agents })
const mocked = stub([bot, active, fault, waitBot, unread, empty], [
  home(bot, [
    agent('needsRunning', 0, 'working', false, undefined, { toolName: 'edit_file', stateStartedAt: at - 3 * 60_000 }),
    agent('needsError', 1, 'error')
  ]),
  home(active, [agent('idle', 0, 'done'), agent('unread', 0, 'done', true), agent('wait', 0, 'waiting'),
    agent('activeError', 0, 'error'),
    agent('older', 2000, 'running', true, undefined, { toolName: 'search', stateStartedAt: at - 4 * 60_000 }),
    agent('newest', 5000, 'working', true, at - 1000, { toolName: 'execute', stateStartedAt: at - 2 * 60_000 })]),
  home(fault, [agent('fault', 0, 'error')]),
  home(waitBot, [agent('waitOnly', 0, 'waiting')]),
  home(unread, [agent('unreadOnly', 0, 'done', true)]),
  home(empty, []),
  { workspaceKind: 'git', worktreeId: worktree, displayName: '独立测试工作区', sidebarStatus: 'working', agents: [] }
], {
  codex: {
    status: 'ok', updatedAt: at, session: null,
    weekly: { usedPercent: 13, windowMinutes: 10080, resetsAt: at + 3 * 86_400_000 }
  },
  antigravity: {
    status: 'ok', updatedAt: at,
    session: { usedPercent: 6, windowMinutes: 300, resetsAt: at + 3 * 3_600_000 },
    weekly: { usedPercent: 82, windowMinutes: 10080, resetsAt: at + 2 * 86_400_000 },
    buckets: [
      { id: 'gemini-weekly', group: 'Gemini Models', windowName: 'Weekly Limit Remaining', usedPercent: 82, windowMinutes: 10080, resetsAt: at + 2 * 86_400_000 },
      { id: 'gemini-5h', group: 'Gemini Models', windowName: 'Five Hour Limit Remaining', usedPercent: 6, windowMinutes: 300, resetsAt: at + 3 * 3_600_000 },
      { id: '3p-weekly', group: 'Claude and GPT models', windowName: 'Weekly Limit Remaining', usedPercent: 27, windowMinutes: 10080, resetsAt: at + 5 * 86_400_000 },
      { id: '3p-5h', group: 'Claude and GPT models', windowName: 'Five Hour Limit Remaining', usedPercent: 0, windowMinutes: 300, resetsAt: null }
    ]
  }
})
const access = new Access(directory)
const micDevicesFile = join(directory, 'mic-devices.json')
writeFileSync(micDevicesFile, JSON.stringify([
  { id: 1, uid: 'bh2ch', name: 'BlackHole 2ch', outputChannels: 2, inputChannels: 2, sampleRate: 48000, isVirtual: true }
]))
const mockMicBin = join(directory, 'mock-mic-sink.mjs')
writeFileSync(mockMicBin, `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
if (process.argv.includes('--list-devices')) {
  process.stdout.write(readFileSync(${JSON.stringify(micDevicesFile)}, 'utf8') + '\\n');
  process.exit(0);
}
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`, 'utf8')
chmodSync(mockMicBin, 0o700)
const deck = new Deck(mocked.cli, directory, () => web.broadcast(), undefined, undefined, new TelemetrySampler({ codexDirs: [], agyDirs: [], claudeDirs: [] }))
const mic = new MicBridge({
  configDir: directory,
  platform: 'darwin',
  env: { ORCA_DECK_AUDIO_SINK_BIN: mockMicBin },
  onStatusChange: () => web.broadcast(),
  sinkExitTimeoutMs: 400
})
const web = new Web(deck, access, join(process.cwd(), 'dist'), join(directory, 'unused-ca.crt'), 'adb', mic)
let origin = ''
const server = createServer((req, res) => void web.handle({ channel: 'usb', origin }, req, res))
server.on('upgrade', (req, socket, head) => web.handleUpgrade({ channel: 'usb', origin }, req, socket, head))
const browser = await chromium.launch({
  executablePath: process.env.DECK_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true
})
try {
  await mic.refreshDevices(true)
  await deck.tick()
  // Seed realistic active telemetry for top-bar speed capsule & Telemetry inspector assertions
  deck.snapshot.telemetry = {
    phase: 'active',
    totalTokPerSec: 225,
    byProvider: {
      codex: { tokPerSec: 110, todayOutput: 152_400, todayInput: 1_040_000, todayCacheRead: 20_800_000, samples: 102 },
      agy: { tokPerSec: 75, todayOutput: 195_600, todayInput: 1_760_000, todayCacheRead: 26_400_000, samples: 84 },
      claude: { tokPerSec: 40, todayOutput: 80_000, todayInput: 600_000, todayCacheRead: 7_000_000, samples: 34 }
    },
    today: {
      outputTokens: 428_000,
      inputTokens: 3_400_000,
      cacheReadTokens: 54_200_000,
      cacheHitRate: 94.1,
      history: Array.from({ length: 15 }, (_, idx) => ({
        at: at - (14 - idx) * 60_000,
        tokPerSec: [45, 72, 118, 165, 240, 310, 195, 140, 88, 132, 204, 278, 355, 198, 225][idx]
      }))
    },
    updatedAt: at
  }
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.addInitScript(() => {
    let wakeRequests = 0
    let stoppedMicTracks = 0
    Object.defineProperty(window, 'wakeRequests', { get: () => wakeRequests })
    Object.defineProperty(window, 'stoppedMicTracks', { get: () => stoppedMicTracks })
    Object.defineProperty(navigator, 'wakeLock', { value: { request: async () => {
      if (++wakeRequests === 1) throw new Error('first request refused')
      return Object.assign(new EventTarget(), { released: false, release: async () => {} })
    } } })
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          const synthCtx = new AudioContext({ sampleRate: 48000 })
          const osc = synthCtx.createOscillator()
          const gain = synthCtx.createGain()
          osc.frequency.value = 440
          gain.gain.value = 0.25
          const dest = synthCtx.createMediaStreamDestination()
          osc.connect(gain)
          gain.connect(dest)
          osc.start()
          for (const track of dest.stream.getAudioTracks()) {
            const origStop = track.stop.bind(track)
            track.stop = () => {
              stoppedMicTracks++
              origStop()
              void synthCtx.close().catch(() => {})
            }
          }
          return dest.stream
        }
      }
    })
  })
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin)
  await page.getByLabel('配对码').fill(access.pairCode().code)
  await page.getByRole('button', { name: '配对', exact: true }).click()
  await page.getByRole('heading', { name: /选哪些？/ }).waitFor()
  const geometry = await page.evaluate(() => {
    const deck = document.querySelector('.deck')!
    const html = document.documentElement
    return {
      viewport: [innerWidth, innerHeight], document: [html.scrollWidth, html.scrollHeight],
      deck: [deck.scrollWidth, deck.scrollHeight], body: document.querySelector('.deck-body')!.getBoundingClientRect().bottom,
      minButton: Math.min(...[...document.querySelectorAll('button')].filter(b => b.offsetHeight).map(b => b.offsetHeight)),
      tileName: getComputedStyle(document.querySelector('.tile-name')!).fontSize
    }
  })
  assert.deepEqual(geometry.viewport, [1280, 800])
  assert.deepEqual(geometry.document, [1280, 800])
  assert.deepEqual(geometry.deck, [1280, 800])
  assert(geometry.body <= 800 && geometry.minButton >= 48 && parseFloat(geometry.tileName) >= 22)
  // Apple HIG geometric alignment & control-family consistency assertions at 1280×800
  const hig1280 = await page.evaluate(() => {
    const rect = (sel: string) => document.querySelector(sel)!.getBoundingClientRect()
    const rad = (sel: string) => parseFloat(getComputedStyle(document.querySelector(sel)!).borderTopLeftRadius)
    const brand = rect('.identity')
    const wallTitle = rect('.wall-title')
    const firstTile = rect('.bot-tile:first-child')
    const thirdTile = rect('.bot-tile:nth-child(3)')
    const autoBar = rect('.auto-bar')
    const kpi = rect('.kpi-capsule')
    const speed = rect('.speed-capsule')
    const quota = rect('.quota-mini')
    const micBtn = rect('.mic-capsule')
    const util = rect('.util-segment')
    const clock = rect('.clock')
    const inspector = rect('.inspector')
    const runningState = document.querySelector('.bot-tile.running .tile-state')!.getBoundingClientRect()
    const idleState = document.querySelector('.bot-tile.idle .tile-state')!.getBoundingClientRect()
    const runningTile = document.querySelector('.bot-tile.running')!.getBoundingClientRect()
    const idleTile = document.querySelector('.bot-tile.idle')!.getBoundingClientRect()
    return {
      leftDeltaTile: Math.abs(brand.left - firstTile.left),
      leftDeltaTitle: Math.abs(brand.left - wallTitle.left),
      leftDeltaAuto: Math.abs(brand.left - autoBar.left),
      rightDeltaClock: Math.abs(clock.right - inspector.right),
      seamDeltaKpi: Math.abs(kpi.right - thirdTile.right),
      seamDeltaQuota: Math.abs(quota.left - inspector.left),
      speedClear: speed.left >= brand.right + 4 && speed.right <= kpi.left - 4,
      micClear: micBtn.left >= quota.right + 4 && micBtn.right <= util.left - 4,
      topHeights: [Math.round(speed.height), Math.round(kpi.height), Math.round(quota.height), Math.round(micBtn.height), Math.round(util.height)],
      topRadii: [rad('.speed-capsule'), rad('.kpi-capsule'), rad('.quota-mini'), rad('.mic-capsule'), rad('.util-segment')],
      shellRadii: [rad('.bot-tile'), rad('.inspector'), rad('.needs-panel'), rad('.auto-bar')],
      needsOuterRad: rad('.needs-panel'),
      needsInnerRad: rad('.needs-tile'),
      stateLeftDelta: Math.abs((runningState.left - runningTile.left) - (idleState.left - idleTile.left)),
      stateCenterDelta: Math.abs(((runningState.top + runningState.bottom) / 2 - runningTile.top) - ((idleState.top + idleState.bottom) / 2 - idleTile.top))
    }
  })
  assert(hig1280.leftDeltaTile <= 1 && hig1280.leftDeltaTitle <= 1 && hig1280.leftDeltaAuto <= 1)
  assert(hig1280.rightDeltaClock <= 1 && hig1280.seamDeltaKpi <= 1 && hig1280.seamDeltaQuota <= 1)
  assert.equal(hig1280.speedClear, true)
  assert.equal(hig1280.micClear, true)
  assert.equal(new Set(hig1280.topHeights).size, 1)
  assert.equal(new Set(hig1280.topRadii).size, 1)
  assert.equal(new Set(hig1280.shellRadii).size, 1)
  assert.equal(hig1280.needsOuterRad, 16)
  assert.equal(hig1280.needsInnerRad, 8)
  assert(hig1280.stateLeftDelta <= 1 && hig1280.stateCenterDelta <= 1)
  // Verify pending decision sticky action bar is fully reachable on first paint (zero clipping)
  const sticky1280 = await page.evaluate(() => {
    const btn = document.querySelector('.inspector-sticky .primary.amber')!.getBoundingClientRect()
    const panel = document.querySelector('.inspector')!.getBoundingClientRect()
    return { top: btn.top, bottom: btn.bottom, panelBottom: panel.bottom, height: btn.height }
  })
  assert(sticky1280.height >= 48 && sticky1280.bottom <= sticky1280.panelBottom + 1 && sticky1280.bottom <= 800)
  // Single pending item spans full width (no half-row whitespace)
  assert.equal(await page.locator('.needs-grid.single').count(), 1)
  await page.locator('[data-wake="未取得"]').waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.locator('[data-wake="已锁定"]').waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  assert.equal(await page.evaluate(() => Reflect.get(window, 'wakeRequests')), 2)
  assert.equal(await page.locator('.kpi.running b').textContent(), '1')
  assert.equal(await page.locator('.kpi.error b').textContent(), '1')
  assert(await page.locator('.quota-mini').evaluate(el => el.classList.contains('low')))
  assert.deepEqual(await page.locator('.quota-mini .mini').evaluateAll(nodes => nodes.map(node => ({
    text: node.textContent?.trim(),
    low: node.classList.contains('low'),
    ok: node.classList.contains('ok'),
    barLow: node.querySelector('.meter i')?.classList.contains('low') ?? false
  }))), [
    { text: 'CODEX周窗87%', low: false, ok: true, barLow: false },
    { text: 'AGY周窗18%', low: true, ok: false, barLow: true }
  ])
  // Feature A: Top-bar iridescent liquid aurora card (dual counter-drifting aurora + Siri plasma orb, zero bars, zero backdrop-filter) + KPI card glow + LIVE · 算力遥测
  assert.equal(await page.locator('.speed-capsule .speed-val').textContent(), '225')
  assert.equal(await page.locator('.speed-capsule').getAttribute('data-speed-tier'), 'warm')
  assert.equal(await page.locator('.speed-bars').count(), 0)
  const topCardMotion = await page.evaluate(() => {
    const cap = document.querySelector('.speed-capsule')!
    const capStyle = getComputedStyle(cap)
    const before = getComputedStyle(cap, '::before')
    const auroraB = getComputedStyle(cap.querySelector('.speed-aurora-b')!)
    const after = getComputedStyle(cap, '::after')
    const orbCore = getComputedStyle(cap.querySelector('.speed-orb .orb-core')!)
    const orbSwirl = getComputedStyle(cap.querySelector('.speed-orb .orb-swirl')!)
    const orbFlare = getComputedStyle(cap.querySelector('.speed-orb .orb-flare')!)
    const kpiRun = document.querySelector('.kpi.running.active')!
    const kpiRunBefore = getComputedStyle(kpiRun, '::before')
    const kpiRunStyle = getComputedStyle(kpiRun)
    return {
      beforeName: before.animationName,
      beforeDur: parseFloat(before.animationDuration),
      auroraBName: auroraB.animationName,
      auroraBDur: parseFloat(auroraB.animationDuration),
      afterName: after.animationName,
      afterDur: parseFloat(after.animationDuration),
      orbCoreName: orbCore.animationName,
      orbSwirlName: orbSwirl.animationName,
      orbFlareName: orbFlare.animationName,
      orbCoreDur: parseFloat(orbCore.animationDuration),
      orbSwirlDur: parseFloat(orbSwirl.animationDuration),
      orbFlareDur: parseFloat(orbFlare.animationDuration),
      inlineStyle: cap.getAttribute('style') ?? '',
      backdropFilter: capStyle.backdropFilter,
      kpiGlowName: kpiRunBefore.animationName,
      kpiBg: kpiRunStyle.backgroundImage
    }
  })
  assert.equal(topCardMotion.beforeName, 'speed-aurora-drift')
  assert.equal(topCardMotion.beforeDur, 18)
  assert.equal(topCardMotion.auroraBName, 'speed-aurora-counter')
  assert.equal(topCardMotion.auroraBDur, 24)
  assert.equal(topCardMotion.afterName, 'speed-prism-sheen')
  assert.equal(topCardMotion.afterDur, 16)
  assert.equal(topCardMotion.orbCoreName, 'orb-spin-cw')
  assert.equal(topCardMotion.orbSwirlName, 'orb-spin-ccw')
  assert.equal(topCardMotion.orbFlareName, 'orb-flare-drift')
  assert.equal(topCardMotion.orbCoreDur, 12)
  assert.equal(topCardMotion.orbSwirlDur, 16)
  assert.equal(topCardMotion.orbFlareDur, 14)
  assert.equal(topCardMotion.inlineStyle, '')
  assert.equal(topCardMotion.backdropFilter, 'none')
  assert.equal(topCardMotion.kpiGlowName, 'kpi-segment-glow')
  assert.notEqual(topCardMotion.kpiBg, 'none')

  await page.locator('.speed-capsule').click()
  await page.getByRole('heading', { name: '全军团算力遥测' }).waitFor()
  assert.equal(await page.locator('.inspector-eyebrow').textContent(), 'LIVE · 算力遥测')
  assert.equal(await page.locator('.telemetry-hero-val').textContent(), '225')
  assert.match((await page.locator('.telemetry-channels').textContent())!, /CODEX.*110.*AGY.*75.*CLAUDE.*40/)
  assert.match((await page.locator('.odo-breakdown').textContent())!, /CODEX.*AGY.*CLAUDE/)
  assert.equal(await page.locator('[data-telemetry-empty-hint="true"]').count(), 0)
  assert.equal(await page.locator('[data-motion-toggle]').count(), 0)
  assert.match((await page.locator('.odometer-grid').textContent())!, /428\.0K.*94\.1%/)
  assert.equal(await page.locator('.mini-bar').count(), 15)
  const heroMotion = await page.evaluate(() => {
    const hero = document.querySelector('.telemetry-hero-panel')!
    const before = getComputedStyle(hero, '::before')
    const auroraB = getComputedStyle(hero.querySelector('.speed-aurora-b')!)
    const after = getComputedStyle(hero, '::after')
    const orbCore = getComputedStyle(hero.querySelector('.telemetry-orb .orb-core')!)
    const orbSwirl = getComputedStyle(hero.querySelector('.telemetry-orb .orb-swirl')!)
    const orbFlare = getComputedStyle(hero.querySelector('.telemetry-orb .orb-flare')!)
    return {
      beforeName: before.animationName,
      beforeDur: parseFloat(before.animationDuration),
      auroraBName: auroraB.animationName,
      auroraBDur: parseFloat(auroraB.animationDuration),
      afterName: after.animationName,
      afterDur: parseFloat(after.animationDuration),
      orbCoreName: orbCore.animationName,
      orbCoreDur: parseFloat(orbCore.animationDuration),
      orbSwirlName: orbSwirl.animationName,
      orbSwirlDur: parseFloat(orbSwirl.animationDuration),
      orbFlareName: orbFlare.animationName,
      orbFlareDur: parseFloat(orbFlare.animationDuration),
      inlineStyle: hero.getAttribute('style') ?? ''
    }
  })
  assert.equal(heroMotion.beforeName, 'speed-aurora-drift')
  assert.equal(heroMotion.beforeDur, 18)
  assert.equal(heroMotion.auroraBName, 'speed-aurora-counter')
  assert.equal(heroMotion.auroraBDur, 24)
  assert.equal(heroMotion.afterName, 'speed-prism-sheen')
  assert.equal(heroMotion.afterDur, 16)
  assert.equal(heroMotion.orbCoreName, 'orb-spin-cw')
  assert.equal(heroMotion.orbCoreDur, 12)
  assert.equal(heroMotion.orbSwirlName, 'orb-spin-ccw')
  assert.equal(heroMotion.orbSwirlDur, 16)
  assert.equal(heroMotion.orbFlareName, 'orb-flare-drift')
  assert.equal(heroMotion.orbFlareDur, 14)
  assert.equal(heroMotion.inlineStyle, '')

  // Verify prefers-reduced-motion cleanly disables iridescent liquid aurora, plasma orb & KPI breathing animations,
  // shows the inline motion override prompt, and restores all animations immediately when toggled to data-motion="force"
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('[data-motion-toggle="auto"]').waitFor()
  assert.match((await page.locator('[data-motion-toggle="auto"]').textContent())!, /系统已开启减弱动态效果.*点击开启动效/)
  const reducedMotion = await page.evaluate(() => {
    const cap = document.querySelector('.speed-capsule')!
    const hero = document.querySelector('.telemetry-hero-panel')!
    const kpiRun = document.querySelector('.kpi.running.active')!
    const runTile = document.querySelector('.bot-tile.running')!
    return {
      dataMotion: document.documentElement.dataset.motion ?? null,
      capBefore: getComputedStyle(cap, '::before').animationName,
      capAuroraB: getComputedStyle(cap.querySelector('.speed-aurora-b')!).animationName,
      capAfter: getComputedStyle(cap, '::after').animationName,
      capOrb: getComputedStyle(cap.querySelector('.speed-orb .orb-core')!).animationName,
      heroBefore: getComputedStyle(hero, '::before').animationName,
      kpiBefore: getComputedStyle(kpiRun, '::before').animationName,
      runTileBefore: getComputedStyle(runTile, '::before').animationName
    }
  })
  assert.deepEqual(reducedMotion, {
    dataMotion: null,
    capBefore: 'none',
    capAuroraB: 'none',
    capAfter: 'none',
    capOrb: 'none',
    heroBefore: 'none',
    kpiBefore: 'none',
    runTileBefore: 'none'
  })

  // Toggle force-motion ON -> data-motion="force", persisted to deck:motion-pref, all animations resume despite OS Reduce Motion
  await page.locator('[data-motion-toggle="auto"]').click()
  await page.locator('[data-motion-toggle="force"]').waitFor()
  assert.match((await page.locator('[data-motion-toggle="force"]').textContent())!, /已忽略系统减弱动态效果.*恢复跟随系统/)
  const forcedMotion = await page.evaluate(() => {
    const cap = document.querySelector('.speed-capsule')!
    const hero = document.querySelector('.telemetry-hero-panel')!
    const kpiRun = document.querySelector('.kpi.running.active')!
    const runTile = document.querySelector('.bot-tile.running')!
    return {
      dataMotion: document.documentElement.dataset.motion ?? null,
      storedPref: localStorage.getItem('deck:motion-pref'),
      capBefore: getComputedStyle(cap, '::before').animationName,
      capAuroraB: getComputedStyle(cap.querySelector('.speed-aurora-b')!).animationName,
      capAfter: getComputedStyle(cap, '::after').animationName,
      capOrb: getComputedStyle(cap.querySelector('.speed-orb .orb-core')!).animationName,
      heroBefore: getComputedStyle(hero, '::before').animationName,
      kpiBefore: getComputedStyle(kpiRun, '::before').animationName,
      runTileBefore: getComputedStyle(runTile, '::before').animationName
    }
  })
  assert.deepEqual(forcedMotion, {
    dataMotion: 'force',
    storedPref: '"force"',
    capBefore: 'speed-aurora-drift',
    capAuroraB: 'speed-aurora-counter',
    capAfter: 'speed-prism-sheen',
    capOrb: 'orb-spin-cw',
    heroBefore: 'speed-aurora-drift',
    kpiBefore: 'kpi-segment-glow',
    runTileBefore: 'aurora-drift'
  })

  // Toggle back to auto -> animations respect OS Reduce Motion again
  await page.locator('[data-motion-toggle="force"]').click()
  await page.locator('[data-motion-toggle="auto"]').waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.dataset.motion ?? null), null)
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.speed-capsule')!, '::before').animationName), 'none')

  // When OS Reduce Motion is off, inline prompt disappears cleanly (zero extra UI footprint)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.locator('[data-motion-toggle]').waitFor({ state: 'detached' })

  // Verify empty-telemetry hint appears cleanly when all channels have 0 samples & 0 speed, then restore
  const savedTelemetry = deck.snapshot.telemetry
  deck.snapshot.telemetry = {
    phase: 'idle',
    totalTokPerSec: 0,
    byProvider: {
      codex: { tokPerSec: 0, todayOutput: 0, todayInput: 0, todayCacheRead: 0, samples: 0 },
      agy: { tokPerSec: 0, todayOutput: 0, todayInput: 0, todayCacheRead: 0, samples: 0 },
      claude: { tokPerSec: 0, todayOutput: 0, todayInput: 0, todayCacheRead: 0, samples: 0 }
    },
    today: { outputTokens: 0, inputTokens: 0, cacheReadTokens: 0, cacheHitRate: null, history: [] },
    updatedAt: at
  }
  web.broadcast()
  await page.locator('[data-telemetry-empty-hint="true"]').waitFor()
  assert.match((await page.locator('[data-telemetry-empty-hint="true"]').textContent())!, /Codex \/ AGY \/ Claude/)
  deck.snapshot.telemetry = savedTelemetry
  web.broadcast()
  await page.locator('[data-telemetry-empty-hint="true"]').waitFor({ state: 'detached' })

  const telHOverflow1280 = await page.evaluate(() => {
    const s = document.querySelector('.inspector-scroll')!
    return s.scrollWidth > s.clientWidth + 1
  })
  assert.equal(telHOverflow1280, false)

  await page.locator('.quota-mini').click()
  await page.getByRole('heading', { name: '模型通道剩余额度' }).waitFor()
  assert.equal(await page.getByText('顶栏按周窗预警').count(), 1)
  assert.equal(await page.getByText('Gemini Models').count(), 1)
  assert.equal(await page.getByText('Claude and GPT models').count(), 1)
  assert.equal(await page.locator('.quota-hero.low .quota-hero-val').textContent(), '18%')
  assert.equal(await page.locator('.quota-line.low b').textContent(), '剩 18%')
  // Verify concentric radii & right-edge alignment in Quota Detail view
  const quotaHig1280 = await page.evaluate(() => {
    const rad = (sel: string) => parseFloat(getComputedStyle(document.querySelector(sel)!).borderTopLeftRadius)
    const val = document.querySelector('.quota-hero.low .quota-hero-val')!.getBoundingClientRect()
    const meter = document.querySelector('.quota-hero.low .meter')!.getBoundingClientRect()
    return {
      shell: rad('.inspector'),
      panel: rad('.quota-panel'),
      hero: rad('.quota-hero'),
      rightDelta: Math.abs(val.right - meter.right)
    }
  })
  assert(quotaHig1280.shell > quotaHig1280.panel && quotaHig1280.panel > quotaHig1280.hero)
  assert(quotaHig1280.rightDelta <= 1)
  const card = (name: string) => page.locator('.bot-tile').filter({ hasText: name })
  assert.deepEqual(
    await page.locator('.bot-tile .tile-name').evaluateAll(nodes => nodes.map(node => node.textContent?.trim())),
    [bot.name, active.name, fault.name, waitBot.name, unread.name, empty.name]
  )
  assert.match((await card(active.name).locator('.tile-state').textContent())!, /运行中 · 2/)
  const motion = await page.evaluate(() => {
    const inspectTile = (cls: string) => {
      const tile = document.querySelector(`.bot-tile.${cls}`)!
      const avatar = tile.querySelector(`.bot-avatar.${cls}`)
      const led = tile.querySelector('.tile-state .led')!
      const before = getComputedStyle(tile, '::before')
      const after = getComputedStyle(tile, '::after')
      const halo = avatar ? getComputedStyle(avatar, '::after') : null
      const dot = getComputedStyle(led, '::after')
      return {
        beforeName: before.animationName,
        beforeDur: parseFloat(before.animationDuration),
        afterName: after.animationName,
        afterDur: parseFloat(after.animationDuration),
        haloName: halo?.animationName ?? 'none',
        haloDur: halo ? parseFloat(halo.animationDuration) : 0,
        dotName: dot.animationName,
        dotDur: parseFloat(dot.animationDuration),
        runningCount: tile.getAttribute('data-running-count')
      }
    }
    const parseRgb = (color: string) => {
      const m = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0]
    }
    const runningTile = document.querySelector('.bot-tile.running')!
    const tileStyle = getComputedStyle(runningTile)
    const deckEl = document.querySelector('.deck')!
    const deckStyle = getComputedStyle(deckEl)
    const errorTile = document.querySelector('.bot-tile.error')!
    const errorLedRgb = parseRgb(getComputedStyle(errorTile.querySelector('.tile-state .led')!).backgroundColor)
    const lowQuotaRgb = parseRgb(getComputedStyle(document.querySelector('.mini.low strong')!).color)
    const quotaHeroLowRgb = parseRgb(getComputedStyle(document.querySelector('.quota-hero.low .quota-hero-val')!).color)
    const quotaLineLowRgb = parseRgb(getComputedStyle(document.querySelector('.quota-line.low b')!).color)
    return {
      error: inspectTile('error'),
      needs: inspectTile('needs'),
      running: inspectTile('running'),
      waiting: inspectTile('waiting'),
      unread: inspectTile('unread'),
      idle: inspectTile('idle'),
      auroraLo: parseFloat(tileStyle.getPropertyValue('--aurora-lo')),
      auroraHi: parseFloat(tileStyle.getPropertyValue('--aurora-hi')),
      errorLedRgb,
      lowQuotaRgb,
      quotaHeroLowRgb,
      quotaLineLowRgb,
      phases: [...document.querySelectorAll('.bot-tile')].map(el => getComputedStyle(el).getPropertyValue('--phase').trim()),
      pixelShift: deckEl.getAttribute('data-pixel-shift'),
      deckTransition: deckStyle.transitionProperty
    }
  })
  // Error: 2.8s double-beat beacon
  assert.equal(motion.error.beforeName, 'error-beacon-aurora')
  assert.equal(motion.error.beforeDur, 2.8)
  assert.equal(motion.error.afterName, 'error-beacon-sheen')
  assert.equal(motion.error.afterDur, 2.8)
  assert.equal(motion.error.haloName, 'error-beacon-halo')
  assert.equal(motion.error.haloDur, 2.8)
  assert.equal(motion.error.dotName, 'error-beacon-dot')
  assert.equal(motion.error.dotDur, 2.8)
  // Tactical red RGB reserved exclusively for real faults (R high, G low ~74, G > B)
  assert(motion.errorLedRgb[0] >= 240 && motion.errorLedRgb[1] <= 100 && motion.errorLedRgb[1] > motion.errorLedRgb[2])
  // Quota low alerts use restrained warm orange (clearly higher G than tactical red) across topbar & quota detail
  for (const rgb of [motion.lowQuotaRgb, motion.quotaHeroLowRgb, motion.quotaLineLowRgb]) {
    assert(rgb[0] >= 235 && rgb[1] >= 120 && rgb[1] <= 170 && rgb[2] <= 80)
    assert(rgb[1] - motion.errorLedRgb[1] >= 45)
  }

  // Needs: 3.6s warm beckoning pulse
  assert.equal(motion.needs.beforeName, 'needs-beckon-aurora')
  assert.equal(motion.needs.beforeDur, 3.6)
  assert.equal(motion.needs.afterName, 'needs-beckon-sheen')
  assert.equal(motion.needs.afterDur, 3.6)
  assert.equal(motion.needs.haloName, 'needs-beckon-halo')
  assert.equal(motion.needs.haloDur, 3.6)
  assert.equal(motion.needs.dotName, 'needs-beckon-dot')
  assert.equal(motion.needs.dotDur, 3.6)

  // Running (2 concurrent sessions): 4.3 / 3.8 / 3.5 / 3.3s tidal flow
  assert.equal(motion.running.runningCount, '2')
  assert.equal(motion.running.beforeName, 'aurora-drift')
  assert.equal(motion.running.beforeDur, 4.3)
  assert(motion.auroraHi - motion.auroraLo >= 0.6)
  assert.equal(motion.running.afterName, 'rim-sheen')
  assert.equal(motion.running.afterDur, 3.8)
  assert.equal(motion.running.haloName, 'running-halo')
  assert.equal(motion.running.haloDur, 3.5)
  assert.equal(motion.running.dotName, 'running-dot')
  assert.equal(motion.running.dotDur, 3.3)

  // Waiting: 8.0s pendulum mist + 7.2s quiet halo/dot, no rushing top sheen
  assert.equal(motion.waiting.beforeName, 'waiting-mist-drift')
  assert.equal(motion.waiting.beforeDur, 8)
  assert.equal(motion.waiting.afterName, 'none')
  assert.equal(motion.waiting.haloName, 'waiting-halo')
  assert.equal(motion.waiting.haloDur, 7.2)
  assert.equal(motion.waiting.dotName, 'waiting-dot')
  assert.equal(motion.waiting.dotDur, 7.2)

  // Unread: 6.8s gentle whisper shimmer, no avatar halo
  assert.equal(motion.unread.beforeName, 'unread-whisper-glow')
  assert.equal(motion.unread.beforeDur, 6.8)
  assert.equal(motion.unread.afterName, 'unread-whisper-rim')
  assert.equal(motion.unread.afterDur, 6.8)
  assert.equal(motion.unread.haloName, 'none')
  assert.equal(motion.unread.dotName, 'unread-whisper-dot')
  assert.equal(motion.unread.dotDur, 6.8)

  // Idle: completely static (zero animations)
  assert.equal(motion.idle.beforeName, 'none')
  assert.equal(motion.idle.afterName, 'none')
  assert.equal(motion.idle.haloName, 'none')
  assert.equal(motion.idle.dotName, 'none')

  // All 5 non-idle states use unique primary animation names
  assert.equal(new Set([
    motion.error.beforeName,
    motion.needs.beforeName,
    motion.running.beforeName,
    motion.waiting.beforeName,
    motion.unread.beforeName
  ]).size, 5)
  assert(new Set(motion.phases).size >= 6)
  assert.equal(motion.pixelShift, '0,0')
  assert.match(motion.deckTransition, /transform/)

  // Verify dynamic runningCount pacing across 1, 3, and 5 (capped) running sessions
  const savedActiveSessions = deck.snapshot.bots.find(b => b.id === active.id)!.sessions
  const checkRunningTier = async (count: number, expectedText: string, expectedDurs: [number, number, number, number]) => {
    const targetBot = deck.snapshot.bots.find(b => b.id === active.id)!
    targetBot.sessions = Array.from({ length: count }, (_, idx) => ({
      key: `run-tier-${count}-${idx}`,
      title: `任务 ${idx + 1}`,
      light: 'running' as const,
      unread: false,
      at: at - idx * 1000,
      revision: `rt-${count}-${idx}`
    }))
    web.broadcast()
    await page.locator(`.bot-tile.running[data-running-count="${count}"]`).waitFor()
    assert.equal((await card(active.name).locator('.tile-state').textContent())?.trim(), expectedText)
    const durs = await page.evaluate(() => {
      const tile = document.querySelector('.bot-tile.running')!
      return [
        parseFloat(getComputedStyle(tile, '::before').animationDuration),
        parseFloat(getComputedStyle(tile, '::after').animationDuration),
        parseFloat(getComputedStyle(tile.querySelector('.bot-avatar.running')!, '::after').animationDuration),
        parseFloat(getComputedStyle(tile.querySelector('.tile-state .led')!, '::after').animationDuration)
      ]
    })
    assert.deepEqual(durs, expectedDurs)
  }
  await checkRunningTier(1, '运行中', [5.4, 4.8, 4.4, 4.2])
  await checkRunningTier(3, '运行中 · 3', [3.5, 3.1, 2.8, 2.6])
  await checkRunningTier(5, '运行中 · 5', [2.8, 2.4, 2.2, 2.0])
  deck.snapshot.bots.find(b => b.id === active.id)!.sessions = savedActiveSessions
  web.broadcast()
  await page.locator('.bot-tile.running[data-running-count="2"]').waitFor()

  const tileStyles = await page.evaluate(() => {
    const pickStyle = (cls: string) => {
      const el = document.querySelector(`.bot-tile.${cls}`)!
      const s = getComputedStyle(el)
      return { bg: s.backgroundImage, border: s.borderColor }
    }
    return {
      needs: pickStyle('needs'),
      running: pickStyle('running'),
      error: pickStyle('error'),
      waiting: pickStyle('waiting'),
      unread: pickStyle('unread'),
      idle: pickStyle('idle')
    }
  })
  assert.equal(new Set(Object.values(tileStyles).map(s => s.bg)).size, 6)
  assert.equal(new Set(Object.values(tileStyles).map(s => s.border)).size, 6)
  assert(await card(unread.name).evaluate(el => el.classList.contains('unread')))
  assert.match((await card(unread.name).locator('.tile-status > :first-child').textContent())!, /空闲/)
  assert.equal(await card(unread.name).getByText('有更新').count(), 1)
  await card(unread.name).click()
  assert.equal(await card(unread.name).getByText('已瞥').count(), 1)
  assert(await card(unread.name).evaluate(el => el.classList.contains('idle') && !el.classList.contains('unread')))
  // Once marked glanced, unread card returns to pure static idle (zero animations)
  assert.deepEqual(await card(unread.name).evaluate(el => [
    getComputedStyle(el, '::before').animationName,
    getComputedStyle(el, '::after').animationName
  ]), ['none', 'none'])
  assert.equal(await page.locator('.inspector-eyebrow').textContent(), 'LIVE · 空闲')
  assert(await page.locator('.inspector').evaluate(el => el.classList.contains('accent-sky')))
  assert.match((await card(empty.name).locator('.tile-foot').textContent())!, /空闲/)
  await card(empty.name).click()
  assert.equal(await page.locator('.inspector-eyebrow').textContent(), 'LIVE · 空闲')
  await card(bot.name).click()
  assert.equal(await page.locator('.inspector-eyebrow').textContent(), 'LIVE · 待拍板')
  await card(active.name).click()
  assert.equal(await card(active.name).evaluate(el => getComputedStyle(el).backgroundImage), tileStyles.running.bg)
  assert.equal(await page.locator('.inspector-eyebrow').textContent(), 'LIVE · 运行中')
  assert.deepEqual(await card(active.name).locator('.session-led').evaluateAll(nodes => nodes.map(node => node.classList[1])),
    ['running', 'running', 'error', 'waiting'])
  assert.equal(await page.locator('.session-row').first().locator('strong').textContent(), 'newest')
  // Feature C: Running session row displays natural Chinese micro-action + elapsed duration
  assert.match((await page.locator('.session-row').first().locator('small').textContent())!, /运行中 · 执行终端命令 · 2m/)
  let selectedTarget = ''
  await page.route('**/api/focus', async route => {
    selectedTarget = route.request().postDataJSON().target
    await route.fulfill({ json: { message: '隔离切换桩' } })
  })
  await page.getByRole('button', { name: '切到 Mac ↗', exact: true }).click()
  await page.getByText('隔离切换桩').waitFor()
  assert.equal(selectedTarget, deck.snapshot.bots.find(b => b.id === active.id)?.sessions.find(s => s.title === 'newest')?.focus)
  await page.locator('.needs-tile').click()
  await page.getByRole('heading', { name: /选哪些？/ }).waitFor()
  const first = page.getByRole('button', { name: /甲.*细节甲/ })
  await first.click()
  await page.getByRole('button', { name: '乙', exact: true }).click()
  await page.getByRole('button', { name: '已核对', exact: true }).click()
  assert.equal(await first.getAttribute('aria-pressed'), 'true')
  await page.getByRole('button', { name: '核对发送正文' }).click()
  assert.match((await page.locator('.review pre').textContent())!, /细节甲/)
  const custom = page.getByLabel('自定义答复').first()
  await custom.fill('请先补齐资料')
  assert.equal(await first.getAttribute('aria-pressed'), 'false')
  assert.equal(await page.locator('.review').count(), 0)
  await custom.dispatchEvent('compositionstart')
  await custom.press('Enter')
  assert(await page.getByRole('button', { name: '核对发送正文' }).isDisabled())
  await custom.dispatchEvent('compositionend')
  await page.getByRole('button', { name: '核对发送正文' }).click()
  const preview = (await page.locator('.review pre').textContent())!
  const draftText = await custom.inputValue()
  assert.match(preview, /选哪些？/)
  assert.match(preview, /请先补齐资料/)
  assert.doesNotMatch(preview, /细节甲/)
  const newQuestion = { ...mocked.captured() }
  assert.equal(newQuestion.calls, 0)
  await page.clock.install()
  await page.clock.fastForward(31_000)
  await page.getByRole('alert').filter({ hasText: '正在自动重连' }).waitFor()
  const gray = await page.locator('.deck-body').evaluate(el => getComputedStyle(el).filter)
  assert.match(gray, /grayscale\(1\)/)
  assert.equal(await page.locator('.deck-body').getAttribute('inert'), '')
  web.broadcast()
  await page.locator('.offline-banner').waitFor({ state: 'detached' })
  // Add a different default item while keeping the selected draft on #1701.
  const listed = deck.snapshot.items[0]
  deck.snapshot.items = [{ ...listed, uid: 'new-default', number: 1702, title: '回位后的默认事项' }, listed]
  web.broadcast()
  await page.getByText('回位后的默认事项').waitFor()
  async function advance(ms: number) {
    while (ms > 0) {
      const step = Math.min(ms, 15_000)
      await page.clock.runFor(step)
      web.heartbeat()
      await page.evaluate(() => new Promise(resolve => {
        const channel = new MessageChannel()
        channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(null) }
        channel.port2.postMessage(null)
      }))
      ms -= step
    }
  }
  await advance(46_000)
  assert.equal(await page.locator('.review pre').textContent(), preview)
  await page.getByRole('button', { name: '返回编辑' }).click()
  await advance(46_000)
  assert.equal(await custom.inputValue(), draftText)
  await page.getByRole('button', { name: '核对发送正文' }).click()
  let finishSend!: () => void
  const held = new Promise<void>(resolve => { finishSend = resolve })
  await page.route('**/api/items/1701/decide', async route => {
    await held
    await route.fulfill({ json: { delivery: { state: 'failed' } } })
  })
  await page.getByRole('button', { name: '确认转交 Bot' }).click()
  await page.getByText('发送中', { exact: true }).waitFor()
  await advance(46_000)
  assert.equal(await page.getByText('发送中', { exact: true }).count(), 1)
  finishSend()
  await page.getByText('投递被拒绝，可核对后重新确认').waitFor()
  await custom.fill('')
  await page.getByRole('button', { name: '已核对', exact: true }).click()
  await advance(178_000)
  assert.equal(await page.getByRole('heading', { name: '隔离测试事项' }).count(), 1)
  await advance(3_000)
  await page.getByRole('heading', { name: '回位后的默认事项' }).waitFor()
  await page.setViewportSize({ width: 1536, height: 1024 })
  await page.locator('.needs-tile', { hasText: '隔离测试事项' }).click()
  await page.locator('.question h2').first().waitFor()
  const y900 = await page.evaluate(() => {
    const html = document.documentElement
    const deck = document.querySelector('.deck')!
    const stickyBtn = document.querySelector('.inspector-sticky .primary.amber')!.getBoundingClientRect()
    const inspector = document.querySelector('.inspector')!.getBoundingClientRect()
    return {
      document: [html.scrollWidth, html.scrollHeight],
      deck: [deck.scrollWidth, deck.scrollHeight],
      scrollFont: parseFloat(getComputedStyle(document.querySelector('.inspector-scroll')!).fontSize),
      questionFont: parseFloat(getComputedStyle(document.querySelector('.question h2')!).fontSize),
      metaFont: parseFloat(getComputedStyle(document.querySelector('.inspector-scroll .item-meta')!).fontSize),
      stickyReachable: stickyBtn.height >= 48 && stickyBtn.bottom <= inspector.bottom + 1 && stickyBtn.bottom <= 1024,
      needsDouble: document.querySelectorAll('.needs-grid.double .needs-tile').length
    }
  })
  assert.deepEqual(y900.document, [1536, 1024])
  assert.deepEqual(y900.deck, [1536, 1024])
  assert(y900.scrollFont >= 18 && y900.questionFont >= 22 && y900.metaFont >= 16)
  assert.equal(y900.stickyReachable, true)
  assert.equal(y900.needsDouble, 2)
  await card(active.name).click()
  const y900Session = await page.evaluate(() => ({
    titleFont: parseFloat(getComputedStyle(document.querySelector('.session-row strong')!).fontSize),
    statusFont: parseFloat(getComputedStyle(document.querySelector('.session-row small')!).fontSize),
    scrollOverflow: document.querySelector('.inspector-scroll')!.scrollWidth > document.querySelector('.inspector-scroll')!.clientWidth + 1
  }))
  assert(y900Session.titleFont >= 18 && y900Session.statusFont >= 15 && !y900Session.scrollOverflow)

  // Real browser swipe paging & anti-misclick assertions (single page + multi-page)
  const swipeDrag = async (fromX: number, fromY: number, toX: number, toY: number, steps = 8) => {
    await page.mouse.move(fromX, fromY)
    await page.mouse.down()
    for (let i = 1; i <= steps; i++) {
      await page.mouse.move(
        fromX + ((toX - fromX) * i) / steps,
        fromY + ((toY - fromY) * i) / steps,
      )
    }
    await page.mouse.up()
  }

  // 1) Single-page rubber-band swipe does not error or misclick another card
  const stageBox = (await page.locator('.bot-stage').boundingBox())!
  await swipeDrag(stageBox.x + stageBox.width * 0.8, stageBox.y + stageBox.height * 0.5, stageBox.x + stageBox.width * 0.2, stageBox.y + stageBox.height * 0.5)
  assert.equal(await page.locator('.inspector h1').textContent(), active.name)

  // 2) Expand to 8 bots (2 pages: 6 + 2) including unread cards on both pages
  const extraUnread1 = {
    id: 'extra-6', name: '未读六号', slot: 5,
    sessions: [{ key: 's-extra-6', title: 'sixth', light: 'unread' as const, unread: true, at, revision: 'r6' }],
  }
  const extraPage2A = {
    id: 'extra-7', name: '二页甲', slot: 6,
    sessions: [{ key: 's-extra-7', title: 'seventh', light: 'unread' as const, unread: true, at, revision: 'r7' }],
  }
  const extraPage2B = { id: 'extra-8', name: '二页乙', slot: 7, sessions: [] }
  deck.snapshot.bots = [...deck.snapshot.bots.filter(b => b.id !== unread.id), extraUnread1, extraPage2A, extraPage2B]
  web.broadcast()
  await page.locator('.wall-page').filter({ hasText: '1/2' }).waitFor()
  assert.equal(await card('未读六号').getByText('有更新').count(), 1)
  // Wait for single-page rebound transition to settle before measuring resting Y900 alignment
  await advance(300)
  // Apple HIG geometric alignment & concentricity verification at Y900 1536×1024 (with multi-page wall controls visible)
  const higY900 = await page.evaluate(() => {
    const rect = (sel: string) => document.querySelector(sel)!.getBoundingClientRect()
    const rad = (sel: string) => parseFloat(getComputedStyle(document.querySelector(sel)!).borderTopLeftRadius)
    const brand = rect('.identity')
    const wallTitle = rect('.wall-title')
    const firstTile = rect('.bot-tile:first-child')
    const thirdTile = rect('.bot-tile:nth-child(3)')
    const autoBar = rect('.auto-bar')
    const kpi = rect('.kpi-capsule')
    const speed = rect('.speed-capsule')
    const quota = rect('.quota-mini')
    const micBtn = rect('.mic-capsule')
    const util = rect('.util-segment')
    const clock = rect('.clock')
    const inspector = rect('.inspector')
    const standalone = rect('.standalone-btn')
    const pager = rect('.wall-pager')
    const minBtn = Math.min(...[...document.querySelectorAll('button')].filter(b => b.offsetHeight).map(b => b.offsetHeight))
    return {
      minBtn,
      lines: [brand.left, kpi.right, quota.left, clock.right],
      leftDeltaTile: Math.abs(brand.left - firstTile.left),
      leftDeltaTitle: Math.abs(brand.left - wallTitle.left),
      leftDeltaAuto: Math.abs(brand.left - autoBar.left),
      rightDeltaClock: Math.abs(clock.right - inspector.right),
      seamDeltaKpi: Math.abs(kpi.right - thirdTile.right),
      seamDeltaQuota: Math.abs(quota.left - inspector.left),
      pagerRightDelta: Math.abs(pager.right - thirdTile.right),
      speedClear: speed.left >= brand.right + 8 && speed.right <= kpi.left - 8,
      micClear: micBtn.left >= quota.right + 4 && micBtn.right <= util.left - 4,
      topHeights: [Math.round(speed.height), Math.round(kpi.height), Math.round(quota.height), Math.round(micBtn.height), Math.round(util.height)],
      topRadii: [rad('.speed-capsule'), rad('.kpi-capsule'), rad('.quota-mini'), rad('.mic-capsule'), rad('.util-segment')],
      wallHeights: [Math.round(standalone.height), Math.round(pager.height)],
      wallRadii: [rad('.standalone-btn'), rad('.wall-pager')],
      shellRadii: [rad('.bot-tile'), rad('.inspector'), rad('.needs-panel'), rad('.auto-bar')],
      needsOuterRad: rad('.needs-panel'),
      needsInnerRad: rad('.needs-tile')
    }
  })
  assert(higY900.minBtn >= 48, `minBtn=${higY900.minBtn}`)
  assert(higY900.leftDeltaTile <= 0.1 && higY900.leftDeltaTitle <= 0.1 && higY900.leftDeltaAuto <= 0.1, JSON.stringify(higY900))
  assert(higY900.rightDeltaClock <= 0.1 && higY900.seamDeltaKpi <= 0.1 && higY900.seamDeltaQuota <= 0.1 && higY900.pagerRightDelta <= 0.1, JSON.stringify(higY900))
  console.log(`Y900 HIG 4 vertical lines: ${higY900.lines.map(n => n.toFixed(1) + 'px').join(' / ')} (max delta=${Math.max(higY900.leftDeltaTile, higY900.seamDeltaKpi, higY900.seamDeltaQuota, higY900.rightDeltaClock).toFixed(1)}px)`)
  assert.equal(higY900.speedClear, true, JSON.stringify(higY900))
  assert.equal(higY900.micClear, true, JSON.stringify(higY900))
  assert.equal(new Set(higY900.topHeights).size, 1)
  assert.equal(higY900.topHeights[0], 52)
  assert.equal(new Set(higY900.topRadii).size, 1)
  assert.equal(higY900.topRadii[0], 12)
  assert.equal(new Set(higY900.wallHeights).size, 1)
  assert.equal(new Set(higY900.wallRadii).size, 1)
  assert.equal(higY900.wallRadii[0], 12)
  assert.equal(new Set(higY900.shellRadii).size, 1)
  assert.equal(higY900.shellRadii[0], 20)
  assert.equal(higY900.needsOuterRad, 20)
  assert.equal(higY900.needsInnerRad, 10)

  // 3) Short horizontal drag (>16px, <56px) on unread card suppresses click and does not flip page or mark glanced
  const sixthBox = (await card('未读六号').boundingBox())!
  await swipeDrag(sixthBox.x + sixthBox.width * 0.7, sixthBox.y + sixthBox.height * 0.5, sixthBox.x + sixthBox.width * 0.7 - 28, sixthBox.y + sixthBox.height * 0.5, 4)
  assert.equal(await page.locator('.wall-page').textContent(), '1/2')
  assert.equal(await page.locator('.inspector h1').textContent(), active.name)
  assert.equal(await card('未读六号').getByText('有更新').count(), 1)

  // 4) Diagonal drag does not flip page
  await swipeDrag(stageBox.x + stageBox.width * 0.8, stageBox.y + stageBox.height * 0.25, stageBox.x + stageBox.width * 0.5, stageBox.y + stageBox.height * 0.85)
  assert.equal(await page.locator('.wall-page').textContent(), '1/2')

  // 5) Left swipe turns 1/2 -> 2/2 without triggering card click or marking unread card glanced
  await swipeDrag(stageBox.x + stageBox.width * 0.85, stageBox.y + stageBox.height * 0.75, stageBox.x + stageBox.width * 0.15, stageBox.y + stageBox.height * 0.75)
  await page.locator('.wall-page').filter({ hasText: '2/2' }).waitFor()
  assert.deepEqual(
    await page.locator('.bot-tile .tile-name').evaluateAll(nodes => nodes.map(node => node.textContent?.trim())),
    ['二页甲', '二页乙'],
  )
  assert.equal(await page.locator('.inspector h1').textContent(), active.name)
  assert.equal(await card('二页甲').getByText('有更新').count(), 1)

  // 6) Edge gesture starting at clientX < 36 does not steal OS back gesture / turn page
  await swipeDrag(16, stageBox.y + stageBox.height * 0.5, 360, stageBox.y + stageBox.height * 0.5)
  assert.equal(await page.locator('.wall-page').textContent(), '2/2')

  // 7) Boundary left swipe on last page stays at 2/2 and does not misclick page 2 cards
  await swipeDrag(stageBox.x + stageBox.width * 0.8, stageBox.y + stageBox.height * 0.25, stageBox.x + stageBox.width * 0.2, stageBox.y + stageBox.height * 0.25)
  assert.equal(await page.locator('.wall-page').textContent(), '2/2')
  assert.equal(await page.locator('.inspector h1').textContent(), active.name)
  assert.equal(await card('二页甲').getByText('有更新').count(), 1)

  // 8) Right swipe turns 2/2 -> 1/2 without misclicking cards
  await swipeDrag(stageBox.x + stageBox.width * 0.15, stageBox.y + stageBox.height * 0.25, stageBox.x + stageBox.width * 0.85, stageBox.y + stageBox.height * 0.25)
  await page.locator('.wall-page').filter({ hasText: '1/2' }).waitFor()
  assert.equal(await page.locator('.inspector h1').textContent(), active.name)
  assert.equal(await card('未读六号').getByText('有更新').count(), 1)

  // 9) Button click and swipe share the exact same page state; touch pointerType also flips cleanly
  await page.getByRole('button', { name: '下一页 Bot' }).click()
  await page.locator('.wall-page').filter({ hasText: '2/2' }).waitFor()
  await page.evaluate(() => {
    const stage = document.querySelector('.bot-stage')!
    const rect = stage.getBoundingClientRect()
    const y = rect.top + rect.height / 2
    stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: rect.left + 120, clientY: y }))
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: rect.left + 320, clientY: y }))
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: rect.left + 520, clientY: y }))
  })
  await page.locator('.wall-page').filter({ hasText: '1/2' }).waitFor()
  // Normal card tap right after swipe still works immediately
  await card('未读六号').click()
  assert.equal(await page.locator('.inspector h1').textContent(), '未读六号')
  assert.equal(await card('未读六号').getByText('已瞥').count(), 1)

  // Verify no horizontal document overflow occurred during swipe paging
  const postSwipeOverflow = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight])
  assert.deepEqual(postSwipeOverflow, [1536, 1024])

  // Verify capsule pager dot follow-drag linkage responds during mid-drag and resets cleanly on rebound
  const midDragProgress = await page.evaluate(() => {
    const stage = document.querySelector('.bot-stage')!
    const pager = document.querySelector('.wall-pager')! as HTMLElement
    const rect = stage.getBoundingClientRect()
    const y = rect.top + rect.height / 2
    stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 12, pointerType: 'touch', isPrimary: true, clientX: rect.left + 400, clientY: y }))
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 12, pointerType: 'touch', isPrimary: true, clientX: rect.left + 320, clientY: y }))
    const during = parseFloat(pager.style.getPropertyValue('--drag-progress'))
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 12, pointerType: 'touch', isPrimary: true, clientX: rect.left + 380, clientY: y }))
    const after = parseFloat(pager.style.getPropertyValue('--drag-progress'))
    return { during, after }
  })
  assert(midDragProgress.during > 0.1 && midDragProgress.after === 0)

  // Verify needs-clear collapses banner, releases vertical space to Bot wall, shows Mac standby console, and handles unverified source safely
  const stageHeightWithNeeds = (await page.locator('.bot-stage').boundingBox())!.height
  deck.snapshot.items = []
  deck.snapshot.deliveries = [
    { uid: 'd1', number: 9001, botId: active.id, version: 1, lastEventId: 'e1', state: 'processed', at: at - 120_000 },
    { uid: 'd2', number: 9002, botId: active.id, version: 1, lastEventId: 'e2', state: 'processed', at: at - 60_000 }
  ]
  web.broadcast()
  await page.locator('.needs-panel').waitFor({ state: 'detached' })
  await page.locator('[data-needs-status="clear"]').waitFor()
  await page.locator('[data-wall-needs="clear"]').waitFor()
  // Keep non-stalled running sessions fresh relative to fake browser clock after earlier 3-minute P1 release test
  const fakeNow = await page.evaluate(() => Date.now())
  for (const b of deck.snapshot.bots) {
    for (const s of b.sessions) {
      if (s.light === 'running' && !s.stalled) {
        s.activityAt = fakeNow - 30_000
        s.at = fakeNow - 30_000
      }
    }
  }
  web.broadcast()
  // Click top-bar needs KPI to verify Mac · 值守 3-section standby control center
  await page.locator('.kpi-needs').click()
  await page.getByRole('heading', { name: 'Mac · 值守' }).waitFor()
  assert.equal(await page.locator('.standby-console .focus-card.alert-low').count(), 1)
  assert.equal(await page.locator('.standby-console .focus-card.alert-low .led.quota-low').count(), 1)
  assert.equal(await page.locator('.standby-console .focus-card.alert-low .led.error').count(), 0)
  const standbyQuotaColors = await page.evaluate(() => {
    const parseRgb = (color: string) => {
      const m = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0]
    }
    return {
      eyebrow: parseRgb(getComputedStyle(document.querySelector('.standby-console .focus-eyebrow.low')!).color),
      led: parseRgb(getComputedStyle(document.querySelector('.standby-console .focus-card.alert-low .led.quota-low')!).backgroundColor)
    }
  })
  assert(standbyQuotaColors.eyebrow[0] >= 235 && standbyQuotaColors.eyebrow[1] >= 120 && standbyQuotaColors.eyebrow[1] <= 170)
  assert(standbyQuotaColors.led[0] >= 235 && standbyQuotaColors.led[1] >= 100 && standbyQuotaColors.led[1] <= 165)
  assert.equal(await page.locator('.standby-console .active-bot-row').count(), 2)
  assert.equal(await page.locator('.standby-console .receipt-timeline .timeline-item').count(), 2)
  // Feature C: Active bots show live Chinese micro-actions + elapsed duration (never static "运行中 · N 个会话")
  const activeRowTexts = await page.locator('.standby-console .active-bot-row small').allTextContents()
  assert(activeRowTexts.some(t => /2 路并行 · .* · \d+m/.test(t)), JSON.stringify(activeRowTexts))
  assert(activeRowTexts.some(t => /正在修改代码 · \d+m/.test(t)), JSON.stringify(activeRowTexts))
  assert(activeRowTexts.every(t => !/个会话/.test(t)), JSON.stringify(activeRowTexts))

  // Feature B: Stalled session (>6m silent) shows amber badge on card (not red fault) and floats to top of ACTIVE & Bot detail
  const savedActiveForStall = deck.snapshot.bots.find(b => b.id === active.id)!.sessions
  deck.snapshot.bots.find(b => b.id === active.id)!.sessions = [
    {
      key: 'term_stalled_demo',
      title: '疑似卡顿会话',
      light: 'running',
      unread: false,
      at: at - 8 * 60_000,
      startedAt: at - 12 * 60_000,
      activityAt: at - 8 * 60_000,
      stalled: true,
      toolName: 'execute',
      actionLabel: '正在执行终端命令',
      revision: 'stalled-1',
      focus: savedActiveForStall[0]?.focus
    },
    ...savedActiveForStall
  ]
  web.broadcast()
  await page.locator('.bot-tile.running [data-stall-badge="true"]').waitFor()
  assert.match((await card(active.name).locator('[data-stall-badge="true"]').textContent())!, /疑似卡顿 · \d+m/)
  // Must stay running (not escalated to red error) and error KPI stays unchanged at 1
  assert(await card(active.name).evaluate(el => el.classList.contains('running') && !el.classList.contains('error')))
  assert.equal(await page.locator('.kpi.error b').textContent(), '1')
  // Stalled bot floats to very first row in Mac · 值守 ACTIVE list
  assert.equal(await page.locator('.standby-console .active-bot-row').first().getAttribute('data-stalled'), 'true')
  assert.match((await page.locator('.standby-console .active-bot-row').first().locator('small').textContent())!, /疑似卡顿 · \d+m 无进展/)
  // Clicking the stalled bot shows stalled session first in Bot detail
  await card(active.name).click()
  assert.equal(await page.locator('.session-row').first().locator('strong').textContent(), '疑似卡顿会话')
  assert.match((await page.locator('.session-row').first().locator('small').textContent())!, /疑似卡顿 · \d+m 无进展/)
  // Restore active sessions and return to standby
  deck.snapshot.bots.find(b => b.id === active.id)!.sessions = savedActiveForStall
  web.broadcast()
  await page.locator('.kpi-needs').click()
  await page.getByRole('heading', { name: 'Mac · 值守' }).waitFor()

  // Verify clicking low-quota focus card jumps to Quota detail, then back to standby
  await page.locator('.standby-console .focus-card.alert-low').click()
  await page.getByRole('heading', { name: '模型通道剩余额度' }).waitFor()
  const quotaHigY900 = await page.evaluate(() => {
    const rad = (sel: string) => parseFloat(getComputedStyle(document.querySelector(sel)!).borderTopLeftRadius)
    const val = document.querySelector('.quota-hero.low .quota-hero-val')!.getBoundingClientRect()
    const meter = document.querySelector('.quota-hero.low .meter')!.getBoundingClientRect()
    return {
      shell: rad('.inspector'),
      panel: rad('.quota-panel'),
      hero: rad('.quota-hero'),
      rightDelta: Math.abs(val.right - meter.right)
    }
  })
  assert.equal(quotaHigY900.shell, 20)
  assert.equal(quotaHigY900.panel, 12)
  assert.equal(quotaHigY900.hero, 8)
  assert(quotaHigY900.rightDelta <= 1)
  // Wait for smooth collapse transition then assert Bot wall gained vertical space
  await advance(400)
  const stageHeightCleared = (await page.locator('.bot-stage').boundingBox())!.height
  assert(stageHeightCleared > stageHeightWithNeeds + 40)
  // Unverified items source must show 待核, never green clear
  deck.snapshot.sources.items.failed = true
  web.broadcast()
  await page.locator('[data-needs-status="unverified"]').waitFor()
  await page.locator('[data-wall-needs="unverified"]').waitFor()
  assert.equal(await page.locator('[data-needs-status="clear"]').count(), 0)
  deck.snapshot.sources.items.failed = false
  web.broadcast()
  await page.locator('[data-needs-status="clear"]').waitFor()

  // Verify privacy mask hides sensitive text & inspector details
  await page.getByRole('button', { name: '隐私' }).click()
  await page.getByText('隐私遮罩已开启').waitFor()
  const hiddenTileName = await page.locator('.bot-tile .tile-name').first().evaluate(el => getComputedStyle(el).visibility)
  assert.equal(hiddenTileName, 'hidden')
  await page.getByRole('button', { name: '隐私' }).click()
  await page.locator('.privacy-shield').waitFor({ state: 'detached' })

  // Verify ambient mode keeps all active semantic animations alive & OLED pixel shift advances smoothly without overflow
  deck.snapshot.idle = true
  web.broadcast()
  const shiftBefore = await page.locator('.deck').getAttribute('data-pixel-shift')
  await advance(185_000)
  const ambientAndShift = await page.evaluate(() => {
    const deckEl = document.querySelector('.deck')!
    const runningTile = document.querySelector('.bot-tile.running')!
    const errorTile = document.querySelector('.bot-tile.error')!
    const waitingTile = document.querySelector('.bot-tile.waiting')!
    const tileStyle = getComputedStyle(runningTile)
    return {
      isAmbient: deckEl.classList.contains('ambient'),
      shiftAfter: deckEl.getAttribute('data-pixel-shift'),
      transform: getComputedStyle(deckEl).transform,
      auroraState: getComputedStyle(runningTile, '::before').animationPlayState,
      sheenState: getComputedStyle(runningTile, '::after').animationPlayState,
      speedAuroraState: getComputedStyle(document.querySelector('.speed-capsule')!, '::before').animationPlayState,
      errorState: getComputedStyle(errorTile, '::before').animationPlayState,
      waitingState: getComputedStyle(waitingTile, '::before').animationPlayState,
      auroraLo: parseFloat(tileStyle.getPropertyValue('--aurora-lo')),
      auroraHi: parseFloat(tileStyle.getPropertyValue('--aurora-hi')),
      sheenHi: parseFloat(tileStyle.getPropertyValue('--sheen-hi')),
      haloHi: parseFloat(tileStyle.getPropertyValue('--halo-hi')),
      docSize: [document.documentElement.scrollWidth, document.documentElement.scrollHeight]
    }
  })
  assert.equal(ambientAndShift.isAmbient, true)
  assert.notEqual(ambientAndShift.shiftAfter, shiftBefore)
  assert.notEqual(ambientAndShift.transform, 'none')
  assert.equal(ambientAndShift.auroraState, 'running')
  assert.equal(ambientAndShift.sheenState, 'running')
  assert.equal(ambientAndShift.speedAuroraState, 'running')
  assert.equal(ambientAndShift.errorState, 'running')
  assert.equal(ambientAndShift.waitingState, 'running')
  assert(ambientAndShift.auroraHi - ambientAndShift.auroraLo >= 0.5)
  assert(ambientAndShift.sheenHi >= 0.7 && ambientAndShift.haloHi >= 0.7)
  assert.deepEqual(ambientAndShift.docSize, [1536, 1024])

  // Verify clicking a fault bot acknowledges its old error, clears red tile & topbar count, keeps red dot in list, and re-alerts on newer error
  deck.snapshot.idle = false
  web.broadcast()
  assert.equal(await page.locator('.kpi.error b').textContent(), '1')
  assert(await card(fault.name).evaluate(el => el.classList.contains('error')))
  await card(fault.name).click()
  assert(await card(fault.name).evaluate(el => !el.classList.contains('error') && el.classList.contains('idle')))
  assert.equal(await page.locator('.kpi.error').count(), 0)
  assert.equal(await page.locator('.kpi:has-text("故障") b').textContent(), '0')
  assert.equal(await page.locator('[data-error-acked="true"]').textContent(), '已确认故障')
  assert.equal(await page.locator('.session-row .led.error').count(), 1)
  const storedAck = await page.evaluate(() => JSON.parse(localStorage.getItem('deck:acked-errors') ?? '{}'))
  assert(typeof storedAck[fault.id] === 'number' && storedAck[fault.id] >= at)
  // Newer failure on the same bot immediately turns card and topbar KPI red again
  const faultBot = deck.snapshot.bots.find(b => b.id === fault.id)!
  faultBot.sessions = [
    { key: 'term_fault_new', title: '新故障会话', light: 'error', unread: false, at: at + 60_000, revision: String(at + 60_000) },
    ...faultBot.sessions
  ]
  web.broadcast()
  await page.locator('.kpi.error b').filter({ hasText: '1' }).waitFor()
  assert(await card(fault.name).evaluate(el => el.classList.contains('error')))

  // Verify Remote Mic capsule toggle (OFF -> ON with live 3-bar wave + zero width jump -> OFF releasing track) & unavailable notice
  assert.equal(await page.locator('.mic-capsule').getAttribute('data-mic-state'), 'off')
  const micWidthOff = (await page.locator('.mic-capsule').boundingBox())!.width
  await page.locator('.mic-capsule').click()
  await page.locator('.mic-capsule[data-mic-state="on"]').waitFor()
  assert.equal(await page.locator('.mic-capsule .mic-bar').count(), 3)
  const micWidthOn = (await page.locator('.mic-capsule').boundingBox())!.width
  assert(Math.abs(micWidthOn - micWidthOff) <= 1, `mic width shifted: off=${micWidthOff}, on=${micWidthOn}`)
  assert.equal(mic.status().active, true)
  await page.locator('.mic-capsule').click()
  await page.locator('.mic-capsule[data-mic-state="off"]').waitFor()
  assert(await page.evaluate(() => Number(Reflect.get(window, 'stoppedMicTracks'))) >= 1)
  // Simulate BlackHole 2ch absent -> amber unavailable state & dismissible notice on click
  writeFileSync(micDevicesFile, JSON.stringify([]))
  await mic.refreshDevices(true)
  await page.locator('.mic-capsule[data-mic-state="unavailable"]').waitFor()
  assert.equal(await page.locator('.mic-capsule .mic-warn-dot').count(), 1)
  await page.locator('.mic-capsule').click()
  await page.locator('.mic-notice').waitFor()
  assert.match((await page.locator('.mic-notice').textContent()) ?? '', /BlackHole 2ch/)
  await page.locator('.mic-notice').click()
  await page.locator('.mic-notice').waitFor({ state: 'detached' })
  // Restore BlackHole 2ch before Work Items & compact viewport checks
  writeFileSync(micDevicesFile, JSON.stringify([
    { id: 1, uid: 'bh2ch', name: 'BlackHole 2ch', outputChannels: 2, inputChannels: 2, sampleRate: 48000, isVirtual: true }
  ]))
  await mic.refreshDevices(true)
  await page.locator('.mic-capsule[data-mic-state="off"]').waitFor()

  // Work Items same-slot 2-level board (Status Overview -> Concrete Items), Pin, Independent Briefing & 409 Optimistic Lock
  const workNow = await page.evaluate(() => Date.now())
  const syntheticAgg = aggregateWorkItems({
    rawItems: [
      {
        ...item(3, 'needs_you', true),
        uid: 'test-item',
        number: 1701,
        title: '双态合验事项：接口联调与策略拍板',
        doneMeans: '确认方案并完成全部验证',
        description: '合成决策背景与影响范围说明',
        links: [
          { kind: 'dispatch', ref: 'ctx_b1', title: '首次执行：契约检查', state: 'completed', agent: 'codex', startedAt: workNow - 7_200_000, settledAt: workNow - 5_400_000 },
          { kind: 'dispatch', ref: 'ctx_b2', title: '二次执行：构建回归', state: 'failed', agent: 'codex', startedAt: workNow - 3_600_000, settledAt: workNow - 1_800_000, reason: '回归断言失败' }
        ],
        createdAt: workNow - 10_800_000,
        updatedAt: workNow - 1_200_000,
        lastActivityAt: workNow - 1_200_000,
        closedAt: null
      },
      {
        uid: 'wi-stale',
        number: 1705,
        owner: { botId: active.id, name: active.name },
        title: '超时未更新的等待事项',
        doneMeans: '等待外部凭据下发后继续验证',
        description: '超过 24 小时未更新的遗留项',
        status: 'waiting',
        chat: { id: chat, title: '主线' },
        wait: { text: '等待外部审批回执' },
        links: [],
        version: 2,
        lastEventId: 'e2',
        createdAt: workNow - 40 * 3_600_000,
        updatedAt: workNow - 28 * 3_600_000,
        lastActivityAt: workNow - 28 * 3_600_000,
        closedAt: null
      },
      {
        uid: 'wi-done-today',
        number: 1706,
        owner: { botId: active.id, name: active.name },
        title: '今日已结项事项：缓存清理',
        doneMeans: '线上核验通过',
        status: 'done',
        chat: { id: chat, title: '主线' },
        links: [],
        version: 4,
        lastEventId: 'e4',
        createdAt: workNow - 6 * 3_600_000,
        updatedAt: workNow - 1_800_000,
        lastActivityAt: workNow - 1_800_000,
        closedAt: workNow - 1_800_000
      }
    ],
    rawRuns: [
      {
        id: 'run_e2e_1',
        objective: '跨端联合回归编排 item:1701',
        createdAt: workNow - 7_200_000,
        updatedAt: workNow - 1_200_000,
        tasks: [
          { id: 't1', title: '契约检查', status: 'completed', dispatchId: 'ctx_b1', createdAt: workNow - 7_200_000, completedAt: workNow - 5_400_000 },
          { id: 't2', title: '构建回归', status: 'failed', dispatchId: 'ctx_b2', createdAt: workNow - 3_600_000 }
        ]
      }
    ],
    now: workNow
  })
  deck.snapshot.workItems = syntheticAgg.workItems
  deck.snapshot.workItemsSummary = syntheticAgg.summary
  deck.snapshot.orchestrationGoals = syntheticAgg.orchestrationGoals
  deck.snapshot.workItemsMeta = { syncedAt: workNow, refreshing: false, errors: [], partial: false }
  web.broadcast()

  // Capture Bot wall top Y before switching to Work Items (must align pixel-for-pixel <= 1px)
  const botWallTopY = await page.evaluate(() => document.querySelector('.bot-grid')!.getBoundingClientRect().top - document.querySelector('.deck')!.getBoundingClientRect().top)

  // Switch same-slot left stage to「工作事项」(Level 1: 3×3 Open Status Overview Board, NO 2nd summary bar)
  await page.locator('[data-stage-tab="items"]').click()
  await page.locator('[data-work-view="overview"]').waitFor()
  assert.equal(await page.locator('.wi-overview-bar').count(), 0)
  assert.equal(await page.locator('[data-status-card]').count(), 9)
  assert.equal(await page.locator('[data-status-card]').first().getAttribute('data-status-card'), 'all_open')
  assert.equal(await page.locator('[data-status-card="done_today"]').count(), 0)
  assert.equal(await page.locator('[data-work-open-count]').textContent(), '2')
  assert.equal(await page.locator('[data-work-today-done]').textContent(), '1')
  // The hot summary can render before the asynchronous cold item list arrives.
  await page.locator('.wi-sc-preview-line', { hasText: '双态合验事项' }).first().waitFor()
  // Dual-tagged item #1701 appears in BOTH blocked and needs_decision cards while openCount stays 2
  assert.equal(await page.locator('[data-status-card="blocked"]').getAttribute('data-status-count'), '1')
  assert.equal(await page.locator('[data-status-card="needs_decision"]').getAttribute('data-status-count'), '1')

  // Verify Bot wall top Y vs Work Items L1 3×3 grid top Y (<= 1px) + Y900 4 HIG vertical lines & 0 overflow
  const wiGridTopY = await page.evaluate(() => document.querySelector('.wi-status-grid')!.getBoundingClientRect().top - document.querySelector('.deck')!.getBoundingClientRect().top)
  const topAlignDelta = Math.abs(wiGridTopY - botWallTopY)
  assert(topAlignDelta <= 1, `Bot wall top (${botWallTopY}) vs Work Items L1 grid top (${wiGridTopY}) delta=${topAlignDelta}`)
  console.log(`Y900 Bot Wall vs Work Items L1 Grid Top Y: bot=${botWallTopY.toFixed(1)}px / workL1=${wiGridTopY.toFixed(1)}px (delta=${topAlignDelta.toFixed(1)}px)`)

  const wiY900Lines = async () => page.evaluate(() => {
    const html = document.documentElement
    const deckEl = document.querySelector('.deck')!
    const rect = (sel: string) => document.querySelector(sel)!.getBoundingClientRect()
    const brand = rect('.identity')
    const wallTitle = rect('.wall-title')
    const stage = rect('.work-stage')
    const autoBar = rect('.auto-bar')
    const kpi = rect('.kpi-capsule')
    const quota = rect('.quota-mini')
    const clock = rect('.clock')
    const inspector = rect('.inspector')
    const minBtn = Math.min(...[...document.querySelectorAll('button')].filter(b => b.offsetHeight).map(b => b.offsetHeight))
    return {
      doc: [html.scrollWidth, html.scrollHeight],
      deck: [deckEl.scrollWidth, deckEl.scrollHeight],
      minBtn,
      lines: [brand.left, kpi.right, quota.left, clock.right],
      maxDelta: Math.max(
        Math.abs(brand.left - wallTitle.left),
        Math.abs(brand.left - stage.left),
        Math.abs(brand.left - autoBar.left),
        Math.abs(kpi.right - stage.right),
        Math.abs(quota.left - inspector.left),
        Math.abs(clock.right - inspector.right)
      )
    }
  })
  const wiL1 = await wiY900Lines()
  assert.deepEqual(wiL1.doc, [1536, 1024])
  assert.deepEqual(wiL1.deck, [1536, 1024])
  assert(wiL1.minBtn >= 48, `wiL1 minBtn=${wiL1.minBtn}`)
  assert(wiL1.maxDelta <= 0.1, JSON.stringify(wiL1))

  // Verify 3×3 status cards: centered central count row + tabular-nums + centered empty hint + left-aligned previews + 0 overflow
  const wiL1Cards = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.wi-status-card')]
    return cards.map(card => {
      const cardRect = card.getBoundingClientRect()
      const head = card.querySelector('.wi-sc-head')!
      const countRow = card.querySelector('.wi-sc-count-row')!
      const count = card.querySelector('.wi-sc-count')!
      const unit = card.querySelector('.wi-sc-unit')!
      const emptyEl = card.querySelector('.wi-sc-empty')
      const previewEl = card.querySelector('.wi-sc-preview-line')
      const countRect = count.getBoundingClientRect()
      const unitRect = unit.getBoundingClientRect()
      const rowContentCenter = (countRect.left + unitRect.right) / 2
      const cardCenter = (cardRect.left + cardRect.right) / 2
      const countStyle = getComputedStyle(count)
      return {
        tag: card.getAttribute('data-status-card'),
        headJustify: getComputedStyle(head).justifyContent,
        rowJustify: getComputedStyle(countRow).justifyContent,
        rowTextAlign: getComputedStyle(countRow).textAlign,
        countFontSize: parseFloat(countStyle.fontSize),
        tabularNums: countStyle.fontVariantNumeric,
        centerDelta: Math.abs(rowContentCenter - cardCenter),
        wrapped: unitRect.top > countRect.bottom - 2 || countRect.height > parseFloat(countStyle.fontSize) * 1.4,
        emptyTextAlign: emptyEl ? getComputedStyle(emptyEl).textAlign : null,
        previewTextAlign: previewEl ? getComputedStyle(previewEl).textAlign : null,
        overflowX: card.scrollWidth > card.clientWidth + 1,
        overflowY: card.scrollHeight > card.clientHeight + 1
      }
    })
  })
  assert.equal(wiL1Cards.length, 9)
  for (const c of wiL1Cards) {
    assert.equal(c.headJustify, 'space-between', `${c.tag} head justify`)
    assert.equal(c.rowJustify, 'center', `${c.tag} count-row justify`)
    assert.equal(c.rowTextAlign, 'center', `${c.tag} count-row text-align`)
    assert(c.countFontSize >= 40, `${c.tag} Y900 count fontSize=${c.countFontSize}`)
    assert.match(c.tabularNums, /tabular-nums/, `${c.tag} tabular-nums`)
    assert(c.centerDelta <= 1.5, `${c.tag} count centerDelta=${c.centerDelta}`)
    assert.equal(c.wrapped, false, `${c.tag} count-row wrapped`)
    if (c.emptyTextAlign !== null) assert.equal(c.emptyTextAlign, 'center', `${c.tag} empty text-align`)
    if (c.previewTextAlign !== null) assert.equal(c.previewTextAlign, 'left', `${c.tag} preview text-align`)
    assert.equal(c.overflowX, false, `${c.tag} card horizontal overflow`)
    assert.equal(c.overflowY, false, `${c.tag} card vertical overflow`)
  }

  // Drill down Level 1 -> Level 2 by clicking「待决策」card (back button lives in Row 1 .wall-nav, NO 3-row header stack)
  await page.locator('[data-status-card="needs_decision"]').click()
  await page.locator('[data-work-view="list"]').waitFor()
  assert.equal(await page.locator('.wall-nav [data-wi-back="true"]').count(), 1)
  assert.equal(await page.locator('.work-stage [data-wi-back="true"]').count(), 0)
  assert.equal(await page.locator('.wi-list-bar-top').count(), 0)
  assert.equal(await page.locator('[data-wi-scope-label="true"]').textContent(), '待决策')
  assert.equal(await page.locator('[data-work-item-number="1701"]').count(), 1)
  const wiL2 = await wiY900Lines()
  assert.deepEqual(wiL2.doc, [1536, 1024])
  assert(wiL2.minBtn >= 48, `wiL2 minBtn=${wiL2.minBtn}`)
  assert(wiL2.maxDelta <= 0.1, JSON.stringify(wiL2))

  // Switch to「全部未结」and verify pin toggle persists & floats pinned item to first position
  await page.locator('[data-rail-tag="all_open"]').click()
  await page.locator('[data-work-item-number="1705"]').waitFor()
  assert.equal(await page.locator('[data-work-item-number="1705"] [data-stale-badge="true"]').count(), 1)
  await page.route('**/api/items/**/pin', async route => {
    const pinned = Boolean(route.request().postDataJSON().pinned)
    deck.snapshot.workItems = (deck.snapshot.workItems ?? []).map(w => w.number === 1705 ? { ...w, pinned } : w)
      .sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.updatedAt - a.updatedAt))
    web.broadcast()
    await route.fulfill({ json: { uid: 'wi-stale', number: 1705, pinned } })
  })
  await page.locator('[data-work-item-number="1705"] .wi-pin-btn').click()
  await page.locator('[data-work-item-number="1705"][data-pinned="true"]').waitFor()
  const firstNumAfterPin = await page.locator('.wi-item-card').first().getAttribute('data-work-item-number')
  assert.equal(firstNumAfterPin, '1705')
  await page.unroute('**/api/items/**/pin')

  // Click item #1701 -> Right Inspector links with Done means, merged executions, multi-question decision & 409 optimistic lock
  await page.locator('[data-work-item-number="1701"] .wi-card-body-btn').click()
  await page.locator('.work-item-inspector').waitFor()
  assert.equal(await page.locator('.inspector-eyebrow').textContent(), 'LIVE · 工作事项 #1701')
  assert.equal(await page.locator('.work-item-inspector .wi-exec-row').count(), 2)
  // Forbidden write buttons must NEVER exist
  assert.equal(await page.locator('.work-item-inspector').getByRole('button', { name: /追加|催办|暂停|结项|附件/ }).count(), 0)

  // Verify 409 Conflict optimistic lock interception shows amber banner & refreshes latest question without losing draft note
  await page.unroute('**/api/items/1701/decide')
  await page.route('**/api/items/1701/decide', async route => {
    const latestDetail = {
      uid: 'test-item', number: 1701, botId: bot.id, owner: bot.name, chatId: chat,
      title: '双态合验事项：接口联调与策略拍板', status: 'needs-you', version: 4,
      lastEventId: 'e4', questionEvent: 'q4', updatedAt: workNow,
      context: '最新决策背景（v4）', question: '最新变更后的确认题',
      asks: [{ text: '确认最新变更后的选项？', options: [{ label: '同意新版', detail: '', recommended: true }], multi: false }],
      answerable: true
    }
    await route.fulfill({
      status: 409,
      json: {
        error: 'question_changed',
        message: '事项问题已更新或已处理，已拦截旧答复，请核对最新内容',
        conflict: true,
        latest: latestDetail
      }
    })
  })
  await page.locator('.work-item-inspector textarea').first().fill('保留的草稿说明')
  await page.locator('.work-item-inspector textarea').nth(1).fill('补充理由')
  await page.getByRole('button', { name: '核对发送正文' }).click()
  await page.getByRole('button', { name: '确认转交 Bot' }).click()
  await page.locator('[data-conflict-banner="true"]').waitFor()
  assert.match((await page.locator('[data-conflict-banner="true"]').textContent()) ?? '', /拦截旧答复.*保留的草稿说明/)
  await page.getByRole('heading', { name: /确认最新变更后的选项/ }).waitFor()
  await page.unroute('**/api/items/1701/decide')

  // Return to Level 1 via breadcrumb button, then test keyword search
  await page.locator('[data-wi-back="true"]').click()
  await page.locator('[data-work-view="overview"]').waitFor()
  await page.locator('[data-work-search="true"]').fill('超时未更新')
  await page.locator('[data-work-view="list"]').waitFor()
  assert.equal(await page.locator('.wi-item-card').count(), 1)
  assert.equal(await page.locator('[data-work-item-number="1705"]').count(), 1)
  await page.locator('[data-wi-back="true"]').click()
  await page.locator('[data-work-view="overview"]').waitFor()

  // Open independent「工作简报」button -> verify zero parent-child inversion (no briefing entry btn, back btn in Row 1 .wall-nav, no .wi-briefing-bar)
  await page.locator('[data-briefing-btn="true"]').click()
  await page.locator('[data-work-view="briefing"]').waitFor()
  assert.equal(await page.locator('[data-briefing-btn="true"]').count(), 0)
  assert.equal(await page.locator('.wall-nav [data-briefing-close="true"]').count(), 1)
  assert.equal(await page.locator('.wi-briefing-bar').count(), 0)
  assert.equal(await page.locator('[data-briefing-count="completed"]').textContent(), '1')
  assert.equal(await page.locator('[data-briefing-count="updatedOpen"]').textContent(), '1')
  assert.equal(await page.locator('[data-briefing-count="carriedOver"]').textContent(), '1')
  assert.equal(await page.locator('[data-briefing-count="orchestrations"]').textContent(), '1')
  const wiBrief = await wiY900Lines()
  assert.deepEqual(wiBrief.doc, [1536, 1024])
  assert(wiBrief.minBtn >= 48, `wiBrief minBtn=${wiBrief.minBtn}`)
  assert(wiBrief.maxDelta <= 0.1, JSON.stringify(wiBrief))
  console.log(`Y900 Work Items HIG 4 vertical lines (L1/L2/Briefing): ${wiL1.lines.map(n => n.toFixed(1) + 'px').join(' / ')} (max delta=${Math.max(wiL1.maxDelta, wiL2.maxDelta, wiBrief.maxDelta).toFixed(1)}px)`)

  // Clicking a briefing KPI toggles focused group and clicking again restores all 4 groups
  await page.locator('[data-briefing-kpi="completed"]').click()
  assert.equal(await page.locator('[data-briefing-group]').count(), 1)
  assert.equal(await page.locator('[data-briefing-group="completed"]').count(), 1)
  await page.locator('[data-briefing-kpi="completed"]').click()
  assert.equal(await page.locator('[data-briefing-group]').count(), 4)

  await page.locator('[data-briefing-period="yesterday"]').click()
  assert.equal(await page.locator('[data-briefing-count="completed"]').textContent(), '0')
  await page.locator('[data-briefing-period="week"]').click()
  assert.equal(await page.locator('[data-briefing-count="completed"]').textContent(), '1')
  await page.locator('[data-briefing-item="1706"]').click()
  assert.equal(await page.locator('.inspector-eyebrow').textContent(), 'LIVE · 工作事项 #1706')
  await page.locator('[data-briefing-close="true"]').click()
  await page.locator('[data-work-view="overview"]').waitFor()

  // Verify returning from Briefing remembers Level 2 position accurately
  await page.locator('[data-status-card="blocked"]').click()
  await page.locator('[data-work-view="list"]').waitFor()
  assert.equal(await page.locator('[data-wi-scope-label="true"]').textContent(), '执行受阻')
  await page.locator('[data-briefing-btn="true"]').click()
  await page.locator('[data-work-view="briefing"]').waitFor()
  await page.locator('[data-briefing-close="true"]').click()
  await page.locator('[data-work-view="list"]').waitFor()
  assert.equal(await page.locator('[data-wi-scope-label="true"]').textContent(), '执行受阻')
  await page.locator('[data-wi-back="true"]').click()
  await page.locator('[data-work-view="overview"]').waitFor()

  // Verify 1280×800 zero overflow across Work Items L1, L2 & Briefing (and desktop filter rail stays expanded)
  await page.setViewportSize({ width: 1280, height: 800 })
  for (const check of [
    async () => { await page.locator('[data-work-view="overview"]').waitFor() },
    async () => {
      await page.locator('[data-enter-all-open="true"]').click()
      await page.locator('[data-work-view="list"]').waitFor()
      assert.equal(await page.locator('[data-work-filter-toggle="true"]').count(), 0, '1280x800 must not show mobile filter toggle')
      assert.equal(await page.locator('[data-work-filters-drawer="true"]').count(), 0, '1280x800 must not use mobile filter drawer')
      assert(await page.locator('.wi-tag-rail').evaluate(el => el.getBoundingClientRect().height > 30), '1280x800 filter rail must stay expanded')
    },
    async () => { await page.locator('[data-briefing-btn="true"]').click(); await page.locator('[data-work-view="briefing"]').waitFor() }
  ]) {
    await check()
    const dims = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight])
    assert.deepEqual(dims, [1280, 800])
  }
  await page.locator('[data-briefing-close="true"]').click()
  await page.locator('[data-wi-back="true"]').click()
  await page.locator('[data-stage-tab="bots"]').click()
  await page.locator('.bot-grid').waitFor()
  assert.equal(await page.locator('.bot-grid').getAttribute('data-cols'), '3')
  assert.equal(await page.locator('.bot-grid').getAttribute('data-stacked'), 'false')
  await page.setViewportSize({ width: 1536, height: 1024 })
  assert.equal(await page.locator('.bot-grid').getAttribute('data-cols'), '3')
  assert.equal(await page.locator('.bot-grid').getAttribute('data-stacked'), 'false')

  // Deck Signals (Step 1): 3 equal-width tabs (BOT | 事项 | 态势), Empty State, Long-Text Signals, Fault KPI Integration & Mac Open-Link
  // 1) Verify empty signals state (Calm Tech silent tab dot, zero numeric badges on tabs, onboarding card, 4 HIG lines)
  assert.equal(await page.locator('.wall-tab-badge').count(), 0)
  assert.equal(await page.locator('[data-signals-tab-dot]').count(), 0)
  assert.equal((await page.locator('[data-stage-tab="items"]').textContent())?.trim(), '事项')
  assert.equal((await page.locator('[data-stage-tab="signals"]').textContent())?.trim(), '态势')
  const threeTabWidths = await page.locator('.wall-tabs .wall-tab').evaluateAll(els => els.map(el => el.getBoundingClientRect().width))
  assert.equal(threeTabWidths.length, 3)
  assert(Math.max(...threeTabWidths) - Math.min(...threeTabWidths) <= 1.5, `tabs not equal width: ${threeTabWidths}`)

  await page.locator('[data-stage-tab="signals"]').click()
  await page.locator('[data-signals-empty="true"]').waitFor()
  assert.equal(await page.locator('.wall-nav [data-work-refresh]').count(), 0)
  const emptySigTopY = await page.evaluate(() => document.querySelector('.signals-stage')!.getBoundingClientRect().top - document.querySelector('.deck')!.getBoundingClientRect().top)
  assert(Math.abs(emptySigTopY - botWallTopY) <= 1, `Empty signals top (${emptySigTopY}) vs bot (${botWallTopY})`)

  // 2) Inject synthetic normal/warn/error/missing-stale + extra-long text signals via Channel A files
  const sigDir = join(directory, 'e2e-signals')
  const sigExpected = join(directory, 'e2e-signals.expected.json')
  mkdirSync(sigDir, { recursive: true })
  const sigNow = await page.evaluate(() => Date.now())
  writeFileSync(sigExpected, JSON.stringify([
    { id: 'sig-missing', group: '超长预期分组名', title: '预期但缺失文件的防假绿验证信号标题名称超长截断测试', staleAfterSec: 7200, activeDays: 'daily', priority: 70 }
  ]))
  writeFileSync(join(sigDir, 'sig-error.json'), JSON.stringify({
    id: 'sig-error',
    group: '核心巡检超级长分组',
    title: '合成核心链路定时巡检超长标题测试二十四个字截断验证边界',
    status: 'error',
    headline: '这是一个故意超出四十字符上限的合成故障摘要用来验证服务端截断和前端四档视口零溢出渲染效果',
    updatedAt: sigNow - 120_000,
    staleAfterSec: 3600,
    activeDays: 'daily',
    priority: 100,
    itemNumber: 1701,
    deepLink: 'https://example.invalid/patrol/detail',
    metrics: [
      { label: '入口可用率超长标签', value: '91.234567890123%', delta: '-8.7654321%', tone: 'error' },
      { label: '下游报错数', value: '18', delta: '+18', tone: 'error' },
      { label: 'P95延迟', value: '420ms', tone: 'warn' },
      { label: '探针通过', value: '14/16', tone: 'neutral' }
    ],
    alerts: [
      { level: 'error', text: '这是一条故意超过六十字符限制的合成故障告警明细文本用于核验截断后在卡片和右侧栏均不发生任何水平或垂直溢出问题' },
      { level: 'warn', text: '次要告警：重试队列堆积 12 条' }
    ]
  }))
  writeFileSync(join(sigDir, 'sig-warn.json'), JSON.stringify({
    id: 'sig-warn',
    group: '集群',
    title: '合成设备池在线健康巡检',
    status: 'warn',
    headline: '2 台设备待唤醒，其余采集正常',
    updatedAt: sigNow - 300_000,
    staleAfterSec: 3600,
    activeDays: 'weekdays',
    priority: 80,
    deepLink: 'orca://item/1701',
    metrics: [
      { label: '在线率', value: '94.0%', delta: '-2%', tone: 'warn' },
      { label: '就绪节点', value: '47/50', tone: 'ok' }
    ],
    alerts: [
      { level: 'warn', text: '节点 #12 与 #28 连续两轮心跳延迟偏高' }
    ]
  }))
  writeFileSync(join(sigDir, 'sig-ok.json'), JSON.stringify({
    id: 'sig-ok',
    group: '网关',
    title: '合成边缘网关探针',
    status: 'ok',
    headline: '全部节点绿灯运行，响应稳定',
    updatedAt: sigNow - 60_000,
    staleAfterSec: 3600,
    activeDays: 'daily',
    priority: 60,
    metrics: [
      { label: '可用率', value: '100%', tone: 'ok' },
      { label: '平均耗时', value: '38ms', tone: 'ok' }
    ],
    alerts: []
  }))

  const syntheticSignals = readSignalsSnapshot({ signalsDir: sigDir, expectedFile: sigExpected, now: sigNow })
  assert.deepEqual(syntheticSignals.summary, { total: 4, ok: 1, warn: 1, error: 1, stale: 1, unknown: 0 })
  deck.snapshot.signals = syntheticSignals
  web.broadcast()

  await page.locator('[data-signals-view="grid"]').waitFor()
  assert.equal(await page.locator('.signal-card').count(), 4)
  assert.equal(await page.locator('.wall-tab-badge').count(), 0)
  assert.equal(await page.locator('[data-signals-tab-dot="error"]').count(), 1)
  assert.equal((await page.locator('[data-stage-tab="signals"]').textContent())?.trim(), '态势')
  assert.match((await page.locator('[data-signals-summary="true"]').textContent()) ?? '', /1 项故障.*1 项告警.*1 项超期/)

  // Verify Y900 1536×1024 top Y alignment across BOT / 事项 / 态势 (<= 1px, ~173.0px) and 4 HIG vertical lines (0.0px delta)
  const sigY900 = await page.evaluate(() => {
    const html = document.documentElement
    const deckEl = document.querySelector('.deck')!
    const rect = (sel: string) => document.querySelector(sel)!.getBoundingClientRect()
    const brand = rect('.identity')
    const wallTitle = rect('.wall-title')
    const stage = rect('.signals-stage')
    const grid = rect('.signals-grid')
    const autoBar = rect('.auto-bar')
    const kpi = rect('.kpi-capsule')
    const quota = rect('.quota-mini')
    const clock = rect('.clock')
    const inspector = rect('.inspector')
    const minBtn = Math.min(...[...document.querySelectorAll('button')].filter(b => b.offsetHeight).map(b => b.offsetHeight))
    const cardsOverflow = [...document.querySelectorAll('.signal-card')].some(c => c.scrollWidth > c.clientWidth + 1)
    return {
      doc: [html.scrollWidth, html.scrollHeight],
      deck: [deckEl.scrollWidth, deckEl.scrollHeight],
      minBtn,
      cardsOverflow,
      stageTopY: stage.top - deckEl.getBoundingClientRect().top,
      gridTopY: grid.top - deckEl.getBoundingClientRect().top,
      lines: [brand.left, kpi.right, quota.left, clock.right],
      maxDelta: Math.max(
        Math.abs(brand.left - wallTitle.left),
        Math.abs(brand.left - stage.left),
        Math.abs(brand.left - autoBar.left),
        Math.abs(kpi.right - stage.right),
        Math.abs(quota.left - inspector.left),
        Math.abs(clock.right - inspector.right)
      )
    }
  })
  assert.deepEqual(sigY900.doc, [1536, 1024])
  assert.deepEqual(sigY900.deck, [1536, 1024])
  assert.equal(sigY900.cardsOverflow, false)
  assert(sigY900.minBtn >= 48, `sigY900 minBtn=${sigY900.minBtn}`)
  assert(sigY900.maxDelta <= 0.1, JSON.stringify(sigY900))
  assert(Math.abs(sigY900.gridTopY - botWallTopY) <= 1, `Signals top (${sigY900.gridTopY}) vs bot (${botWallTopY})`)
  assert(Math.abs(sigY900.gridTopY - wiGridTopY) <= 1, `Signals top (${sigY900.gridTopY}) vs workL1 (${wiGridTopY})`)
  console.log(`Y900 3-Tab Top Y (BOT / 事项 / 态势): ${botWallTopY.toFixed(1)}px / ${wiGridTopY.toFixed(1)}px / ${sigY900.gridTopY.toFixed(1)}px (delta=${Math.max(Math.abs(wiGridTopY - botWallTopY), Math.abs(sigY900.gridTopY - botWallTopY)).toFixed(1)}px) | 4 HIG lines: ${sigY900.lines.map(n => n.toFixed(1) + 'px').join(' / ')} (max delta=${sigY900.maxDelta.toFixed(1)}px)`)

  // Click signal card -> Right Inspector details + Mac open-link API (never window.open)
  let openLinkCalls: string[] = []
  await page.evaluate(() => {
    let windowOpenCount = 0
    Object.defineProperty(window, '__windowOpenCount', { get: () => windowOpenCount, configurable: true })
    window.open = () => { windowOpenCount++; return null }
  })
  await page.route('**/api/open-link', async route => {
    openLinkCalls.push(String(route.request().postDataJSON()?.url ?? ''))
    await route.fulfill({ json: { message: '已请求 Mac 打开链接 · 锁屏时请在 Mac 解锁' } })
  })
  await page.locator('[data-signal-id="sig-error"]').click()
  await page.locator('[data-signal-inspector="sig-error"]').waitFor()
  assert.match((await page.locator('.inspector-eyebrow').textContent()) ?? '', /LIVE · 态势 · 故障/)
  await page.locator('[data-signal-open-mac="true"]').click()
  await page.locator('.toast').filter({ hasText: /已请求 Mac 打开链接/ }).waitFor()
  assert.deepEqual(openLinkCalls, ['https://example.invalid/patrol/detail'])
  assert.equal(await page.evaluate(() => Number(Reflect.get(window, '__windowOpenCount'))), 0)
  await page.unroute('**/api/open-link')

  // Switch back to BOT tab, verify top-bar Fault KPI includes ONLY signal error (+1 to 1 bot error = 2, NOT warn/stale),
  // and clicking Fault KPI lists「态势 · ...」without ever auto-switching left stage tab!
  await page.locator('[data-stage-tab="bots"]').click()
  await page.locator('.bot-grid').waitFor()
  assert.equal(await page.locator('[data-kpi-faults="true"] b').textContent(), '2')
  await page.locator('[data-kpi-faults="true"]').click()
  await page.locator('[data-faults-inspector="active"]').waitFor()
  assert.match((await page.locator('[data-fault-source="signal:sig-error"]').textContent()) ?? '', /态势 · /)
  await page.locator('[data-fault-source="signal:sig-error"]').click()
  await page.locator('[data-signal-inspector="sig-error"]').waitFor()
  // Left stage MUST still be on BOT wall (never auto-switched)
  assert.equal(await page.locator('.bot-grid').count(), 1)
  assert.equal(await page.locator('[data-stage-tab="bots"]').getAttribute('aria-selected'), 'true')

  // Verify 1280×800 zero overflow on Signals view with long-text samples
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.locator('[data-stage-tab="signals"]').click()
  await page.locator('[data-signals-view="grid"]').waitFor()
  const sig1280 = await page.evaluate(() => {
    const html = document.documentElement
    const deckEl = document.querySelector('.deck')!
    const cardsOverflow = [...document.querySelectorAll('.signal-card')].some(c => c.scrollWidth > c.clientWidth + 1)
    const inspScroll = document.querySelector('.inspector-scroll')!
    return {
      doc: [html.scrollWidth, html.scrollHeight],
      deck: [deckEl.scrollWidth, deckEl.scrollHeight],
      cardsOverflow,
      inspHOverflow: inspScroll.scrollWidth > inspScroll.clientWidth + 1
    }
  })
  assert.deepEqual(sig1280.doc, [1280, 800])
  assert.deepEqual(sig1280.deck, [1280, 800])
  assert.equal(sig1280.cardsOverflow, false)
  assert.equal(sig1280.inspHOverflow, false)
  await page.locator('[data-stage-tab="bots"]').click()
  await page.locator('.bot-grid').waitFor()
  await page.setViewportSize({ width: 1536, height: 1024 })

  // =========================================================================
  // V0.3 Step 2: Context Lens (P1–P4 arbitration, fixed-height slot 0px shift,
  // pure opacity fade, pin/pause/resume, card navigation, privacy shield & permission hint)
  // =========================================================================
  const sampleLensChrome = {
    enabled: true,
    active: true,
    sourceApp: 'Google Chrome' as const,
    sourceKind: 'chrome' as const,
    matchedAt: at + 5000,
    reason: '关联 事项 / 态势 / 知识图谱 · PR/MR 双重命中',
    permissionMissing: false,
    matches: [
      {
        id: 'item:1701',
        kind: 'item' as const,
        title: '#1701 隔离测试事项',
        subtitle: `${bot.name} · 待拍板`,
        reason: 'PR/MR 双重命中',
        score: 105,
        itemNumber: 1701,
        focus: listed.focus
      },
      {
        id: 'signal:sig-error',
        kind: 'signal' as const,
        title: '线上核心链路定时巡检超长标题验证截断保护不溢出布局',
        subtitle: '巡检 · 发现 2 个核心接口报错超长摘要验证',
        reason: '态势关键词命中',
        score: 88,
        signalId: 'sig-error',
        itemNumber: 1701
      },
      {
        id: 'session:active:newest',
        kind: 'session' as const,
        title: 'newest',
        subtitle: active.name,
        reason: '会话主题相关',
        score: 76,
        botId: active.id,
        focus: 'term_newest'
      },
      {
        id: 'knowledge:node:101',
        kind: 'knowledge' as const,
        title: 'WebAudio RingBuffer 低延迟实践笔记',
        subtitle: 'Orca Chrome 知识图谱已读',
        reason: '知识图谱已读',
        score: 98
      }
    ]
  }

  // 1) P2 Needs You protection: fixed-height slot MUST NOT shift pending question top coordinate by even 1px
  deck.snapshot.items = [listed]
  deck.snapshot.contextLens = emptyContextLensSnapshot()
  web.broadcast()
  await page.locator('[data-p1-release="true"]').click().catch(() => {})
  await page.locator('.inspector[data-rail-priority="P2"]').waitFor()
  await page.locator('.question h2').first().waitFor()
  await page.evaluate(() => Promise.all(document.querySelector('.inspector-view')?.getAnimations().map(a => a.finished) ?? []))
  const p2TopBefore = await page.evaluate(() => ({
    slotHeight: document.querySelector('.lens-slot')!.getBoundingClientRect().height,
    questionTop: document.querySelector('.question')!.getBoundingClientRect().top,
    stickyTop: document.querySelector('.inspector-sticky .primary.amber')!.getBoundingClientRect().top
  }))
  assert.equal(Math.round(p2TopBefore.slotHeight), 48)

  deck.snapshot.contextLens = sampleLensChrome
  web.broadcast()
  await page.locator('[data-lens-cue="true"]').waitFor()
  const p2TopAfter = await page.evaluate(() => ({
    priority: document.querySelector('.inspector')!.getAttribute('data-rail-priority'),
    slotHeight: document.querySelector('.lens-slot')!.getBoundingClientRect().height,
    questionTop: document.querySelector('.question')!.getBoundingClientRect().top,
    stickyTop: document.querySelector('.inspector-sticky .primary.amber')!.getBoundingClientRect().top,
    cueText: document.querySelector('[data-lens-cue="true"]')?.textContent?.trim() ?? ''
  }))
  assert.equal(p2TopAfter.priority, 'P2', 'Context Lens MUST NOT cover Needs You under P2')
  assert.equal(Math.abs(p2TopAfter.questionTop - p2TopBefore.questionTop), 0, 'P2 fixed slot must cause 0.0px vertical shift to Needs You')
  assert.equal(Math.abs(p2TopAfter.stickyTop - p2TopBefore.stickyTop), 0, 'P2 fixed slot must cause 0.0px vertical shift to sticky action bar')
  assert.match(p2TopAfter.cueText, /感知到 Google Chrome/)

  // Clicking cue enters Lens with return-to-needs button, and returning restores P2
  await page.locator('[data-lens-cue="true"]').click()
  await page.locator('[data-context-lens="active"]').waitFor()
  await page.locator('[data-lens-return="true"]').click()
  await page.locator('.inspector[data-rail-priority="P2"]').waitFor()

  // 2) Clear Needs You -> P3 Live Second Brain takes over smoothly with pure opacity animation (<= 200ms)
  deck.snapshot.items = []
  web.broadcast()
  await page.locator('.inspector[data-rail-priority="P3"]').waitFor()
  await page.locator('[data-context-lens="active"]').waitFor()
  const p3Check = await page.evaluate(() => {
    const view = document.querySelector('.inspector-view.lens-fade')!
    const style = getComputedStyle(view)
    const html = document.documentElement
    const deckEl = document.querySelector('.deck')!
    const inspScroll = document.querySelector('.inspector-scroll')!
    return {
      animName: style.animationName,
      animDurSec: parseFloat(style.animationDuration),
      eyebrow: document.querySelector('.inspector-eyebrow')?.textContent?.trim(),
      doc: [html.scrollWidth, html.scrollHeight],
      deck: [deckEl.scrollWidth, deckEl.scrollHeight],
      inspHOverflow: inspScroll.scrollWidth > inspScroll.clientWidth + 1
    }
  })
  assert.equal(p3Check.animName, 'context-lens-fade-in')
  assert(p3Check.animDurSec <= 0.21, `Context Lens fade duration ${p3Check.animDurSec}s exceeded 200ms`)
  assert.equal(p3Check.eyebrow, 'LIVE · 第二大脑')
  assert.deepEqual(p3Check.doc, [1536, 1024])
  assert.deepEqual(p3Check.deck, [1536, 1024])
  assert.equal(p3Check.inspHOverflow, false)

  // Verify 3-Tab alignment & Y900 4 vertical lines still 0.0px with Context Lens active
  const y900LensGrid = await page.evaluate(() => {
    const rect = (sel: string) => document.querySelector(sel)!.getBoundingClientRect()
    const brand = rect('.identity')
    const kpi = rect('.kpi-capsule')
    const quota = rect('.quota-mini')
    const inspector = rect('.inspector')
    const clock = rect('.clock')
    const botTop = rect('.bot-grid').top
    return {
      v1: brand.left,
      v2: kpi.right,
      v3: inspector.left,
      v4: inspector.right,
      quotaDelta: Math.abs(quota.left - inspector.left),
      clockDelta: Math.abs(clock.right - inspector.right),
      botTop
    }
  })
  assert.equal(y900LensGrid.quotaDelta, 0)
  assert.equal(y900LensGrid.clockDelta, 0)
  assert(Math.abs(y900LensGrid.v1 - 24) <= 0.5 && Math.abs(y900LensGrid.v4 - 1512) <= 0.5)

  // Optional 1536×1024 Context Lens preview screenshot capture when requested via env
  if (process.env.SAVE_CONTEXT_LENS_PREVIEW_PATH) {
    await page.screenshot({ path: process.env.SAVE_CONTEXT_LENS_PREVIEW_PATH })
  }

  // 3) Pin (`钉住`) locks current Lens against context switches and clears until unpinned
  await page.locator('[data-lens-pin="true"]').click()
  await page.locator('[data-lens-pinned-badge="true"]').waitFor()
  deck.snapshot.contextLens = emptyContextLensSnapshot()
  web.broadcast()
  await advance(1_000)
  assert.equal(await page.locator('[data-lens-source-app="Google Chrome"]').count(), 1, 'pinned lens must stay locked')
  await page.locator('[data-lens-pin="true"]').click()
  await page.getByRole('heading', { name: 'Mac · 值守' }).waitFor()

  // 4) Restore live Lens & verify card navigation (Signal + Item)
  deck.snapshot.contextLens = sampleLensChrome
  web.broadcast()
  await page.locator('[data-context-lens="active"]').waitFor()
  await page.locator('[data-lens-match="signal:sig-error"]').click()
  await page.locator('[data-signal-inspector="sig-error"]').waitFor()
  assert.equal(await page.locator('.inspector').getAttribute('data-rail-priority'), 'P1')

  // 5) P1 fixed-height slot (0px shift) + 3-minute idle auto-release back to P3
  await card(active.name).click()
  await page.locator('.session-row').first().waitFor()
  await page.evaluate(() => Promise.all(document.querySelector('.inspector-view')?.getAnimations().map(a => a.finished) ?? []))
  const p1Before = await page.evaluate(() => document.querySelector('.session-row')!.getBoundingClientRect().top)
  deck.snapshot.contextLens = emptyContextLensSnapshot()
  web.broadcast()
  await page.locator('[data-p1-release="true"]').waitFor()
  const p1Mid = await page.evaluate(() => document.querySelector('.session-row')!.getBoundingClientRect().top)
  deck.snapshot.contextLens = sampleLensChrome
  web.broadcast()
  await page.locator('[data-lens-cue="true"]').waitFor()
  const p1After = await page.evaluate(() => document.querySelector('.session-row')!.getBoundingClientRect().top)
  assert.equal(Math.abs(p1Mid - p1Before), 0, 'P1 fixed slot must cause 0.0px vertical shift')
  assert.equal(Math.abs(p1After - p1Before), 0, 'P1 fixed slot cue arrival must cause 0.0px vertical shift')

  await advance(178_000)
  assert.equal(await page.locator('.inspector').getAttribute('data-rail-priority'), 'P1', 'P1 must hold before 3min idle')
  await advance(3_000)
  await page.locator('.inspector[data-rail-priority="P3"]').waitFor()
  await page.locator('[data-context-lens="active"]').waitFor()

  // 5b) Clicking an already-selected card (Bot / Signal / WorkItem) deselects back to default view
  // (P3 Live Second Brain when Context Lens is active, P4 Mac · 值守 when inactive),
  // while preserving the right-rail `← 返回默认视图` button.
  await card(active.name).click()
  await page.locator('.inspector[data-rail-priority="P1"]').waitFor()
  await page.locator('[data-lens-cue="true"]').waitFor()
  await card(active.name).click()
  await page.locator('.inspector[data-rail-priority="P3"]').waitFor()
  await page.locator('[data-context-lens="active"]').waitFor()

  // Signal card toggle-deselect with active Context Lens + P1 cue click direct switch
  await page.locator('[data-stage-tab="signals"]').click()
  await page.locator('[data-signal-id="sig-error"]').waitFor()
  await page.locator('[data-signal-id="sig-error"]').click()
  await page.locator('[data-signal-inspector="sig-error"]').waitFor()
  assert.equal(await page.locator('.inspector').getAttribute('data-rail-priority'), 'P1')
  assert.match((await page.locator('[data-lens-cue="true"]').textContent()) ?? '', /感知到 Google Chrome · 查看第二大脑/)
  await page.locator('[data-signal-id="sig-error"]').click()
  await page.locator('.inspector[data-rail-priority="P3"]').waitFor()
  await page.locator('[data-context-lens="active"]').waitFor()

  // Clicking P1 cue pill directly switches into LIVE · 第二大脑
  await page.locator('[data-signal-id="sig-error"]').click()
  await page.locator('[data-lens-cue="true"]').click()
  await page.locator('.inspector[data-rail-priority="P3"]').waitFor()
  await page.locator('[data-context-lens="active"]').waitFor()

  // Signal card toggle-deselect & `← 返回默认视图` when Context Lens is inactive (falls back to P4 Mac · 值守)
  deck.snapshot.contextLens = emptyContextLensSnapshot()
  web.broadcast()
  await page.getByRole('heading', { name: 'Mac · 值守' }).waitFor()
  await page.locator('[data-signal-id="sig-error"]').click()
  await page.locator('[data-p1-release="true"]').waitFor()
  await page.locator('[data-signal-id="sig-error"]').click()
  await page.getByRole('heading', { name: 'Mac · 值守' }).waitFor()
  await page.locator('[data-signal-id="sig-error"]').click()
  await page.locator('[data-p1-release="true"]').click()
  await page.getByRole('heading', { name: 'Mac · 值守' }).waitFor()

  // WorkItem card toggle-deselect (body + top header bar + briefing row) with active Context Lens
  deck.snapshot.contextLens = sampleLensChrome
  web.broadcast()
  await page.locator('[data-context-lens="active"]').waitFor()
  await page.locator('[data-stage-tab="items"]').click()
  await page.locator('[data-enter-all-open="true"]').click()
  await page.locator('[data-work-item-number="1701"] .wi-card-body-btn').waitFor()
  await page.locator('[data-work-item-number="1701"] .wi-card-body-btn').click()
  await page.locator('.inspector[data-rail-priority="P1"]').waitFor()
  await page.locator('[data-work-item-number="1701"] .wi-card-body-btn').click()
  await page.locator('.inspector[data-rail-priority="P3"]').waitFor()
  await page.locator('[data-context-lens="active"]').waitFor()
  // Clicking the top header bar (.wi-card-ident) of a WorkItem card also toggles selection
  await page.locator('[data-work-item-number="1701"] .wi-card-ident').click()
  await page.locator('.inspector[data-rail-priority="P1"]').waitFor()
  await page.locator('[data-work-item-number="1701"] .wi-card-ident').click()
  await page.locator('.inspector[data-rail-priority="P3"]').waitFor()
  // Briefing row toggle-deselect
  await page.locator('[data-briefing-btn="true"]').click()
  await page.locator('[data-briefing-item="1701"]').waitFor()
  await page.locator('[data-briefing-item="1701"]').click()
  await page.locator('.inspector[data-rail-priority="P1"]').waitFor()
  await page.locator('[data-briefing-item="1701"]').click()
  await page.locator('.inspector[data-rail-priority="P3"]').waitFor()
  await page.locator('[data-briefing-close="true"]').click()
  await page.locator('[data-wi-back="true"]').click()
  await page.locator('[data-stage-tab="bots"]').click()
  await page.locator('.bot-grid').waitFor()

  // 6) Privacy mode hides Context Lens cards & cues immediately
  await page.getByRole('button', { name: '隐私' }).click()
  await page.locator('.privacy-shield').waitFor()
  assert.equal(await page.locator('[data-context-lens="active"]').count(), 0)
  assert.equal(await page.locator('[data-lens-cue="true"]').count(), 0)
  await page.getByRole('button', { name: '隐私' }).click()
  await page.locator('[data-context-lens="active"]').waitFor()

  // 7) Pause (`暂停随动`), Permission Guidance dismiss, and Resume (`恢复随动`)
  await page.locator('[data-lens-pause="true"]').click()
  await page.getByRole('heading', { name: 'Mac · 值守' }).waitFor()
  assert.equal(await page.evaluate(() => localStorage.getItem('deck:lens-paused')), 'true')
  deck.snapshot.contextLens = { ...sampleLensChrome, active: false, matches: [], permissionMissing: true }
  web.broadcast()
  await page.locator('[data-lens-permission-hint="true"]').waitFor()
  await page.locator('[data-lens-perm-dismiss="true"]').click()
  await page.locator('[data-lens-permission-hint="true"]').waitFor({ state: 'detached' })

  deck.snapshot.contextLens = sampleLensChrome
  web.broadcast()
  await page.locator('[data-lens-resume="true"]').click()
  await page.locator('[data-context-lens="active"]').waitFor()

  // 8) Zero overflow on 1280×800, 1143×686, 1000×600 with Context Lens active
  for (const [w, h] of [[1280, 800], [1143, 686], [1000, 600]] as const) {
    await page.setViewportSize({ width: w, height: h })
    const lensViewportCheck = await page.evaluate(() => {
      const html = document.documentElement
      const deckEl = document.querySelector('.deck')!
      const scrollEl = document.querySelector('.inspector-scroll')!
      return {
        doc: [html.scrollWidth, html.scrollHeight],
        deck: [deckEl.scrollWidth, deckEl.scrollHeight],
        inspHOverflow: scrollEl.scrollWidth > scrollEl.clientWidth + 1
      }
    })
    assert.deepEqual(lensViewportCheck.doc, [w, h], `${w}x${h} context lens doc overflow`)
    assert.deepEqual(lensViewportCheck.deck, [w, h], `${w}x${h} context lens deck overflow`)
    assert.equal(lensViewportCheck.inspHOverflow, false, `${w}x${h} context lens horizontal overflow`)
  }

  // Clean up Context Lens before existing compact viewport regression
  deck.snapshot.contextLens = emptyContextLensSnapshot()
  web.broadcast()
  await page.getByRole('heading', { name: 'Mac · 值守' }).waitFor()
  await page.setViewportSize({ width: 1536, height: 1024 })

  // Compact landscape verification for iPlay 40 (1143×686 @ 280dpi & 1000×600 @ 320dpi)
  const verifyCompactViewport = async (width: number, height: number) => {
    await page.setViewportSize({ width, height })
    // 1) Standby (0 pending items) + 3×2 Bot wall + topbar alignment + Mac · 值守
    await page.locator('.kpi-needs').click()
    await page.getByRole('heading', { name: 'Mac · 值守' }).waitFor()
    const standbyCheck = await page.evaluate(({ w, h }) => {
      const html = document.documentElement
      const deckEl = document.querySelector('.deck')!
      const rect = (sel: string) => document.querySelector(sel)!.getBoundingClientRect()
      const rad = (sel: string) => parseFloat(getComputedStyle(document.querySelector(sel)!).borderTopLeftRadius)
      const tiles = [...document.querySelectorAll('.bot-tile')]
      const brand = rect('.identity')
      const speed = rect('.speed-capsule')
      const kpi = rect('.kpi-capsule')
      const quota = rect('.quota-mini')
      const micBtn = rect('.mic-capsule')
      const util = rect('.util-segment')
      const clock = rect('.clock')
      const inspector = rect('.inspector')
      const autoBar = rect('.auto-bar')
      const standalone = rect('.standalone-btn')
      const pager = rect('.wall-pager')
      const scrollEl = document.querySelector('.inspector-scroll')!
      const tileClipped = tiles.some(t => {
        const tr = t.getBoundingClientRect()
        return [...t.children].some(c => {
          const cr = c.getBoundingClientRect()
          return cr.top < tr.top - 1 || cr.bottom > tr.bottom + 1 || cr.left < tr.left - 1 || cr.right > tr.right + 1
        })
      })
      const maxTileBottom = Math.max(...tiles.map(t => t.getBoundingClientRect().bottom))
      return {
        doc: [html.scrollWidth, html.scrollHeight],
        deck: [deckEl.scrollWidth, deckEl.scrollHeight],
        tilesCount: tiles.length,
        tileOverflow: tileClipped,
        tilesAboveAuto: maxTileBottom <= autoBar.top + 1,
        autoInside: autoBar.bottom <= h + 1,
        topSingleRow: Math.abs(speed.top - kpi.top) <= 1 && Math.abs(kpi.top - quota.top) <= 1 && Math.abs(kpi.top - micBtn.top) <= 1 && Math.abs(kpi.top - util.top) <= 1 && Math.abs(kpi.top - clock.top) <= 1,
        speedClear: speed.left >= brand.right + 4 && speed.right <= kpi.left - 4,
        micClear: micBtn.left >= quota.right + 4 && micBtn.right <= util.left - 4,
        topHeights: [Math.round(speed.height), Math.round(kpi.height), Math.round(quota.height), Math.round(micBtn.height), Math.round(util.height)],
        topRadii: [rad('.speed-capsule'), rad('.kpi-capsule'), rad('.quota-mini'), rad('.mic-capsule'), rad('.util-segment')],
        wallHeights: [Math.round(standalone.height), Math.round(pager.height)],
        wallRadii: [rad('.standalone-btn'), rad('.wall-pager')],
        rightAlign: Math.abs(clock.right - inspector.right) <= 1 && Math.abs(quota.left - inspector.left) <= 1,
        inspectorHOverflow: scrollEl.scrollWidth > scrollEl.clientWidth + 1,
        footVisible: getComputedStyle(document.querySelector('.tile-foot > small')!).display !== 'none',
        avatarWidth: Math.round(document.querySelector('.bot-tile .bot-avatar')!.getBoundingClientRect().width),
        tileNameSize: parseFloat(getComputedStyle(document.querySelector('.tile-name')!).fontSize)
      }
    }, { w: width, h: height })
    assert.deepEqual(standbyCheck.doc, [width, height], `${width}x${height} standby doc overflow`)
    assert.deepEqual(standbyCheck.deck, [width, height], `${width}x${height} standby deck overflow`)
    assert.equal(standbyCheck.tilesCount, 6)
    assert.equal(standbyCheck.tileOverflow, false, `${width}x${height} standby tile clip`)
    assert.equal(standbyCheck.tilesAboveAuto, true)
    assert.equal(standbyCheck.autoInside, true)
    assert.equal(standbyCheck.topSingleRow, true)
    assert.equal(standbyCheck.speedClear, true, `${width}x${height} speed capsule overlap`)
    assert.equal(standbyCheck.micClear, true, `${width}x${height} mic capsule overlap`)
    assert.equal(new Set(standbyCheck.topHeights).size, 1)
    assert.equal(new Set(standbyCheck.topRadii).size, 1)
    assert.equal(new Set(standbyCheck.wallHeights).size, 1)
    assert.equal(new Set(standbyCheck.wallRadii).size, 1)
    assert.equal(standbyCheck.rightAlign, true)
    assert.equal(standbyCheck.inspectorHOverflow, false)
    assert.equal(standbyCheck.footVisible, true)
    assert(standbyCheck.avatarWidth >= 42 && standbyCheck.avatarWidth <= 48)
    assert(standbyCheck.tileNameSize >= 16 && standbyCheck.tileNameSize <= 18)

    // 2) Telemetry & Quota detail views have zero horizontal overflow
    assert.equal(await page.locator('.speed-capsule .speed-val').textContent(), '225')
    await page.locator('.speed-capsule').click()
    await page.getByRole('heading', { name: '全军团算力遥测' }).waitFor()
    const telHOverflow = await page.evaluate(() => {
      const s = document.querySelector('.inspector-scroll')!
      return s.scrollWidth > s.clientWidth + 1
    })
    assert.equal(telHOverflow, false, `${width}x${height} telemetry horizontal overflow`)

    await page.locator('.quota-mini').click()
    await page.getByRole('heading', { name: '模型通道剩余额度' }).waitFor()
    const quotaHOverflow = await page.evaluate(() => {
      const s = document.querySelector('.inspector-scroll')!
      return s.scrollWidth > s.clientWidth + 1
    })
    assert.equal(quotaHOverflow, false)

    // 3) Bot session list view has zero horizontal overflow
    await card(active.name).click()
    await page.locator('.session-row').first().waitFor()
    const sessionHOverflow = await page.evaluate(() => {
      const s = document.querySelector('.inspector-scroll')!
      return s.scrollWidth > s.clientWidth + 1
    })
    assert.equal(sessionHOverflow, false)

    // 4) Expanded 2-item Needs Banner + Pending Decision sticky action bar reachable & zero tile clipping
    web.heartbeat()
    deck.snapshot.items = [
      listed,
      { ...listed, uid: 'compact-2', number: 1702, title: '紧凑屏待拍板双卡验证事项' }
    ]
    web.broadcast()
    await page.locator('.needs-tile').first().waitFor()
    await advance(320)
    await page.locator('.needs-tile').first().click()
    await page.locator('.inspector-sticky .primary.amber').waitFor()
    const needsCheck = await page.evaluate(({ w, h }) => {
      const html = document.documentElement
      const deckEl = document.querySelector('.deck')!
      const sticky = document.querySelector('.inspector-sticky .primary.amber')!.getBoundingClientRect()
      const inspector = document.querySelector('.inspector')!.getBoundingClientRect()
      const scrollEl = document.querySelector('.inspector-scroll')!
      const autoBar = document.querySelector('.auto-bar')!.getBoundingClientRect()
      const tiles = [...document.querySelectorAll('.bot-tile')]
      const tileOverflow = tiles.some(t => {
        const tr = t.getBoundingClientRect()
        return [...t.children].some(c => {
          const cr = c.getBoundingClientRect()
          return cr.top < tr.top - 1 || cr.bottom > tr.bottom + 1 || cr.left < tr.left - 1 || cr.right > tr.right + 1
        })
      })
      const maxTileBottom = Math.max(...tiles.map(t => t.getBoundingClientRect().bottom))
      return {
        doc: [html.scrollWidth, html.scrollHeight],
        deck: [deckEl.scrollWidth, deckEl.scrollHeight],
        stickyReachable: sticky.height >= 40 && sticky.bottom <= inspector.bottom + 1 && sticky.bottom <= h + 1,
        inspectorHOverflow: scrollEl.scrollWidth > scrollEl.clientWidth + 1,
        tileOverflow,
        tilesAboveAuto: maxTileBottom <= autoBar.top + 1,
        autoInside: autoBar.bottom <= h + 1
      }
    }, { w: width, h: height })
    assert.deepEqual(needsCheck.doc, [width, height], `${width}x${height} needs doc overflow`)
    assert.deepEqual(needsCheck.deck, [width, height], `${width}x${height} needs deck overflow`)
    assert.equal(needsCheck.stickyReachable, true, `${width}x${height} sticky button clipped`)
    assert.equal(needsCheck.inspectorHOverflow, false)
    assert.equal(needsCheck.tileOverflow, false, `${width}x${height} needs tile clip`)
    assert.equal(needsCheck.tilesAboveAuto, true)
    assert.equal(needsCheck.autoInside, true)

    deck.snapshot.items = []
    web.broadcast()
    await page.locator('.needs-panel').waitFor({ state: 'detached' })
    await advance(320)

    // 5) Work Items (Level 1 Overview, Level 2 List & Independent Briefing) zero overflow on compact viewport
    await page.locator('[data-stage-tab="items"]').click()
    await page.locator('[data-work-view="overview"]').waitFor()
    const wiCompactL1 = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.wi-status-card')]
      return {
        doc: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
        cardsBad: cards.filter(card => {
          const cardRect = card.getBoundingClientRect()
          const countRow = card.querySelector('.wi-sc-count-row')!
          const count = card.querySelector('.wi-sc-count')!
          const unit = card.querySelector('.wi-sc-unit')!
          const countRect = count.getBoundingClientRect()
          const unitRect = unit.getBoundingClientRect()
          const rowContentCenter = (countRect.left + unitRect.right) / 2
          const cardCenter = (cardRect.left + cardRect.right) / 2
          const wrapped = unitRect.top > countRect.bottom - 2 || unitRect.right > cardRect.right + 1 || countRect.left < cardRect.left - 1
          return (
            card.scrollWidth > card.clientWidth + 1 ||
            card.scrollHeight > card.clientHeight + 1 ||
            getComputedStyle(countRow).justifyContent !== 'center' ||
            Math.abs(rowContentCenter - cardCenter) > 1.5 ||
            wrapped
          )
        }).map(c => c.getAttribute('data-status-card'))
      }
    })
    assert.deepEqual(wiCompactL1.doc, [width, height], `${width}x${height} work items L1 overflow`)
    assert.deepEqual(wiCompactL1.cardsBad, [], `${width}x${height} work items L1 card layout/wrap issue`)
    await page.locator('[data-enter-all-open="true"]').click()
    await page.locator('[data-work-view="list"]').waitFor()
    assert.equal(await page.locator('[data-work-filter-toggle="true"]').count(), 0, `${width}x${height} must not show mobile filter toggle`)
    assert.equal(await page.locator('[data-work-filters-drawer="true"]').count(), 0, `${width}x${height} must not use mobile filter drawer`)
    assert(await page.locator('.wi-tag-rail').evaluate(el => el.getBoundingClientRect().height > 30), `${width}x${height} filter rail must stay expanded`)
    const wiCompactL2 = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight])
    assert.deepEqual(wiCompactL2, [width, height], `${width}x${height} work items L2 overflow`)
    await page.locator('[data-briefing-btn="true"]').click()
    await page.locator('[data-work-view="briefing"]').waitFor()
    const wiCompactBrief = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight])
    assert.deepEqual(wiCompactBrief, [width, height], `${width}x${height} work items briefing overflow`)
    await page.locator('[data-briefing-close="true"]').click()
    await page.locator('[data-wi-back="true"]').click()

    // 6) Signals view with long-text samples zero overflow on compact viewport
    await page.locator('[data-stage-tab="signals"]').click()
    await page.locator('[data-signals-view="grid"]').waitFor()
    const sigCompact = await page.evaluate(() => {
      const html = document.documentElement
      const deckEl = document.querySelector('.deck')!
      const cardsOverflow = [...document.querySelectorAll('.signal-card')].some(c => c.scrollWidth > c.clientWidth + 1)
      return {
        doc: [html.scrollWidth, html.scrollHeight],
        deck: [deckEl.scrollWidth, deckEl.scrollHeight],
        cardsOverflow
      }
    })
    assert.deepEqual(sigCompact.doc, [width, height], `${width}x${height} signals doc overflow`)
    assert.deepEqual(sigCompact.deck, [width, height], `${width}x${height} signals deck overflow`)
    assert.equal(sigCompact.cardsOverflow, false, `${width}x${height} signals card horizontal overflow`)
    await page.locator('[data-stage-tab="bots"]').click()
    await page.locator('.bot-grid').waitFor()
    assert.equal(await page.locator('.bot-grid').getAttribute('data-cols'), '3', `${width}x${height} bots must remain 3 columns`)
    assert.equal(await page.locator('.bot-grid').getAttribute('data-stacked'), 'false', `${width}x${height} bots must remain paged`)
  }
  await verifyCompactViewport(1143, 686)
  await verifyCompactViewport(1000, 600)

  // Mobile portrait verification across 360×800, 390×844, 430×932 and 320×844 (single-column full vertical Bot feed + default-folded Items filter drawer)
  const savedBots = deck.snapshot.bots
  const mobileNow = await page.evaluate(() => Date.now())
  const makeSession = (key: string, light: 'idle' | 'unread' | 'running' | 'waiting', unreadFlag = false, extra: Record<string, unknown> = {}) => ({
    key,
    title: key,
    light,
    unread: unreadFlag,
    revision: `rev_${key}`,
    updatedAt: mobileNow - 60_000,
    ...(light === 'running' ? { startedAt: mobileNow - 3 * 60_000, activityAt: mobileNow - 15_000 } : {}),
    ...extra
  })
  deck.snapshot.bots = [
    { id: 'mb-1', name: '产研 Controller', slot: 0, avatar: { kind: 'fallback', fallback: '产' }, sessions: [makeSession('s1', 'unread', true)] },
    { id: 'mb-2', name: '数据查询与分析', slot: 1, avatar: { kind: 'fallback', fallback: '数' }, sessions: [makeSession('s2', 'idle', false), makeSession('s2b', 'idle', false)] },
    { id: 'mb-3', name: '架构设计', slot: 2, avatar: { kind: 'fallback', fallback: '架' }, sessions: [makeSession('s3', 'idle', false)] },
    { id: 'mb-4', name: 'PR评审', slot: 3, avatar: { kind: 'fallback', fallback: '评' }, sessions: [makeSession('s4', 'unread', true), makeSession('s4b', 'unread', true)] },
    {
      id: 'mb-5',
      name: '发布 Bot',
      slot: 4,
      avatar: { kind: 'fallback', fallback: '发' },
      sessions: [
        makeSession('s5a', 'running', true, { toolName: 'execute' }),
        makeSession('s5b', 'running', false, { toolName: 'search' }),
        makeSession('s5c', 'idle', true)
      ]
    },
    { id: 'mb-6', name: '质量巡检助手', slot: 5, avatar: { kind: 'fallback', fallback: '质' }, sessions: [makeSession('s6', 'waiting', false)] },
    { id: 'mb-7', name: '基础设施运维', slot: 6, avatar: { kind: 'fallback', fallback: '基' }, sessions: [makeSession('s7', 'idle', false)] },
    { id: 'mb-8', name: '需求洞察分析', slot: 7, avatar: { kind: 'fallback', fallback: '需' }, sessions: [makeSession('s8', 'unread', true)] },
    { id: 'mb-9', name: '安全合规审计', slot: 8, avatar: { kind: 'fallback', fallback: '安' }, sessions: [makeSession('s9', 'idle', false)] },
    { id: 'mb-10', name: '性能基准巡检', slot: 9, avatar: { kind: 'fallback', fallback: '性' }, sessions: [makeSession('s10', 'waiting', false)] }
  ]
  const expectedMobileBotCount = deck.snapshot.bots.length
  deck.snapshot.items = []
  web.broadcast()

  const verifyMobilePortrait = async (width: number, height: number) => {
    await page.setViewportSize({ width, height })
    const closeDetail = page.getByLabel('关闭详情')
    if (await closeDetail.isVisible()) await closeDetail.click()
    await page.locator('[data-stage-tab="bots"]').click()
    await page.waitForFunction((total) => {
      const grid = document.querySelector('.bot-grid')
      return grid?.getAttribute('data-cols') === '1'
        && grid?.getAttribute('data-stacked') === 'true'
        && grid.querySelectorAll('.bot-tile').length === total
    }, expectedMobileBotCount)
    const botCheck = await page.evaluate(({ w }) => {
      const html = document.documentElement
      const deckEl = document.querySelector('.deck')!
      const stage = document.querySelector<HTMLElement>('.bot-stage')!
      const grid = document.querySelector<HTMLElement>('.bot-grid')!
      const gridRect = grid.getBoundingClientRect()
      const tiles = [...grid.querySelectorAll<HTMLElement>('.bot-tile')]
      const rects = tiles.map(t => ({
        name: t.querySelector('.tile-name')?.textContent?.trim() ?? '',
        rect: t.getBoundingClientRect(),
        el: t
      }))
      const uniqueXs = [...new Set(rects.map(r => Math.round(r.rect.left)))]
      const overlaps: string[] = []
      const clippedCards: string[] = []
      const narrowCards: string[] = []
      const nonMonotonic: string[] = []
      const badTitles: string[] = []
      const badBadges: string[] = []
      for (let i = 0; i < rects.length; i++) {
        const a = rects[i]
        if (a.rect.left < gridRect.left - 0.5 || a.rect.right > gridRect.right + 0.5 || a.rect.left < -0.5 || a.rect.right > w + 0.5) {
          clippedCards.push(`${a.name}(${a.rect.left.toFixed(1)}..${a.rect.right.toFixed(1)} vs ${gridRect.left.toFixed(1)}..${gridRect.right.toFixed(1)})`)
        }
        if (a.rect.width < gridRect.width * 0.95) {
          narrowCards.push(`${a.name}(${a.rect.width.toFixed(1)} vs ${gridRect.width.toFixed(1)})`)
        }
        if (i > 0) {
          const prev = rects[i - 1]
          if (a.rect.top <= prev.rect.top + 0.5) {
            nonMonotonic.push(`${prev.name}(${prev.rect.top.toFixed(1)}) -> ${a.name}(${a.rect.top.toFixed(1)})`)
          }
          if (prev.rect.bottom > a.rect.top + 0.5) {
            overlaps.push(`${prev.name}(bottom=${prev.rect.bottom.toFixed(1)}) overlaps ${a.name}(top=${a.rect.top.toFixed(1)})`)
          }
        }
        const nameEl = a.el.querySelector<HTMLElement>('.tile-name')!
        const nameRect = nameEl.getBoundingClientRect()
        if (
          nameRect.width < 80 ||
          nameRect.left < a.rect.left - 0.5 ||
          nameRect.right > a.rect.right + 0.5 ||
          nameEl.scrollWidth > nameEl.clientWidth + 1 ||
          nameEl.scrollHeight > nameEl.clientHeight + 1
        ) {
          badTitles.push(`${a.name}(w=${nameRect.width.toFixed(1)}, sw=${nameEl.scrollWidth}/${nameEl.clientWidth}, sh=${nameEl.scrollHeight}/${nameEl.clientHeight})`)
        }
        const stateEl = a.el.querySelector<HTMLElement>('.tile-state')!
        const stateRect = stateEl.getBoundingClientRect()
        if (stateRect.left < a.rect.left - 0.5 || stateRect.right > a.rect.right + 0.5) {
          badBadges.push(`${a.name}:state`)
        }
        const pipEl = a.el.querySelector<HTMLElement>('.pip, .stall-pip')
        if (pipEl) {
          const pipRect = pipEl.getBoundingClientRect()
          if (
            pipRect.right > a.rect.right + 0.5 ||
            stateRect.right > pipRect.left + 0.5 ||
            pipEl.scrollWidth > pipEl.clientWidth + 1
          ) {
            badBadges.push(`${a.name}:pip(${pipEl.textContent?.trim()}, pr=${pipRect.right.toFixed(1)} vs cr=${a.rect.right.toFixed(1)}, sr=${stateRect.right.toFixed(1)} vs pl=${pipRect.left.toFixed(1)})`)
          }
        }
      }
      const runningCard = rects.find(r => r.name === '发布 Bot')
      const runningStateText = runningCard?.el.querySelector('.tile-state')?.textContent?.trim() ?? ''
      const runningPipText = runningCard?.el.querySelector('.pip')?.textContent?.trim() ?? ''
      return {
        docOverflowX: html.scrollWidth > w,
        deckOverflowX: deckEl.scrollWidth > w,
        gridOverflowX: grid.scrollWidth > grid.clientWidth + 1,
        colsAttr: grid.getAttribute('data-cols'),
        stackedAttr: grid.getAttribute('data-stacked'),
        uniqueColCount: uniqueXs.length,
        tileCount: tiles.length,
        pagerCount: document.querySelectorAll('.wall-pager').length,
        stageScrollableY: stage.scrollHeight > stage.clientHeight,
        overlaps,
        clippedCards,
        narrowCards,
        nonMonotonic,
        badTitles,
        badBadges,
        runningStateText,
        runningPipText
      }
    }, { w: width })
    assert.equal(botCheck.docOverflowX, false, `${width}x${height} mobile doc horizontal overflow`)
    assert.equal(botCheck.deckOverflowX, false, `${width}x${height} mobile deck horizontal overflow`)
    assert.equal(botCheck.gridOverflowX, false, `${width}x${height} mobile bot-grid horizontal overflow`)
    assert.equal(botCheck.colsAttr, '1')
    assert.equal(botCheck.stackedAttr, 'true')
    assert.equal(botCheck.uniqueColCount, 1, `${width}x${height} expected single-column vertical feed`)
    assert.equal(botCheck.tileCount, expectedMobileBotCount, `${width}x${height} expected all ${expectedMobileBotCount} bots rendered without paging`)
    assert.equal(botCheck.pagerCount, 0, `${width}x${height} pager must be hidden in mobile vertical feed`)
    assert.equal(botCheck.stageScrollableY, true, `${width}x${height} mobile bot feed must scroll vertically`)
    assert.deepEqual(botCheck.overlaps, [], `${width}x${height} bot card overlap`)
    assert.deepEqual(botCheck.clippedCards, [], `${width}x${height} bot card clipped`)
    assert.deepEqual(botCheck.narrowCards, [], `${width}x${height} bot card should fill container width`)
    assert.deepEqual(botCheck.nonMonotonic, [], `${width}x${height} bot cards should increment vertically`)
    assert.deepEqual(botCheck.badTitles, [], `${width}x${height} bot title truncated/clipped`)
    assert.deepEqual(botCheck.badBadges, [], `${width}x${height} bot badge clipped`)
    assert.equal(botCheck.runningStateText, '运行中 · 2')
    assert.equal(botCheck.runningPipText, '有更新')

    // Capture 390×844 acceptance screenshot of mobile single-column Bot vertical feed when requested
    if (width === 390 && process.env.DECK_MOBILE_BOT_FEED_SHOT) {
      mkdirSync(dirname(process.env.DECK_MOBILE_BOT_FEED_SHOT), { recursive: true })
      await page.screenshot({ path: process.env.DECK_MOBILE_BOT_FEED_SHOT, animations: 'disabled' })
    }

    // Horizontal swipe on mobile single-column feed must be disabled (no drag transform / no paging)
    const dragTileBox = (await page.locator('.bot-tile', { hasText: '数据查询与分析' }).boundingBox())!
    await page.mouse.move(dragTileBox.x + dragTileBox.width * 0.75, dragTileBox.y + dragTileBox.height * 0.5)
    await page.mouse.down()
    await page.mouse.move(dragTileBox.x + dragTileBox.width * 0.2, dragTileBox.y + dragTileBox.height * 0.5, { steps: 6 })
    const dragTransform = await page.locator('.bot-grid').evaluate(el => (el as HTMLElement).style.transform)
    assert.equal(dragTransform, '', `${width}x${height} horizontal swipe should be disabled in stacked mode`)
    await page.mouse.up()
    if (await closeDetail.isVisible()) await closeDetail.click()

    // Clicking a Bot card opens detail drawer; closing returns to feed
    await page.locator('.bot-tile', { hasText: '数据查询与分析' }).click()
    await page.locator('.deck-body[data-detail="true"]').waitFor()
    assert.equal((await page.locator('.inspector h1').textContent())?.trim(), '数据查询与分析')
    await page.getByLabel('关闭详情').click()
    await page.locator('.deck-body[data-detail="false"]').waitFor()

    // Verify Items Tab (Level 1 + Level 2 default-folded filters + Briefing) on mobile portrait
    await page.locator('[data-stage-tab="items"]').click()
    await page.locator('[data-work-view="overview"]').waitFor()
    const itemsL1 = await page.evaluate(w => ({
      docOverflowX: document.documentElement.scrollWidth > w,
      deckOverflowX: document.querySelector('.deck')!.scrollWidth > w,
      badCards: [...document.querySelectorAll('.wi-status-card')].filter(c => {
        const r = c.getBoundingClientRect()
        return c.scrollWidth > c.clientWidth + 1 || r.left < -0.5 || r.right > w + 0.5
      }).length
    }), width)
    assert.equal(itemsL1.docOverflowX, false, `${width}x${height} mobile items L1 doc overflow`)
    assert.equal(itemsL1.deckOverflowX, false, `${width}x${height} mobile items L1 deck overflow`)
    assert.equal(itemsL1.badCards, 0, `${width}x${height} mobile items L1 card overflow`)

    await page.locator('[data-enter-all-open="true"]').click()
    await page.locator('[data-work-view="list"]').waitFor()
    const itemsL2Folded = await page.evaluate(w => {
      const nav = document.querySelector<HTMLElement>('.wall-nav[data-nav-mode="items-list"]')!
      const drawer = document.querySelector<HTMLElement>('[data-work-filters-drawer="true"]')!
      const toggle = document.querySelector<HTMLElement>('[data-work-filter-toggle="true"]')!
      const cards = [...document.querySelectorAll<HTMLElement>('.wi-item-card')]
      const uniqueXs = new Set(cards.map(c => Math.round(c.getBoundingClientRect().left)))
      const firstCardTop = cards[0]?.getBoundingClientRect().top ?? 9999
      return {
        docOverflowX: document.documentElement.scrollWidth > w,
        deckOverflowX: document.querySelector('.deck')!.scrollWidth > w,
        navHeight: nav.getBoundingClientRect().height,
        navOverflowX: nav.scrollWidth > nav.clientWidth + 1,
        drawerHidden: drawer.hidden,
        drawerOpen: drawer.getAttribute('data-open'),
        drawerHeight: drawer.getBoundingClientRect().height,
        toggleExpanded: toggle.getAttribute('aria-expanded'),
        hasActiveDot: Boolean(toggle.querySelector('[data-filter-active-dot="true"]')),
        firstCardTop,
        cardCount: cards.length,
        uniqueColCount: uniqueXs.size,
        badCards: cards.filter(c => c.scrollWidth > c.clientWidth + 1 || c.getBoundingClientRect().right > w + 0.5).length
      }
    }, width)
    assert.equal(itemsL2Folded.docOverflowX, false, `${width}x${height} mobile items L2 doc overflow`)
    assert.equal(itemsL2Folded.deckOverflowX, false, `${width}x${height} mobile items L2 deck overflow`)
    assert.equal(itemsL2Folded.navOverflowX, false, `${width}x${height} mobile items L2 nav overflow`)
    assert(itemsL2Folded.navHeight <= 56, `${width}x${height} mobile items L2 nav should be compact single row, got ${itemsL2Folded.navHeight}`)
    assert.equal(itemsL2Folded.drawerHidden, true, `${width}x${height} mobile items filter drawer must be hidden by default`)
    assert.equal(itemsL2Folded.drawerOpen, 'false')
    assert.equal(itemsL2Folded.drawerHeight, 0, `${width}x${height} mobile items filter drawer must take 0 height when folded`)
    assert.equal(itemsL2Folded.toggleExpanded, 'false')
    assert.equal(itemsL2Folded.hasActiveDot, false)
    assert(itemsL2Folded.firstCardTop < 200, `${width}x${height} first work item card should appear high on first screen, got top=${itemsL2Folded.firstCardTop}`)
    assert(itemsL2Folded.uniqueColCount <= 1, `${width}x${height} mobile items L2 should be single column`)
    assert.equal(itemsL2Folded.badCards, 0, `${width}x${height} mobile items L2 card overflow`)

    // Capture 390×844 acceptance screenshot of mobile Items Level 2 with filter drawer default-folded
    if (width === 390 && process.env.DECK_MOBILE_ITEMS_FOLDED_SHOT) {
      mkdirSync(dirname(process.env.DECK_MOBILE_ITEMS_FOLDED_SHOT), { recursive: true })
      await page.screenshot({ path: process.env.DECK_MOBILE_ITEMS_FOLDED_SHOT, animations: 'disabled' })
    }

    // Expand filter drawer -> search lights dot -> pick status pill auto-folds & filters
    await page.locator('[data-work-filter-toggle="true"]').click()
    await page.waitForFunction(() => {
      const d = document.querySelector<HTMLElement>('[data-work-filters-drawer="true"]')
      return Boolean(d && !d.hidden && d.getAttribute('data-open') === 'true' && d.getBoundingClientRect().height > 100)
    })
    assert.equal(await page.locator('[data-work-filter-toggle="true"]').getAttribute('aria-expanded'), 'true')
    assert.equal(await page.evaluate(w => document.documentElement.scrollWidth > w, width), false, `${width}x${height} mobile expanded drawer overflow`)

    await page.locator('[data-work-filters-drawer="true"] [data-work-search="true"]').fill('超时未更新')
    assert.equal(await page.locator('[data-filter-active-dot="true"]').count(), 1, `${width}x${height} search query should light filter active dot`)
    assert.equal(await page.locator('[data-wi-scope-count]').textContent(), '1')
    await page.locator('[data-work-filters-drawer="true"] [aria-label="清除搜索"]').click()
    assert.equal(await page.locator('[data-filter-active-dot="true"]').count(), 0)

    await page.locator('[data-work-filters-drawer="true"] [data-rail-tag="in_progress"]').click()
    await page.waitForFunction(() => {
      const d = document.querySelector<HTMLElement>('[data-work-filters-drawer="true"]')
      return Boolean(d && d.hidden && d.getAttribute('data-open') === 'false')
    })
    assert.equal(await page.locator('[data-work-filter-toggle="true"]').getAttribute('aria-expanded'), 'false')
    assert.equal(await page.locator('[data-wi-scope-label="true"]').textContent(), '处理中')

    await page.locator('[data-briefing-btn="true"]').click()
    await page.locator('[data-work-view="briefing"]').waitFor()
    assert.equal(await page.evaluate(w => document.documentElement.scrollWidth > w, width), false, `${width}x${height} mobile briefing overflow`)
    await page.locator('[data-briefing-close="true"]').click()
    await page.locator('[data-wi-back="true"]').click()

    // Verify Signals Tab zero horizontal overflow & single column on mobile portrait
    await page.locator('[data-stage-tab="signals"]').click()
    await page.locator('[data-signals-view="grid"]').waitFor()
    const sigMobile = await page.evaluate(w => {
      const cards = [...document.querySelectorAll('.signal-card')]
      const uniqueXs = new Set(cards.map(c => Math.round(c.getBoundingClientRect().left)))
      return {
        docOverflowX: document.documentElement.scrollWidth > w,
        deckOverflowX: document.querySelector('.deck')!.scrollWidth > w,
        uniqueColCount: uniqueXs.size,
        badCards: cards.filter(c => c.scrollWidth > c.clientWidth + 1 || c.getBoundingClientRect().right > w + 0.5).length
      }
    }, width)
    assert.equal(sigMobile.docOverflowX, false, `${width}x${height} mobile signals doc overflow`)
    assert.equal(sigMobile.deckOverflowX, false, `${width}x${height} mobile signals deck overflow`)
    assert(sigMobile.uniqueColCount <= 1, `${width}x${height} mobile signals should be single column`)
    assert.equal(sigMobile.badCards, 0, `${width}x${height} mobile signals card overflow`)
    await page.locator('[data-stage-tab="bots"]').click()
    await page.locator('.bot-grid').waitFor()
  }

  await verifyMobilePortrait(360, 800)
  await verifyMobilePortrait(390, 844)
  await verifyMobilePortrait(430, 932)
  await verifyMobilePortrait(320, 844)
  deck.snapshot.bots = savedBots
  deck.snapshot.signals = emptySignalsSnapshot()
  web.broadcast()
  await page.setViewportSize({ width: 1280, height: 800 })

  // Verify browser mode pairing copy, one-time direct-open 302 redirect (clean URL) & single-use replay rejection
  const browserAccess = new Access(directory)
  const browserWeb = new Web(deck, browserAccess, join(process.cwd(), 'dist'), undefined, 'browser')
  let browserOrigin = ''
  const browserServer = createServer((req, res) => void browserWeb.handle({ channel: 'usb', origin: browserOrigin }, req, res))
  await new Promise<void>(resolve => browserServer.listen(0, '127.0.0.1', resolve))
  browserOrigin = 'http://localhost:' + (browserServer.address() as { port: number }).port
  const browserCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const browserPage = await browserCtx.newPage()
  browserPage.on('pageerror', error => errors.push(error.message))
  try {
    await browserPage.goto(browserOrigin)
    await browserPage.getByRole('heading', { name: '配对本机浏览器' }).waitFor()
    const pairCopy = await browserPage.locator('main.pair').innerText()
    assert.match(pairCopy, /npm run open/)
    assert.match(pairCopy, /本机浏览器模式说明/)
    assert.doesNotMatch(pairCopy, /Y900|adb reverse/)
    assert.equal(await browserPage.locator('main.pair').getAttribute('data-mode'), 'browser')

    const launch = browserAccess.launchToken('E2E Browser')
    const directUrl = `${browserOrigin}/?pair=${launch.token}`
    await browserPage.goto(directUrl)
    await browserPage.locator('main.deck[data-mode="browser"]').waitFor()
    assert.equal(browserPage.url(), `${browserOrigin}/`)
    assert.equal(await browserPage.locator('.mic-capsule').count(), 0)
    await browserPage.goto(`${browserOrigin}/?mic=1`)
    await browserPage.locator('main.deck[data-mode="browser"]').waitFor()
    assert.equal(await browserPage.locator('.mic-capsule').count(), 1)
    const replayStatus = await browserPage.evaluate(async url => (await fetch(url, { redirect: 'manual' })).status, directUrl)
    assert.equal(replayStatus, 401)
  } finally {
    await browserCtx.close()
    browserServer.closeAllConnections()
    await new Promise<void>(resolve => browserServer.close(() => resolve()))
  }

  assert.equal(mocked.captured().calls, 0)
  assert.deepEqual(errors, [])
  console.log('Chrome 1280×800、Y900 1536×1024 与 iPlay 40 (1143×686 & 1000×600) 零溢出、Apple 同心圆角与对齐、48px 触区、顶栏 MIC 胶囊与 WS 音频流切换、全卡状态着色、右栏大字号、滑动翻页与防误触、主色 KPI、灯点与聚焦顺序、未读标记、Wake Lock focus、45s 回位、改字、IME、断线、本机浏览器模式直开与无真实发送通过')
} finally {
  await mic.stop()
  await browser.close()
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  rmSync(directory, { recursive: true })
}
