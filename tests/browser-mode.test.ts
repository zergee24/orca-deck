import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, get } from 'node:http'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Access } from '../server/access.ts'
import {
  configFilePath,
  parseDeckMode,
  parseServerCliArgs,
  readDeckConfig,
  resolveDeckMode,
  resolveUsbPort,
  saveDeckConfig
} from '../server/config.ts'
import { Deck } from '../server/deck.ts'
import { Web } from '../server/http.ts'
import { parseOpenArgs, sendAdminCommand } from '../server/manage.ts'
import { startDeckServer } from '../server/runtime.ts'
import { parseSetupArgs } from '../server/setup.ts'
import { TelemetrySampler } from '../server/telemetry.ts'
import { bot, stub } from './fixtures.ts'

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createNetServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port
      probe.close(() => resolve(port))
    })
  })
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  chmodSync(dir, 0o700)
  return dir
}

function makeSelfSignedCerts(dir: string, lanIp: string) {
  const certs = join(dir, 'certs')
  mkdirSync(certs, { recursive: true, mode: 0o700 })
  execFileSync('/usr/bin/openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=ORCA DECK Test',
    '-addext', `subjectAltName=IP:${lanIp}`,
    '-keyout', join(certs, 'server.key'),
    '-out', join(certs, 'server.crt')
  ], { stdio: 'ignore' })
  writeFileSync(join(certs, 'ca.crt'), readFileSync(join(certs, 'server.crt')), { mode: 0o600 })
}

test('mode config priority, persistence (0600), normalization and invalid-value defense', () => {
  const dir = makeTempDir('deck-cfg-')
  try {
    // 1. Default without config/env/cli -> adb
    assert.deepEqual(resolveDeckMode({ dir, env: {} }), { mode: 'adb', source: 'default' })
    assert.deepEqual(readDeckConfig(dir), {})

    // 2. Persist browser mode with 0600 permissions
    saveDeckConfig(dir, { mode: 'browser' })
    const cfgFile = configFilePath(dir)
    assert.equal(statSync(cfgFile).mode & 0o777, 0o600)
    assert.equal(readDeckConfig(dir).mode, 'browser')
    assert.deepEqual(resolveDeckMode({ dir, env: {} }), { mode: 'browser', source: 'config' })

    // 3. Env ORCA_DECK_MODE overrides config.json
    assert.deepEqual(resolveDeckMode({ dir, env: { ORCA_DECK_MODE: ' ADB ' } }), { mode: 'adb', source: 'env' })

    // 4. CLI --mode overrides env and config.json
    assert.deepEqual(
      resolveDeckMode({ dir, cliMode: 'browser', env: { ORCA_DECK_MODE: 'adb' } }),
      { mode: 'browser', source: 'cli' }
    )

    // 5. CLI arg parser handles --mode / --port forms and rejects invalid values
    assert.deepEqual(parseServerCliArgs(['--mode', 'browser', '--port=3732']), { mode: 'browser', usbPort: 3732 })
    assert.deepEqual(parseServerCliArgs(['--mode=adb', '--usb-port', '3740', '--lan-port=3741']), {
      mode: 'adb', usbPort: 3740, lanPort: 3741
    })
    assert.throws(() => parseServerCliArgs(['--mode', 'wifi']))
    assert.throws(() => parseServerCliArgs(['--port', '80']))
    assert.throws(() => parseServerCliArgs(['--unknown']))
    assert.equal(resolveUsbPort({ env: { ORCA_DECK_USB_PORT: '3799' } }), 3799)
    assert.throws(() => resolveUsbPort({ env: { ORCA_DECK_USB_PORT: 'not-a-port' } }))

    // 6. Invalid env / mode / config.json values fail closed
    assert.throws(() => parseDeckMode('tablet'))
    assert.throws(() => resolveDeckMode({ dir, env: { ORCA_DECK_MODE: 'lan-only' } }))
    assert.throws(() => saveDeckConfig(dir, { mode: 'invalid' as 'adb' }))

    writeFileSync(cfgFile, JSON.stringify({ mode: 'bogus' }), { mode: 0o600 })
    assert.throws(() => readDeckConfig(dir))
    assert.throws(() => resolveDeckMode({ dir, env: {} }))
    // Valid higher-priority env still works cleanly
    assert.deepEqual(resolveDeckMode({ dir, env: { ORCA_DECK_MODE: 'browser' } }), { mode: 'browser', source: 'env' })

    writeFileSync(cfgFile, '{broken-json', { mode: 0o600 })
    assert.throws(() => readDeckConfig(dir))

    // 7. Setup & open CLI parsers
    assert.deepEqual(parseSetupArgs(['--mode=browser', '--non-interactive']), {
      mode: 'browser', nonInteractive: true, help: false
    })
    assert.throws(() => parseSetupArgs(['--mode', 'invalid']))
    assert.deepEqual(parseOpenArgs(['--app', '--print-only', '--label=Mac Studio']), {
      appMode: 'force', printOnly: true, label: 'Mac Studio'
    })
    assert.throws(() => parseOpenArgs(['--bad-flag']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('browser mode starts loopback-only without HTTPS, certs, LAN IP, or AdbKeepalive', async () => {
  const dir = makeTempDir('deck-rt-browser-')
  const port = await freePort()
  const logs: string[] = []
  let keepaliveCalls = 0
  const mocked = stub([bot], [])
  const runtime = await startDeckServer({
    dir,
    argv: ['--mode', 'browser', '--port', String(port)],
    env: {},
    distDir: join(process.cwd(), 'dist'),
    orca: mocked.cli,
    networkInterfacesFn: () => ({}),
    createAdbKeepalive: () => {
      keepaliveCalls++
      return { start() {}, stop() {} }
    },
    log: line => logs.push(line),
    startDeckLoop: false
  })
  try {
    assert.equal(runtime.mode, 'browser')
    assert.equal(runtime.modeSource, 'cli')
    assert.equal(runtime.usbPort, port)
    assert.equal(runtime.lanPort, null)
    assert.equal(runtime.lanOrigin, null)
    assert.equal(runtime.httpsStarted, false)
    assert.equal(runtime.adbStarted, false)
    assert.equal(keepaliveCalls, 0)
    assert.equal(statSync(runtime.adminSocket).mode & 0o777, 0o600)
    assert.equal(logs.some(line => line.includes('本机浏览器 (browser)') && line.includes(`http://localhost:${port}`)), true)
    assert.equal(logs.some(line => /\badb\b/i.test(line)), false)

    // admin.sock status & open commands work
    const status = JSON.parse(await sendAdminCommand(dir, 'status'))
    assert.equal(status.mode, 'browser')
    assert.equal(status.port, port)
    assert.equal(status.lanOrigin, null)

    const opened = JSON.parse(await sendAdminCommand(dir, 'open'))
    assert.match(opened.url, new RegExp(`^http://localhost:${port}/\\?pair=[\\w-]{43}$`))

    // Unauthenticated API remains protected (401)
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`)).status, 401)
    assert.equal((await fetch(`http://127.0.0.1:${port}/ca.crt`)).status, 404)

    // Direct-open via localhost succeeds with 302 + HttpOnly SameSite=Strict cookie
    const redirect = await fetch(opened.url, { redirect: 'manual' })
    assert.equal(redirect.status, 302)
    assert.equal(redirect.headers.get('location'), '/')
    const setCookies = redirect.headers.getSetCookie()
    const deviceCookieLine = setCookies.find(c => c.startsWith('deck_usb='))
    assert.ok(deviceCookieLine)
    assert.match(deviceCookieLine, /HttpOnly; SameSite=Strict/)
    const cookieHeader = deviceCookieLine.split(';')[0]

    // Reuse of same one-time token is strictly rejected (401)
    const replay = await fetch(opened.url, { redirect: 'manual' })
    assert.equal(replay.status, 401)
    assert.equal(replay.headers.getSetCookie().length, 0)

    // Authenticated bootstrap & state expose mode: 'browser'
    const bootRes = await fetch(`http://localhost:${port}/api/bootstrap`, { headers: { cookie: cookieHeader } })
    assert.equal(bootRes.status, 200)
    assert.deepEqual(await bootRes.json().then(d => ({ paired: d.paired, mode: d.mode })), { paired: true, mode: 'browser' })

    const stateRes = await fetch(`http://localhost:${port}/api/state`, { headers: { cookie: cookieHeader } })
    assert.equal(stateRes.status, 200)
    assert.equal((await stateRes.json()).mode, 'browser')
  } finally {
    await runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('one-time direct-open token enforces single-use, TTL expiry, loopback-only Host/channel and no duplicate devices', async () => {
  const dir = makeTempDir('deck-launch-')
  const mocked = stub([bot], [])
  const access = new Access(dir)
  const deck = new Deck(mocked.cli, dir, () => {}, undefined, undefined, new TelemetrySampler({ codexDirs: [], agyDirs: [] }))
  const web = new Web(deck, access, join(process.cwd(), 'dist'), undefined, 'browser')
  let origin = ''
  const usbServer = createServer((req, res) => void web.handle({ channel: 'usb', origin }, req, res))
  await new Promise<void>(resolve => usbServer.listen(0, '127.0.0.1', resolve))
  const port = (usbServer.address() as AddressInfo).port
  origin = `http://localhost:${port}`

  const lanServer = createServer((req, res) => void web.handle({ channel: 'lan', origin: `https://192.0.2.10:${port}` }, req, res))
  await new Promise<void>(resolve => lanServer.listen(0, '127.0.0.1', resolve))
  const lanPort = (lanServer.address() as AddressInfo).port

  try {
    // 1. Non-loopback Host header rejected with 403 and must NOT consume the token
    const issued = access.launchToken('Mac Chrome')
    const foreignHostStatus = await new Promise<number | undefined>((resolve, reject) =>
      get(`http://127.0.0.1:${port}/?pair=${issued.token}`, { headers: { Host: `evil.test:${port}` } }, res => {
        res.resume(); resolve(res.statusCode)
      }).on('error', reject))
    assert.equal(foreignHostStatus, 403)

    // 2. Cross-site navigation rejected with 403 and must NOT consume the token
    const crossSite = await fetch(`http://127.0.0.1:${port}/?pair=${issued.token}`, {
      redirect: 'manual',
      headers: { 'Sec-Fetch-Site': 'cross-site' }
    })
    assert.equal(crossSite.status, 403)

    // 3. LAN channel rejected with 403 and must NOT consume the token
    const lanAttempt = await new Promise<number | undefined>((resolve, reject) =>
      get(`http://127.0.0.1:${lanPort}/?pair=${issued.token}`, { headers: { Host: `192.0.2.10:${port}` } }, res => {
        res.resume(); resolve(res.statusCode)
      }).on('error', reject))
    assert.equal(lanAttempt, 403)

    // 4. Token is still valid for genuine loopback Host (127.0.0.1:<port>)
    const first = await fetch(`http://127.0.0.1:${port}/?pair=${issued.token}`, { redirect: 'manual' })
    assert.equal(first.status, 302)
    assert.equal(first.headers.get('location'), '/')
    const cookie = first.headers.getSetCookie().find(c => c.startsWith('deck_usb='))!
    assert.match(cookie, /HttpOnly; SameSite=Strict/)
    assert.equal(access.list().length, 1)
    assert.equal(access.list()[0].label, 'Mac Chrome')

    // 5. Second use of same token rejected even with valid cookie
    const second = await fetch(`http://127.0.0.1:${port}/?pair=${issued.token}`, {
      redirect: 'manual',
      headers: { cookie: cookie.split(';')[0] }
    })
    assert.equal(second.status, 401)

    // 6. Fresh token with already-paired browser cookie redirects cleanly without duplicating device
    const fresh = access.launchToken('Mac Chrome 2')
    const repeatOpen = await fetch(`http://localhost:${port}/?pair=${fresh.token}`, {
      redirect: 'manual',
      headers: { cookie: cookie.split(';')[0] }
    })
    assert.equal(repeatOpen.status, 302)
    assert.equal(repeatOpen.headers.get('location'), '/')
    assert.equal(access.list().length, 1)
    assert.equal((await fetch(`http://localhost:${port}/?pair=${fresh.token}`, { redirect: 'manual' })).status, 401)

    // 7. Expired token rejected with 401
    const shortLived = access.launchToken('Expiring', 15)
    await new Promise(r => setTimeout(r, 35))
    const expired = await fetch(`http://localhost:${port}/?pair=${shortLived.token}`, { redirect: 'manual' })
    assert.equal(expired.status, 401)
  } finally {
    usbServer.closeAllConnections()
    lanServer.closeAllConnections()
    await Promise.all([
      new Promise<void>(r => usbServer.close(() => r())),
      new Promise<void>(r => lanServer.close(() => r()))
    ])
    rmSync(dir, { recursive: true, force: true })
  }
})

test('adb mode preserves HTTPS LAN server, AdbKeepalive startup, and mode: adb exposure', async () => {
  const lan = Object.values(networkInterfaces()).flat().find(a => a?.family === 'IPv4' && !a.internal)?.address
  if (!lan) return
  const dir = makeTempDir('deck-rt-adb-')
  makeSelfSignedCerts(dir, lan)
  const usbPort = await freePort()
  const lanPort = await freePort()
  let keepaliveStartedWith: number | undefined
  let keepaliveStopped = false
  const mocked = stub([bot], [])
  const runtime = await startDeckServer({
    dir,
    argv: ['--mode', 'adb', '--port', String(usbPort), '--lan-port', String(lanPort)],
    env: { ORCA_DECK_LAN: lan },
    distDir: join(process.cwd(), 'dist'),
    orca: mocked.cli,
    createAdbKeepalive: opts => ({
      start() { keepaliveStartedWith = opts.usbPort },
      stop() { keepaliveStopped = true }
    }),
    log: () => {},
    startDeckLoop: false
  })
  try {
    assert.equal(runtime.mode, 'adb')
    assert.equal(runtime.httpsStarted, true)
    assert.equal(runtime.adbStarted, true)
    assert.equal(runtime.lanOrigin, `https://${lan}:${lanPort}`)
    assert.equal(keepaliveStartedWith, usbPort)

    const boot = await fetch(`http://localhost:${usbPort}/api/bootstrap`)
    assert.equal(boot.status, 200)
    const data = await boot.json()
    assert.equal(data.paired, false)
    assert.equal(data.mode, 'adb')
  } finally {
    await runtime.stop()
    assert.equal(keepaliveStopped, true)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('install-launchd.sh --dry-run and setup/manage CLIs support browser and adb modes cleanly', () => {
  const dir = makeTempDir('deck-scripts-')
  try {
    // 1. install-launchd.sh --mode browser --dry-run works without LAN IP or certs and leaves config.json untouched
    const browserDryRun = execFileSync('bash', [
      'scripts/install-launchd.sh', '--mode', 'browser', '--port', '3742', '--dry-run'
    ], {
      cwd: process.cwd(),
      env: { ...process.env, ORCA_DECK_DIR: dir, ORCA_DECK_LAN: '', ORCA_DECK_MODE: '' },
      encoding: 'utf8'
    })
    assert.match(browserDryRun, /<key>ORCA_DECK_MODE<\/key>\s*<string>browser<\/string>/)
    assert.match(browserDryRun, /<key>ORCA_DECK_USB_PORT<\/key>\s*<string>3742<\/string>/)
    assert.doesNotMatch(browserDryRun, /<key>ORCA_DECK_LAN<\/key>/)
    assert.doesNotMatch(browserDryRun, /<key>ORCA_DECK_ADB_PATH<\/key>/)
    assert.equal(existsSync(configFilePath(dir)), false)

    // 2. install-launchd.sh --mode adb --dry-run keeps LAN & adb mode
    const lan = Object.values(networkInterfaces()).flat().find(a => a?.family === 'IPv4' && !a.internal)?.address
    if (lan) {
      const adbDryRun = execFileSync('bash', [
        'scripts/install-launchd.sh', '--mode', 'adb', '--dry-run', lan
      ], {
        cwd: process.cwd(),
        env: { ...process.env, ORCA_DECK_DIR: dir, ORCA_DECK_MODE: '' },
        encoding: 'utf8'
      })
      assert.match(adbDryRun, /<key>ORCA_DECK_MODE<\/key>\s*<string>adb<\/string>/)
      assert.match(adbDryRun, new RegExp(`<key>ORCA_DECK_LAN</key>\\s*<string>${lan.replaceAll('.', '\\.')}</string>`))
    }

    // 3. Invalid mode fails cleanly
    assert.throws(() => execFileSync('bash', ['scripts/install-launchd.sh', '--mode', 'invalid', '--dry-run'], {
      cwd: process.cwd(),
      env: { ...process.env, ORCA_DECK_DIR: dir },
      stdio: 'pipe'
    }))

    // 4. Non-interactive setup persists config.json with 0600
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/setup.ts', '--mode', 'browser'], {
      cwd: process.cwd(),
      env: { ...process.env, ORCA_DECK_DIR: dir, ORCA_DECK_MODE: '' },
      stdio: 'pipe'
    })
    assert.equal(readDeckConfig(dir).mode, 'browser')
    assert.equal(statSync(configFilePath(dir)).mode & 0o777, 0o600)

    // 5. manage -- mode switches and inspects mode
    const switchOut = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/manage.ts', 'mode', 'adb'], {
      cwd: process.cwd(),
      env: { ...process.env, ORCA_DECK_DIR: dir, ORCA_DECK_MODE: '' },
      encoding: 'utf8'
    })
    assert.match(switchOut, /ADB 平板副屏模式 \(adb\)/)
    assert.equal(readDeckConfig(dir).mode, 'adb')
    assert.equal(statSync(configFilePath(dir)).mode & 0o777, 0o600)

    const inspectOut = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/manage.ts', 'mode'], {
      cwd: process.cwd(),
      env: { ...process.env, ORCA_DECK_DIR: dir, ORCA_DECK_MODE: '' },
      encoding: 'utf8'
    })
    assert.match(inspectOut, /当前生效模式：ADB 平板副屏模式 \(adb\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
