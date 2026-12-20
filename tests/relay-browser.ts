import assert from 'node:assert/strict'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { execFile, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { chromium, type Page } from 'playwright-core'
import { item } from './fixtures.ts'
import { fixture, until } from './relay-fixture.ts'

const output = process.env.DECK_RELAY_SCREENSHOTS
const views = [
  { name: '01-relay-y900', width: 1920, height: 1280, dpr: 2 },
  { name: '02-relay-y700', width: 1280, height: 800, dpr: 2 },
  { name: '04-relay-mobile', width: 390, height: 844, dpr: 1 }
]
async function shot(page: Page, name: string, dpr: number) {
  if (!output) return
  mkdirSync(output, { recursive: true })
  const png = await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' })
  assert.equal(png.readUInt32BE(16), page.viewportSize()!.width * dpr)
  assert.equal(png.readUInt32BE(20), page.viewportSize()!.height * dpr)
}
async function layout(page: Page, grid = false) {
  const result = await page.evaluate(grid => {
    const problems: string[] = []
    const root = document.documentElement
    for (const el of [root, ...document.querySelectorAll<HTMLElement>(
      '.deck, .top, .deck-body, .wall, .wall-nav, .wall-tabs, .bot-grid, .wi-status-grid, .inspector, .inspector-sticky, button')]) {
      if (!el.offsetWidth) continue
      const r = el.getBoundingClientRect()
      // Animated light layers extend beyond the clip by design. Measure their visible content directly.
      const clipped = el.matches('.speed-capsule, .kpi, .bot-tile')
      const overflow = clipped ? [...el.children].some(child => {
        const box = child.getBoundingClientRect()
        return !child.matches('.speed-aurora-b') && box.width && (box.left < r.left - 1 || box.right > r.right + 1)
      }) : el.scrollWidth > el.clientWidth + 1
      if (overflow || r.left < -1 || r.right > innerWidth + 1) problems.push(el.className + ' width ' + el.scrollWidth + '/' + el.clientWidth)
      if (el.matches('.wi-status-card, .sticky-main, .wall-tab, .mic-capsule, .needs-tile')) {
        if (r.height < 44 || r.top < 0 || r.bottom > innerHeight + 1 || el.scrollHeight > el.clientHeight + 1) problems.push(el.className + ' height')
      }
    }
    const botGrid = document.querySelector<HTMLElement>('.bot-grid')
    if (botGrid && botGrid.offsetWidth) {
      const gr = botGrid.getBoundingClientRect()
      const tiles = [...botGrid.querySelectorAll<HTMLElement>('.bot-tile')]
      const tileRects = tiles.map(t => ({ el: t, r: t.getBoundingClientRect() }))
      for (let i = 0; i < tileRects.length; i++) {
        const a = tileRects[i]
        if (a.r.left < gr.left - 0.5 || a.r.right > gr.right + 0.5) problems.push('bot-tile-clip')
        for (let j = i + 1; j < tileRects.length; j++) {
          const b = tileRects[j]
          if (Math.abs(a.r.top - b.r.top) < 8) {
            const [left, right] = a.r.left <= b.r.left ? [a, b] : [b, a]
            if (left.r.left + left.r.width > right.r.left + 0.5) problems.push('bot-tile-overlap')
          }
        }
        const badge = a.el.querySelector<HTMLElement>('.pip, .stall-pip')
        const stateEl = a.el.querySelector<HTMLElement>('.tile-state')
        if (badge && stateEl) {
          const br = badge.getBoundingClientRect()
          const sr = stateEl.getBoundingClientRect()
          if (br.right > a.r.right + 0.5 || sr.right > br.left + 0.5) problems.push('bot-badge-clip')
        }
      }
      const expectedCols = innerWidth > 920 ? 3 : innerWidth <= 760 ? 1 : 2
      const uniqueCols = new Set(tileRects.map(t => Math.round(t.r.left))).size
      if (tiles.length >= expectedCols && uniqueCols !== expectedCols) problems.push(`bot-cols-${uniqueCols}-vs-${expectedCols}`)
      if (innerWidth <= 760) {
        if (botGrid.getAttribute('data-stacked') !== 'true') problems.push('bot-not-stacked')
        if (document.querySelectorAll('.wall-pager').length > 0) problems.push('mobile-pager-visible')
        for (let i = 1; i < tileRects.length; i++) {
          if (tileRects[i].r.top < tileRects[i - 1].r.bottom - 0.5) problems.push('bot-tile-vertical-overlap')
        }
      }
    }
    const channelTag = document.querySelector<HTMLElement>('.channel-tag')
    if (channelTag && channelTag.offsetWidth) {
      const text = channelTag.textContent?.trim() ?? ''
      if (text.endsWith('·') || channelTag.getBoundingClientRect().height > 22) problems.push('channel-tag:' + text)
    }
    if (grid) {
      const cards = Array.from(document.querySelectorAll('.wi-status-card'))
      const rects = cards.map(card => card.getBoundingClientRect())
      if (cards.length !== 9 || new Set(rects.map(r => r.x)).size !== 3 || new Set(rects.map(r => r.y)).size !== 3) problems.push('grid')
      for (const card of cards) {
        const row = card.querySelector('.wi-sc-count-row')!
        if (getComputedStyle(row).justifyContent !== 'center') problems.push('count')
      }
    }
    return problems
  }, grid)
  assert.deepEqual(result, [])
  assert.doesNotMatch(await page.locator('body').innerText(), /第二大脑|切换 Mac|切到 Mac|PrivateWindowMarker/)
  assert.equal(await page.locator('.lens-slot, .lens-perm-banner, .lens-resume-bar, .mac-jump, .row-jump').count(), 0)
}

async function checkShell(page: Page) {
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated')
  const shell = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration('/')
    const names = await caches.keys()
    const requests = (await Promise.all(names.map(async name => (await caches.open(name)).keys()))).flat()
    return {
      active: registration?.active?.state === 'activated' && registration.active.scriptURL === location.origin + '/sw.js',
      names, installed: ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'].every(
        path => requests.some(r => r.url === location.origin + path)),
      staticOnly: requests.every(r => {
        const { pathname } = new URL(r.url)
        return r.method === 'GET' && r.url === location.origin + pathname &&
          /^\/(?:|index\.html|manifest\.webmanifest|icon-(192|512)\.png|assets\/[\w-]+\.(js|css))$/.test(pathname)
      })
    }
  })
  assert.deepEqual(shell, { active: true, names: ['orca-deck-shell-v9'], installed: true, staticOnly: true })
}

async function mobileFullscreen(page: Page) {
  const toggle = page.locator('.top-side .full-toggle')
  const state = async (active: boolean) => {
    await page.getByRole('button', { name: active ? '退出全屏' : '全屏', exact: true, pressed: active }).waitFor()
  }
  await state(false)
  for (const width of [320, 760, 390]) {
    await page.setViewportSize({ width, height: 844 })
    const fits = await page.locator('.top').evaluate(top => {
      const bar = top.getBoundingClientRect()
      const controls = ['.identity', '.kpi-needs', '.mic-capsule', '[aria-label="隐私"]', '.full-toggle']
        .map(selector => top.querySelector(selector)!.getBoundingClientRect())
      return controls.every((r, i) =>
        r.width >= 44 && (i === 0 || r.height >= 44) && r.left >= bar.left && r.right <= bar.right &&
        (!i || r.left >= controls[i - 1].right) && Math.abs(r.top + r.height / 2 - controls[0].top - controls[0].height / 2) < 1
      ) && top.scrollWidth <= top.clientWidth && document.documentElement.scrollWidth <= innerWidth &&
        top.querySelector('.identity')!.scrollWidth <= top.querySelector('.identity')!.clientWidth
    })
    assert(fits, 'Single-row mobile header with 44px controls at ' + width)
  }
  // Real Chromium APIs on a touch viewport.
  await toggle.tap()
  await state(true)
  assert(await page.evaluate(() => document.fullscreenElement === document.documentElement))
  await toggle.tap()
  await state(false)
  assert(await page.evaluate(() => document.fullscreenElement === null))

  // Simulated Safari prefix, including void returns and event-driven state.
  await page.evaluate(() => {
    const change = (element: Element | null) => {
      Reflect.set(document, 'webkitFullscreenElement', element)
      document.dispatchEvent(new Event('webkitfullscreenchange'))
    }
    Object.defineProperty(document, 'fullscreenEnabled', { value: false, configurable: true })
    Object.defineProperty(document.documentElement, 'requestFullscreen', { value: undefined, configurable: true })
    Object.defineProperty(document, 'exitFullscreen', { value: undefined, configurable: true })
    Object.defineProperty(document, 'webkitFullscreenElement', { value: null, writable: true, configurable: true })
    Object.defineProperty(document, 'webkitFullscreenEnabled', { value: true, configurable: true })
    Reflect.set(document.documentElement, 'webkitRequestFullscreen', () => change(document.documentElement))
    Reflect.set(document, 'webkitExitFullscreen', () => change(null))
  })
  await toggle.tap()
  await state(true)
  await toggle.tap()
  await state(false)

  const hint = page.locator('.toast[role="status"]').filter({ hasText: /分享菜单.*添加到主屏幕/ })
  await page.evaluate(() => {
    // Chromium also inherits prefixed methods. Shadow both APIs for the unsupported case.
    Reflect.set(document.documentElement, 'webkitRequestFullscreen', undefined)
    Reflect.set(document, 'webkitExitFullscreen', undefined)
    Object.defineProperty(document, 'webkitFullscreenEnabled', { value: false, configurable: true })
  })
  await toggle.tap()
  await hint.waitFor()
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'standalone', { value: true, configurable: true })
  })
  await toggle.tap()
  await page.getByText('当前已全屏', { exact: true }).waitFor()
  await page.evaluate(() => {
    Reflect.deleteProperty(navigator, 'standalone')
    Reflect.deleteProperty(document, 'fullscreenEnabled')
    Reflect.deleteProperty(document, 'exitFullscreen')
    Object.defineProperty(document.documentElement, 'requestFullscreen', {
      configurable: true, value: () => Promise.reject(new DOMException('Denied', 'NotAllowedError'))
    })
  })
  await toggle.tap()
  await hint.waitFor()
  await state(false)
  await page.evaluate(() => {
    Reflect.deleteProperty(document.documentElement, 'requestFullscreen')
    Reflect.deleteProperty(document.documentElement, 'webkitRequestFullscreen')
    Reflect.deleteProperty(document, 'webkitExitFullscreen')
    Reflect.deleteProperty(document, 'webkitFullscreenEnabled')
    Reflect.deleteProperty(document, 'webkitFullscreenElement')
    const match = window.matchMedia.bind(window)
    window.matchMedia = query => match(query === '(display-mode: standalone)' ? 'all' : query)
    Reflect.set(window, 'restoreMedia', () => { window.matchMedia = match })
  })
  await toggle.tap()
  await page.getByText('当前已全屏', { exact: true }).waitFor()
  assert(await page.evaluate(() => {
    Reflect.get(window, 'restoreMedia')()
    Reflect.deleteProperty(window, 'restoreMedia')
    return !document.fullscreenElement
  }))
}

function observe() {
  if (location.protocol === 'about:') return
  const state = {
    tracks: [] as MediaStreamTrack[], calls: [] as string[], socket: null as WebSocket | null,
    details: 0, snapshots: 0, leaked: false, pcm: '', cold: 0, versions: [] as number[], delay: false, pending: false
  }
  Reflect.set(window, 'observer', state)
  window.open = url => { state.calls.push(String(url)); return null }
  const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
  navigator.mediaDevices.getUserMedia = async constraints => {
    const stream = await open(constraints)
    state.tracks.push(...stream.getTracks())
    if (state.delay) {
      state.pending = true
      await new Promise(resolve => setTimeout(resolve, 350))
      state.pending = false
    }
    return stream
  }
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function (data) {
    state.socket = this
    return send.call(this, data)
  }
  const plain = (source: BufferSource) => {
    const text = new TextDecoder().decode(source).slice(1)
    if (text.includes('contextLens') || text.includes('PrivateWindowMarker')) state.leaked = true
    if (!text.startsWith('{')) return
    const msg = JSON.parse(text)
    if (msg.type === 'snapshot') state.snapshots++
    if (msg.path === 'items/1701') state.details++
    if (msg.path === 'work-items') state.cold++
    if (msg.path?.endsWith('/decide')) state.versions.push(msg.body.expectedVersion)
    if (msg.pcm && !state.pcm && /[^A]/.test(msg.pcm)) state.pcm = msg.pcm
  }
  // Observe application boundaries while delegating both operations to real browser WebCrypto.
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle)
  crypto.subtle.encrypt = async (algorithm, key, source) => { plain(source); return encrypt(algorithm, key, source) }
  crypto.subtle.decrypt = async (algorithm, key, source) => {
    const result = await decrypt(algorithm, key, source)
    plain(result)
    return result
  }
}

async function keys(page: Page) {
  return page.evaluate(() => new Promise<boolean[]>((resolve, reject) => {
    const db = indexedDB.open('orca-deck-relay', 1)
    db.onerror = () => reject(db.error)
    db.onsuccess = () => {
      const req = db.result.transaction('devices').objectStore('devices').get('current')
      req.onsuccess = () => resolve(Object.values<CryptoKey>(req.result?.keys ?? {}).map(key => key.extractable))
      db.result.close()
    }
  }))
}
async function visibility(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { value, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
}

await test('Loopback Relay with Chromium and Mac Deck runtime', async t => {
  const f = await fixture()
  t.after(f.stop)
  const browser = await chromium.launch({
    executablePath: process.env.DECK_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], headless: true
  })
  t.after(() => browser.close())
  const forbidden = [...f.runtime.deck.snapshot.bots.map(b => b.name), f.secret, f.env.ORCA_RELAY_MASTER_KEY, '隔离草稿桩', '隔离测试事项', '完整原题', '细节甲',
    'PrivateWindowMarker', '云层观测', 'example.org', '答复样本', '"pcm"', 'sampleRate', 'contextLens']
  for (const [index, { width, height, dpr, name }] of views.entries()) {
    await t.test(name, async () => {
      const mobile = width <= 760
      const version = 3 + index * 2
      await f.seed(version)
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: dpr, isMobile: mobile, hasTouch: true })
      page.setDefaultTimeout(6000)
      const errors: string[] = []
      page.on('pageerror', e => errors.push(e.name + ' ' + e.message.slice(0, 90)))
      page.on('request', req => {
        const u = new URL(req.url())
        if (u.pathname.startsWith('/api/') || u.search || u.hash) errors.push('Unexpected HTTP request')
      })
      await page.addInitScript(observe)
      try {
        if (!index) {
          await page.goto(f.origin)
          await page.getByText('等待配对').waitFor()
          await shot(page, '03-relay-pair', dpr)
        }
        const { stdout: issued } = await promisify(execFile)(process.execPath, ['server/manage.ts', 'relay', 'pair'], {
          env: { ...process.env, ...f.env }, encoding: 'utf8'
        })
        if (process.platform === 'darwin') assert(issued.includes('█'))
        let url = issued.trim().split('\n').at(-1)!
        if (process.platform === 'darwin') {
          const scan = spawnSync('/usr/bin/swift', ['tests/scan-qr.swift'], {
            input: issued.split('五分钟')[0], encoding: 'utf8'
          })
          assert(scan.status === 0 && scan.stdout.trim() === url, 'QR decoding failed')
          url = scan.stdout.trim()
        }
        const data = JSON.parse(Buffer.from(url.split('#pair=')[1], 'base64url').toString())
        forbidden.push(data.c)
        if (!index) {
          const wrong = { ...data, c: (data.c[0] === 'X' ? 'Y' : 'X') + data.c.slice(1) }
          await page.goto(f.origin + '/#pair=' + Buffer.from(JSON.stringify(wrong)).toString('base64url'))
          await page.getByText('配对码无效或已过期').waitFor()
          assert.equal((await f.admin('devices')).length, 0)
          await page.goto('about:blank')
        }
        await page.goto(url)
        await page.getByText('RELAY · E2EE').waitFor()
        await page.locator('.needs-tile').waitFor()
        assert.equal(page.url(), f.origin + '/')
        assert.deepEqual(await keys(page), [false, false, false])
        if (!index) {
          await page.reload()
          await page.locator('.needs-tile').waitFor()
          assert.deepEqual(await keys(page), [false, false, false])
        }
        const device = (await f.admin('devices')).at(-1)
        assert.equal(device.channel, 'relay')
        await page.locator('.mic-capsule[data-mic-state="off"]').waitFor()
        await page.waitForFunction(() => Reflect.get(window, 'observer').cold === 1)
        await layout(page)
        await checkShell(page)
        if (mobile) {
          const fixedShot = process.env.DECK_MOBILE_FIXED_SHOT
          if (fixedShot) {
            const origBots = f.runtime.deck.snapshot.bots
            const origItems = f.runtime.deck.snapshot.items
            const origStand = f.runtime.deck.snapshot.standalone
            const ts = Date.now()
            const s = (key: string, light: 'idle' | 'unread' | 'running' | 'waiting', unreadFlag = false) => ({
              key, title: key, light, unread: unreadFlag, revision: 'r_' + key, updatedAt: ts - 60_000,
              ...(light === 'running' ? { stateStartedAt: ts - 3 * 60_000 } : {})
            })
            f.runtime.deck.snapshot.items = []
            f.runtime.deck.snapshot.standalone = [s('st1', 'idle'), s('st2', 'idle'), s('st3', 'idle'), s('st4', 'idle')]
            f.runtime.deck.snapshot.bots = [
              { id: 'shot-1', name: '产研 Controller', slot: 0, avatar: { kind: 'fallback', fallback: '产' }, sessions: [s('b1', 'unread', true)] },
              { id: 'shot-2', name: '数据查询与分析', slot: 1, avatar: { kind: 'fallback', fallback: '数' }, sessions: [s('b2a', 'idle'), s('b2b', 'idle')] },
              { id: 'shot-3', name: '架构设计', slot: 2, avatar: { kind: 'fallback', fallback: '架' }, sessions: [s('b3', 'idle')] },
              { id: 'shot-4', name: 'PR评审', slot: 3, avatar: { kind: 'fallback', fallback: '评' }, sessions: [s('b4a', 'unread', true), s('b4b', 'unread', true)] },
              { id: 'shot-5', name: '发布 Bot', slot: 4, avatar: { kind: 'fallback', fallback: '发' }, sessions: [s('b5a', 'running', true), s('b5b', 'running'), s('b5c', 'unread', true), s('b5d', 'idle')] },
              { id: 'shot-6', name: '质量巡检助手', slot: 5, avatar: { kind: 'fallback', fallback: '质' }, sessions: [s('b6', 'waiting')] },
              { id: 'shot-7', name: '基础设施运维', slot: 6, avatar: { kind: 'fallback', fallback: '基' }, sessions: [s('b7', 'idle')] },
              { id: 'shot-8', name: '需求洞察分析', slot: 7, avatar: { kind: 'fallback', fallback: '需' }, sessions: [s('b8', 'unread', true)] }
            ]
            Reflect.get(f.runtime.deck, 'notify')()
            await page.locator('.tile-name', { hasText: '发布 Bot' }).waitFor()
            await page.waitForFunction(() =>
              document.querySelector('.bot-grid')?.getAttribute('data-stacked') === 'true' &&
              document.querySelectorAll('.bot-tile').length === 8 &&
              document.querySelectorAll('.wall-pager').length === 0
            )
            await layout(page)
            mkdirSync(dirname(fixedShot), { recursive: true })
            await page.screenshot({ path: fixedShot, animations: 'disabled' })
            f.runtime.deck.snapshot.bots = origBots
            f.runtime.deck.snapshot.items = origItems
            f.runtime.deck.snapshot.standalone = origStand
            Reflect.get(f.runtime.deck, 'notify')()
            await page.locator('.needs-tile').waitFor()
          }
          await mobileFullscreen(page)
        }
        assert.equal(await page.evaluate(() => Reflect.get(window, 'observer').details), 0)
        if (!index) {
          await page.locator('.needs-tile').click()
          await page.getByRole('heading', { name: /选哪些/ }).waitFor()
        }
        await page.locator('[data-stage-tab="items"]').click()
        await page.locator('[data-work-open-count="1"]').waitFor()
        await layout(page, true)
        if (index === 0) await shot(page, name, dpr)
        await page.locator('.wi-briefing-btn').click()
        await page.locator('[data-work-view="briefing"]').waitFor()
        await layout(page)
        await page.locator('[data-briefing-close]').click()
        await page.locator('[data-status-card="all_open"]').click()
        await layout(page)
        if (mobile) {
          assert.equal(await page.locator('[data-work-filters-drawer="true"]').evaluate(el => (el as HTMLElement).hidden), true)
          assert.equal(await page.locator('[data-work-filter-toggle="true"]').getAttribute('aria-expanded'), 'false')
          await page.locator('[data-work-filter-toggle="true"]').click()
          await page.waitForFunction(() => !(document.querySelector('[data-work-filters-drawer="true"]') as HTMLElement | null)?.hidden)
          await layout(page)
          await page.locator('[data-work-filters-drawer="true"] [data-rail-tag="all_open"]').click()
          await page.waitForFunction(() => Boolean((document.querySelector('[data-work-filters-drawer="true"]') as HTMLElement | null)?.hidden))
        } else {
          assert.equal(await page.locator('[data-work-filter-toggle="true"]').count(), 0)
          assert(await page.locator('.wi-tag-rail').evaluate(el => el.getBoundingClientRect().height > 30))
        }
        await page.locator('[data-work-item-number="1701"] .wi-card-body-btn').click()
        await page.locator('.work-item-inspector').waitFor()
        await page.getByRole('heading', { name: /选哪些/ }).waitFor()
        await layout(page)
        if (mobile) await page.getByLabel('关闭详情').click()
        await page.locator('[data-wi-back]').click()
        await page.locator('[data-stage-tab="signals"]').click()
        await page.locator('.signal-card').click()
        await layout(page)
        if (mobile) {
          assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'observer').calls), [])
          await page.getByText('在本机打开 ↗').click()
          await page.getByText('切换到 Orca').click()
          assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'observer').calls), ['https://example.org/sky', 'orca://'])
          await page.getByLabel('关闭详情').click()
        }
        await page.locator('[data-stage-tab="bots"]').click()
        await page.locator('.needs-tile').click()
        await page.getByRole('heading', { name: /选哪些/ }).waitFor()
        await page.getByRole('button', { name: /甲.*细节甲/ }).click()
        await page.getByRole('button', { name: '已核对', exact: true }).click()
        await layout(page)
        if (mobile) await page.locator('.toast').waitFor({ state: 'hidden' })
        if (index !== 0) await shot(page, name, dpr)
        const submit = async () => {
          await page.getByRole('button', { name: '核对发送正文' }).click()
          await page.getByRole('button', { name: '确认转交 Bot' }).click()
        }
        const calls = f.mocked.captured().calls
        f.mocked.current(item(version + 1))
        await submit()
        await page.getByText(/已拦截旧答复/).first().waitFor()
        assert.equal(f.mocked.captured().calls, calls)
        await f.seed(version + 1)
        await page.getByLabel('自定义答复').first().fill('答复样本')
        await page.getByRole('button', { name: '已核对', exact: true }).click()
        await submit()
        await until(() => f.mocked.captured().calls === calls + 1)
        assert.match(f.mocked.captured().body!, /ORCA DECK \(Remote\).*答复样本/s)
        assert(f.mocked.captured().argv!.some(arg => arg.startsWith('ORCA DECK (Remote)')))
        assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'observer').versions), [version, version + 1])
        const mic = page.locator('.mic-capsule')
        const on = async () => {
          const count = f.counts().length
          await mic.click()
          await page.locator('[data-mic-state="on"]').waitFor()
          await until(() => f.mic.status().active && f.counts().slice(count).includes('.'))
        }
        const off = async () => {
          await until(() => !f.mic.status().active && f.counts().endsWith('-'))
          await page.waitForFunction(() => Reflect.get(window, 'observer').tracks.every((t: MediaStreamTrack) => t.readyState === 'ended'))
        }
        await on()
        await mic.click()
        await off()
        await on()
        await visibility(page, true)
        await off()
        await visibility(page, false)
        await page.locator('.deck:not(.offline)').waitFor()
        await on()
        await page.evaluate(() => Reflect.get(window, 'observer').socket.close())
        await off()
        await page.evaluate(() => dispatchEvent(new Event('online')))
        await page.locator('.deck:not(.offline)').waitFor()
        await page.evaluate(() => { Reflect.get(window, 'observer').delay = true })
        await mic.click()
        await page.waitForFunction(() => Reflect.get(window, 'observer').pending)
        await visibility(page, true)
        await off()
        await page.evaluate(() => { Reflect.get(window, 'observer').delay = false })
        await visibility(page, false)
        await page.locator('.deck:not(.offline)').waitFor()
        await on()
        const observed = await page.evaluate(() => {
          const { snapshots, leaked, pcm, cold } = Reflect.get(window, 'observer')
          return { snapshots, leaked, pcm, cold }
        })
        assert(observed.snapshots > 1 && !observed.leaked)
        assert(observed.pcm.length > 256)
        forbidden.push(observed.pcm, Buffer.from(observed.pcm, 'base64url').toString('base64'))
        assert.equal(observed.cold, 2)
        await checkShell(page)
        assert((await f.admin('revoke ' + device.id)).revoked)
        await page.getByText('此设备已撤销').waitFor()
        await off()
        await until(async () => (await keys(page)).length === 0)
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })
  }
  assert(f.frames.filter(raw => JSON.parse(raw).t === 'enc').length > 60)
  for (const frame of f.frames) {
    for (const marker of forbidden) assert(!frame.includes(marker), 'Relay plaintext detected')
  }
  console.log('Relay forwarded frames checked:', f.frames.length)
})
