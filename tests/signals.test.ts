import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Access } from '../server/access.ts'
import { Orca } from '../server/cli.ts'
import { Deck } from '../server/deck.ts'
import { Web } from '../server/http.ts'
import {
  MAX_SIGNAL_FILE_BYTES,
  MAX_SIGNAL_FILES,
  readSignalsSnapshot,
  sanitizeDeepLink,
  SIGNAL_FIELD_LIMITS,
  SignalsEngine
} from '../server/signals.ts'
import { TelemetrySampler } from '../server/telemetry.ts'
import { signalTabBadge, summarizeFaults } from '../src/state.ts'

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'deck-signals-'))
  const signalsDir = join(root, 'signals')
  const expectedFile = join(root, 'signals.expected.json')
  mkdirSync(signalsDir, { recursive: true })
  return { root, signalsDir, expectedFile, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('expected manifest missing file generates stale alert card to prevent false green', () => {
  const { signalsDir, expectedFile, cleanup } = makeTempEnv()
  try {
    const now = new Date(2026, 11, 16, 14, 0, 0).getTime() // Wednesday 14:00 local
    writeFileSync(expectedFile, JSON.stringify([
      { id: 'present-sig', group: '巡检', title: '已上报巡检', staleAfterSec: 3600, activeDays: 'daily', priority: 70, itemNumber: 101 },
      { id: 'missing-sig', group: '集群', title: '缺失设备采集', staleAfterSec: 7200, activeDays: 'daily', priority: 90, itemNumber: 102 }
    ]))
    writeFileSync(join(signalsDir, 'present-sig.json'), JSON.stringify({
      id: 'present-sig',
      status: 'ok',
      headline: '链路正常',
      updatedAt: now - 60_000
    }))

    const snap = readSignalsSnapshot({ signalsDir, expectedFile, now })
    assert.equal(snap.summary.total, 2)
    assert.equal(snap.summary.ok, 1)
    assert.equal(snap.summary.stale, 1)
    // Stale sorts ahead of ok
    assert.equal(snap.items[0].id, 'missing-sig')
    assert.equal(snap.items[0].effectiveStatus, 'stale')
    assert.equal(snap.items[0].missing, true)
    assert.equal(snap.items[0].stale, true)
    assert.equal(snap.items[0].headline, '从未上报或信号文件缺失')
    assert.equal(snap.items[0].itemNumber, 102)
    assert.equal(snap.items[1].id, 'present-sig')
    assert.equal(snap.items[1].effectiveStatus, 'ok')
    assert.equal(snap.items[1].title, '已上报巡检')
  } finally {
    cleanup()
  }
})

test('clock-driven stale degrades without file mutation via nextExpiryAt timer and clock advance', async () => {
  const { signalsDir, expectedFile, cleanup } = makeTempEnv()
  try {
    // Part A: deterministic injected clock advance (no file change)
    let fakeNow = new Date(2026, 11, 16, 10, 0, 0).getTime()
    writeFileSync(join(signalsDir, 'clock-sig.json'), JSON.stringify({
      id: 'clock-sig',
      group: '巡检',
      title: '时钟超期测试',
      status: 'ok',
      headline: '刚完成检查',
      updatedAt: fakeNow,
      staleAfterSec: 60,
      activeDays: 'daily'
    }))

    const emitted: string[] = []
    const engine = new SignalsEngine({
      signalsDir,
      expectedFile,
      now: () => fakeNow,
      pollMs: 0,
      onChange: snap => emitted.push(snap.items[0]?.effectiveStatus ?? 'none')
    })
    assert.equal(engine.current().items[0].effectiveStatus, 'ok')
    assert.equal(engine.current().nextExpiryAt, fakeNow + 60_000)

    // Advance clock past staleAfterSec without modifying file
    fakeNow += 61_000
    const changed = engine.checkExpiry()
    assert.equal(changed, true)
    assert.equal(engine.current().items[0].effectiveStatus, 'stale')
    assert.equal(engine.current().items[0].stale, true)
    assert.deepEqual(emitted, ['stale'])
    engine.stop()

    // Part B: real-time nextExpiryAt timer automatically fires onChange without touching file
    const realNow = Date.now()
    writeFileSync(join(signalsDir, 'clock-sig.json'), JSON.stringify({
      id: 'clock-sig',
      group: '巡检',
      title: '定时触发测试',
      status: 'ok',
      headline: '等待自动超期',
      updatedAt: realNow - 900, // staleAfterSec=1s -> expires in ~100ms
      staleAfterSec: 1,
      activeDays: 'daily'
    }))
    let resolved = false
    const liveChanges = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('expiry timer did not fire in time')), 2500)
      const liveEngine = new SignalsEngine({
        signalsDir,
        expectedFile,
        pollMs: 0,
        onChange: snap => {
          if (snap.items[0]?.effectiveStatus === 'stale') {
            resolved = true
            clearTimeout(timeout)
            liveEngine.stop()
            resolve()
          }
        }
      })
      assert.equal(liveEngine.current().items[0].effectiveStatus, 'ok')
      liveEngine.start()
    })
    await liveChanges
    assert.equal(resolved, true)
  } finally {
    cleanup()
  }
})

test('activeDays weekdays relaxes threshold by 48h across weekend and Monday morning', () => {
  const { signalsDir, expectedFile, cleanup } = makeTempEnv()
  try {
    // Friday 2026-12-18 18:00 local time
    const fri18 = new Date(2026, 11, 18, 18, 0, 0).getTime()
    writeFileSync(join(signalsDir, 'wk.json'), JSON.stringify({
      id: 'wk',
      group: '巡检',
      title: '工作日巡检',
      status: 'ok',
      headline: '周五收口正常',
      updatedAt: fri18,
      staleAfterSec: 18 * 3600,
      activeDays: 'weekdays'
    }))
    writeFileSync(join(signalsDir, 'daily.json'), JSON.stringify({
      id: 'daily',
      group: '巡检',
      title: '每日巡检',
      status: 'ok',
      headline: '周五收口正常',
      updatedAt: fri18,
      staleAfterSec: 18 * 3600,
      activeDays: 'daily'
    }))

    // Saturday 15:00 (+21h): weekdays is ok (+48h -> 66h), daily is stale (>18h)
    const sat15 = new Date(2026, 11, 19, 15, 0, 0).getTime()
    const satSnap = readSignalsSnapshot({ signalsDir, expectedFile, now: sat15 })
    assert.equal(satSnap.items.find(i => i.id === 'wk')?.effectiveStatus, 'ok')
    assert.equal(satSnap.items.find(i => i.id === 'wk')?.effectiveStaleAfterSec, (18 + 48) * 3600)
    assert.equal(satSnap.items.find(i => i.id === 'daily')?.effectiveStatus, 'stale')

    // Sunday 20:00 (+50h): weekdays still ok
    const sun20 = new Date(2026, 11, 20, 20, 0, 0).getTime()
    assert.equal(readSignalsSnapshot({ signalsDir, expectedFile, now: sun20 }).items.find(i => i.id === 'wk')?.effectiveStatus, 'ok')

    // Monday 10:00 (+64h, before noon): weekdays still ok
    const mon10 = new Date(2026, 11, 21, 10, 0, 0).getTime()
    assert.equal(readSignalsSnapshot({ signalsDir, expectedFile, now: mon10 }).items.find(i => i.id === 'wk')?.effectiveStatus, 'ok')

    // Monday 12:05 (after noon, relaxation lifted): weekdays becomes stale
    const mon1205 = new Date(2026, 11, 21, 12, 5, 0).getTime()
    assert.equal(readSignalsSnapshot({ signalsDir, expectedFile, now: mon1205 }).items.find(i => i.id === 'wk')?.effectiveStatus, 'stale')
  } finally {
    cleanup()
  }
})

test('updatedAt future >5m and seconds-level timestamps force unknown with timestamp warning', () => {
  const { signalsDir, expectedFile, cleanup } = makeTempEnv()
  try {
    const now = new Date(2026, 11, 16, 14, 0, 0).getTime()
    writeFileSync(join(signalsDir, 'future-bad.json'), JSON.stringify({
      id: 'future-bad', title: '未来漂移', status: 'ok', headline: '看似正常',
      updatedAt: now + 6 * 60 * 1000
    }))
    writeFileSync(join(signalsDir, 'future-ok.json'), JSON.stringify({
      id: 'future-ok', title: '容差内漂移', status: 'ok', headline: '允许小漂移',
      updatedAt: now + 4 * 60 * 1000
    }))
    writeFileSync(join(signalsDir, 'sec-unit.json'), JSON.stringify({
      id: 'sec-unit', title: '秒级单位', status: 'ok', headline: '传错了秒级',
      updatedAt: Math.floor(now / 1000)
    }))
    writeFileSync(join(signalsDir, 'float-ts.json'), JSON.stringify({
      id: 'float-ts', title: '浮点时间', status: 'error', headline: '非整数',
      updatedAt: now - 1000.5
    }))

    const snap = readSignalsSnapshot({ signalsDir, expectedFile, now })
    const byId = new Map(snap.items.map(i => [i.id, i]))

    assert.equal(byId.get('future-bad')?.effectiveStatus, 'unknown')
    assert.equal(byId.get('future-bad')?.timestampError, true)
    assert.match(byId.get('future-bad')?.headline ?? '', /时间戳异常/)

    assert.equal(byId.get('future-ok')?.effectiveStatus, 'ok')
    assert.equal(byId.get('future-ok')?.timestampError, undefined)

    assert.equal(byId.get('sec-unit')?.effectiveStatus, 'unknown')
    assert.equal(byId.get('sec-unit')?.timestampError, true)
    assert.match(byId.get('sec-unit')?.headline ?? '', /时间戳异常/)

    // Even raw status=error with invalid timestamp degrades to unknown (and does not trigger error fault KPI)
    assert.equal(byId.get('float-ts')?.effectiveStatus, 'unknown')
    assert.equal(byId.get('float-ts')?.timestampError, true)
    assert.equal(snap.summary.error, 0)
    assert.equal(snap.summary.unknown, 3)
  } finally {
    cleanup()
  }
})

test('corrupt JSON, >256KB file, symlink escape and >32 file cap are isolated without harming valid signals', () => {
  const { root, signalsDir, expectedFile, cleanup } = makeTempEnv()
  try {
    const now = new Date(2026, 11, 16, 14, 0, 0).getTime()
    const outsideSecret = join(root, 'outside-secret.json')
    writeFileSync(outsideSecret, JSON.stringify({
      id: 'escape', title: 'LEAKED_SECRET_TITLE', status: 'ok', headline: 'LEAKED_SECRET_CONTENT', updatedAt: now
    }))

    writeFileSync(join(signalsDir, 'healthy.json'), JSON.stringify({
      id: 'healthy', group: '巡检', title: '健康信号', status: 'ok', headline: '一切正常', updatedAt: now
    }))
    writeFileSync(join(signalsDir, 'broken.json'), '{not valid json')
    writeFileSync(join(signalsDir, 'oversized.json'), 'x'.repeat(MAX_SIGNAL_FILE_BYTES + 1024))
    symlinkSync(outsideSecret, join(signalsDir, 'escape.json'))

    const snap = readSignalsSnapshot({ signalsDir, expectedFile, now })
    const byId = new Map(snap.items.map(i => [i.id, i]))

    assert.equal(byId.get('healthy')?.effectiveStatus, 'ok')
    assert.equal(byId.get('broken')?.effectiveStatus, 'unknown')
    assert.equal(byId.get('broken')?.corrupt, true)
    assert.equal(byId.get('oversized')?.effectiveStatus, 'unknown')
    assert.equal(byId.get('oversized')?.corrupt, true)
    assert.equal(byId.get('escape')?.effectiveStatus, 'unknown')
    assert.equal(byId.get('escape')?.corrupt, true)
    // Ensure outside symlink target was never read
    assert.doesNotMatch(JSON.stringify(snap), /LEAKED_SECRET/)
    assert(snap.errors.length >= 3)

    // Verify 32-file cap
    const capEnv = makeTempEnv()
    try {
      for (let i = 0; i < MAX_SIGNAL_FILES + 5; i++) {
        const id = `sig-${String(i).padStart(2, '0')}`
        writeFileSync(join(capEnv.signalsDir, `${id}.json`), JSON.stringify({
          id, title: id, status: 'ok', headline: 'ok', updatedAt: now
        }))
      }
      const capped = readSignalsSnapshot({ signalsDir: capEnv.signalsDir, expectedFile: capEnv.expectedFile, now })
      assert.equal(capped.items.length, MAX_SIGNAL_FILES)
      assert(capped.errors.some(e => e.includes(String(MAX_SIGNAL_FILES))))
    } finally {
      capEnv.cleanup()
    }
  } finally {
    cleanup()
  }
})

test('field length truncation and deepLink protocol whitelist enforce strict limits', () => {
  const { signalsDir, expectedFile, cleanup } = makeTempEnv()
  try {
    const now = new Date(2026, 11, 16, 14, 0, 0).getTime()
    writeFileSync(join(signalsDir, 'long.json'), JSON.stringify({
      id: 'long',
      group: '超长分组名称超出八字限制',
      title: '这是一个非常非常长长长长长长长长长长长长长长长的标题用来验证二十四字截断',
      status: 'warn',
      headline: '这是一段超过四十个字符限制的一句话状态摘要用来验证服务端截断逻辑是否严格生效绝不撑破界面布局',
      updatedAt: now,
      deepLink: 'javascript:alert(1)',
      metrics: [
        { label: '超过八个字的指标标签名', value: '9999999999999999%', delta: '+123456789012345%', tone: 'warn' }
      ],
      alerts: [
        { level: 'warn', text: '这是一条非常非常长且故意超过六十个字符上限的告警摘要文本内容用来确认服务端清洗模块会准确截断而不会溢出任何视图容器边界' }
      ]
    }))
    writeFileSync(join(signalsDir, 'safe-link.json'), JSON.stringify({
      id: 'safe-link',
      title: '合法链接',
      status: 'ok',
      headline: '正常',
      updatedAt: now,
      deepLink: 'orca://item/888'
    }))

    const snap = readSignalsSnapshot({ signalsDir, expectedFile, now })
    const longItem = snap.items.find(i => i.id === 'long')!
    assert(Array.from(longItem.group).length <= SIGNAL_FIELD_LIMITS.group)
    assert(Array.from(longItem.title).length <= SIGNAL_FIELD_LIMITS.title)
    assert(Array.from(longItem.headline).length <= SIGNAL_FIELD_LIMITS.headline)
    assert(Array.from(longItem.metrics[0].label).length <= SIGNAL_FIELD_LIMITS.metricLabel)
    assert(Array.from(longItem.metrics[0].value).length <= SIGNAL_FIELD_LIMITS.metricValue)
    assert(Array.from(longItem.metrics[0].delta ?? '').length <= SIGNAL_FIELD_LIMITS.metricDelta)
    assert(Array.from(longItem.alerts[0].text).length <= SIGNAL_FIELD_LIMITS.alertText)
    assert.equal(longItem.deepLink, undefined)

    const safeItem = snap.items.find(i => i.id === 'safe-link')!
    assert.equal(safeItem.deepLink, 'orca://item/888')

    // Protocol whitelist unit checks
    assert.equal(sanitizeDeepLink('https://example.invalid/dash?tab=1'), 'https://example.invalid/dash?tab=1')
    assert.equal(sanitizeDeepLink('http://127.0.0.1:8080/health'), 'http://127.0.0.1:8080/health')
    assert.equal(sanitizeDeepLink('orca://item/123'), 'orca://item/123')
    assert.equal(sanitizeDeepLink('file:///etc/passwd'), undefined)
    assert.equal(sanitizeDeepLink('javascript:alert(1)'), undefined)
    assert.equal(sanitizeDeepLink('data:text/html,<script>1</script>'), undefined)
    assert.equal(sanitizeDeepLink('https://example.invalid/a b'), undefined)
  } finally {
    cleanup()
  }
})

test('top-bar fault KPI counts only signal effectiveStatus error, never warn/stale/unknown', () => {
  const { signalsDir, expectedFile, cleanup } = makeTempEnv()
  try {
    const now = new Date(2026, 11, 16, 14, 0, 0).getTime()
    writeFileSync(join(signalsDir, 'err.json'), JSON.stringify({
      id: 'err', title: '核心巡检', status: 'error', headline: '下游失败', updatedAt: now
    }))
    writeFileSync(join(signalsDir, 'warn.json'), JSON.stringify({
      id: 'warn', title: '延迟告警', status: 'warn', headline: 'P95 升高', updatedAt: now
    }))
    writeFileSync(join(signalsDir, 'stale.json'), JSON.stringify({
      id: 'stale', title: '超期采集', status: 'ok', headline: '很久前正常', updatedAt: now - 7200_000, staleAfterSec: 1800
    }))
    writeFileSync(join(signalsDir, 'bad-ts.json'), JSON.stringify({
      id: 'bad-ts', title: '时间异常', status: 'ok', headline: '秒级', updatedAt: Math.floor(now / 1000)
    }))
    writeFileSync(join(signalsDir, 'ok.json'), JSON.stringify({
      id: 'ok', title: '平稳通道', status: 'ok', headline: '正常', updatedAt: now
    }))

    const snap = readSignalsSnapshot({ signalsDir, expectedFile, now })
    assert.deepEqual(snap.summary, { total: 5, ok: 1, warn: 1, error: 1, stale: 1, unknown: 1 })

    const faults = summarizeFaults([], [], snap, undefined, now)
    assert.equal(faults.total, 1)
    assert.equal(faults.botCount, 0)
    assert.equal(faults.signalCount, 1)
    assert.equal(faults.sources.length, 1)
    assert.equal(faults.sources[0].kind, 'signal')
    if (faults.sources[0].kind === 'signal') {
      assert.equal(faults.sources[0].label, '态势 · 核心巡检')
    }
    assert.deepEqual(signalTabBadge(snap), { tone: 'error', count: 1 })

    // Without error signal, warn+stale+unknown light amber badge on tab, but fault KPI stays 0
    const noErrSnap = {
      ...snap,
      items: snap.items.filter(i => i.effectiveStatus !== 'error'),
      summary: { ...snap.summary, total: 4, error: 0 }
    }
    const faultsNoErr = summarizeFaults([], [], noErrSnap, undefined, now)
    assert.equal(faultsNoErr.total, 0)
    assert.equal(faultsNoErr.signalCount, 0)
    assert.deepEqual(signalTabBadge(noErrSnap), { tone: 'warn', count: 3 })

    // All ok -> silent tab badge (Calm Tech)
    const allOkSnap = {
      ...snap,
      items: snap.items.filter(i => i.effectiveStatus === 'ok'),
      summary: { total: 1, ok: 1, warn: 0, error: 0, stale: 0, unknown: 0 }
    }
    assert.deepEqual(signalTabBadge(allOkSnap), { tone: 'silent', count: 0 })
  } finally {
    cleanup()
  }
})

test('POST /api/open-link validates protocol & auth via execFile open, and POST /api/signals is absent (Channel A only)', async () => {
  const { root, cleanup } = makeTempEnv()
  const systemCalls: { file: string; args: string[] }[] = []
  const cli = new Orca(async (file, args) => {
    systemCalls.push({ file, args })
    return { code: 0, signal: null, stdout: JSON.stringify({ ok: true, result: {} }) }
  })
  const access = new Access(root)
  const deck = new Deck(cli, root, () => {}, undefined, undefined, new TelemetrySampler({ codexDirs: [], agyDirs: [], claudeDirs: [] }))
  const web = new Web(deck, access, join(process.cwd(), 'dist'), undefined, 'browser')
  let origin = ''
  const server = createServer((req, res) => void web.handle({ channel: 'usb', origin }, req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  try {
    // Pair device
    const boot = await fetch(`${origin}/api/bootstrap`)
    const bootData = await boot.json() as { csrf: string }
    const pairCookie = boot.headers.getSetCookie()[0].split(';')[0]
    const pair = await fetch(`${origin}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: pairCookie, 'X-CSRF-Token': bootData.csrf },
      body: JSON.stringify({ code: access.pairCode().code, label: 'TestClient' })
    })
    assert.equal(pair.status, 200)
    const pairData = await pair.json() as { csrf: string }
    const deviceCookie = pair.headers.getSetCookie()[0].split(';')[0]
    const headers = { 'Content-Type': 'application/json', Origin: origin, Cookie: deviceCookie, 'X-CSRF-Token': pairData.csrf }

    // Pure Channel A: POST /api/signals MUST NOT exist
    const pushRes = await fetch(`${origin}/api/signals`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'x', status: 'ok' })
    })
    assert.equal(pushRes.status, 404)

    // Safe https:// open-link succeeds and invokes /usr/bin/open with exact URL
    const okHttps = await fetch(`${origin}/api/open-link`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'https://example.invalid/monitor' })
    })
    assert.equal(okHttps.status, 200)
    assert(systemCalls.some(c => c.file === '/usr/bin/open' && c.args.length === 1 && c.args[0] === 'https://example.invalid/monitor'))

    // Safe orca:// open-link succeeds
    const okOrca = await fetch(`${origin}/api/open-link`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'orca://item/977' })
    })
    assert.equal(okOrca.status, 200)
    assert(systemCalls.some(c => c.file === '/usr/bin/open' && c.args.length === 1 && c.args[0] === 'orca://item/977'))

    // Unsafe protocols rejected with 422 and never executed
    const beforeCalls = systemCalls.length
    for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/plain,hi', '-a Calculator']) {
      const badRes = await fetch(`${origin}/api/open-link`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url: badUrl })
      })
      assert.equal(badRes.status, 422, `Expected 422 for ${badUrl}`)
    }
    assert.equal(systemCalls.length, beforeCalls)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    cleanup()
  }
})
