import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AdbKeepalive,
  hasReverseMapping,
  parseAdbServerPortsFromPs,
  parsePhysicalDevices,
  probeAdbBinary,
  resolveAdbBinary,
  type CommandResult
} from '../server/adb-keepalive.ts'

test('resolveAdbBinary prefers ORCA_DECK_ADB_PATH / ORCA_DECK_ADB_BIN, then PATH, ANDROID_HOME, ANDROID_SDK_ROOT, and fallbacks', () => {
  const available = new Set([
    '/override/path/adb',
    '/custom/bin/adb',
    '/opt/homebrew/bin/adb',
    '/sdk/home/platform-tools/adb',
    '/sdk/root/platform-tools/adb',
    '/Users/demo/Library/Android/sdk/platform-tools/adb',
    '/Users/demo/Android/Sdk/platform-tools/adb'
  ])
  const exists = (p: string) => available.has(p)

  assert.equal(
    resolveAdbBinary({ ORCA_DECK_ADB_PATH: '/override/path/adb', ORCA_DECK_ADB_BIN: '/custom/bin/adb', PATH: '/opt/homebrew/bin' }, '/Users/demo', exists),
    '/override/path/adb'
  )
  assert.equal(
    resolveAdbBinary({ ORCA_DECK_ADB_BIN: '/custom/bin/adb', PATH: '/opt/homebrew/bin' }, '/Users/demo', exists),
    '/custom/bin/adb'
  )
  assert.equal(
    resolveAdbBinary({ ORCA_DECK_ADB_PATH: '/missing/adb', PATH: '/opt/homebrew/bin' }, '/Users/demo', exists),
    null
  )
  assert.equal(
    resolveAdbBinary({ PATH: '/usr/bin:/opt/homebrew/bin' }, '/Users/demo', exists),
    '/opt/homebrew/bin/adb'
  )
  assert.equal(
    resolveAdbBinary({ PATH: '/usr/bin', ANDROID_HOME: '/sdk/home', ANDROID_SDK_ROOT: '/sdk/root' }, '/Users/demo', exists),
    '/sdk/home/platform-tools/adb'
  )
  assert.equal(
    resolveAdbBinary({ PATH: '/usr/bin', ANDROID_SDK_ROOT: '/sdk/root' }, '/Users/demo', exists),
    '/sdk/root/platform-tools/adb'
  )
  assert.equal(
    resolveAdbBinary({ PATH: '/usr/bin:/bin' }, '/Users/demo', exists),
    '/Users/demo/Library/Android/sdk/platform-tools/adb'
  )
  assert.equal(
    resolveAdbBinary({ PATH: '/usr/bin:/bin' }, '/Users/demo', p => p === '/Users/demo/Android/Sdk/platform-tools/adb'),
    '/Users/demo/Android/Sdk/platform-tools/adb'
  )
  assert.equal(
    resolveAdbBinary({ PATH: '/usr/bin:/bin' }, '/Users/nobody', () => false),
    null
  )
})

test('probeAdbBinary distinguishes non-ENOENT access errors from missing binaries and still checks remaining fallbacks', () => {
  const errOnly = probeAdbBinary(
    { PATH: '/mnt/ext/bin:/usr/bin' },
    '/Users/demo',
    p => (p === '/mnt/ext/bin/adb' ? 'EIO' : 'missing')
  )
  assert.deepEqual(errOnly, { status: 'error', path: '/mnt/ext/bin/adb', code: 'EIO' })

  const fallbackAfterError = probeAdbBinary(
    { PATH: '/mnt/ext/bin:/usr/bin' },
    '/Users/demo',
    p => {
      if (p === '/mnt/ext/bin/adb') return 'EIO'
      if (p === '/opt/homebrew/bin/adb') return 'ok'
      return 'missing'
    }
  )
  assert.deepEqual(fallbackAfterError, { status: 'found', path: '/opt/homebrew/bin/adb' })
})

test('parseAdbServerPortsFromPs extracts ports only from running adb server processes', () => {
  const ps = [
    'adb -L tcp:5480 fork-server server --reply-fd 4',
    '/Users/demo/Library/Android/sdk/platform-tools/adb -L tcp:localhost:5037 fork-server server --reply-fd 5',
    '/Users/demo user/Library/Android/sdk/platform-tools/adb -L tcp:[::1]:5481 fork-server server',
    'adb -P 5555 nodaemon server',
    'adb fork-server server',
    'grep adb -L tcp:9999 fork-server server',
    '/bin/zsh -c /usr/bin/adb -L tcp:8888 fork-server server',
    '/bin/zsh -c adb devices'
  ].join('\n')
  assert.deepEqual(parseAdbServerPortsFromPs(ps), [5480, 5037, 5481, 5555])
})

test('parsePhysicalDevices filters out emulators, offline/unauthorized devices, and honors serial filter', () => {
  const devices = [
    'List of devices attached',
    '* daemon started successfully',
    'DEMO-TABLET-001         device usb:2-2.2 product:DEMO_TAB model:DEMO_TAB transport_id:5',
    'emulator-5554          device product:sdk_gphone64_arm64 transport_id:1',
    'OFFLINE01              offline usb:1-1',
    'UNAUTH02               unauthorized usb:1-2',
    'DEMO-TABLET-002         device usb:2-2.3 transport_id:6',
    '--bad-flag             device usb:1-3'
  ].join('\n')

  assert.deepEqual(parsePhysicalDevices(devices), ['DEMO-TABLET-001', 'DEMO-TABLET-002'])
  assert.deepEqual(parsePhysicalDevices(devices, 'DEMO-TABLET-001'), ['DEMO-TABLET-001'])
  assert.deepEqual(parsePhysicalDevices(devices, 'emulator-5554'), [])
})

test('hasReverseMapping detects exact tcp:<port> -> tcp:<port> mappings', () => {
  assert.equal(hasReverseMapping('UsbFfs tcp:3722 tcp:3722\n', 3722), true)
  assert.equal(hasReverseMapping('host-1 tcp:3722 tcp:9999\n', 3722), false)
  assert.equal(hasReverseMapping('UsbFfs tcp:8080 tcp:8080\n', 3722), false)
  assert.equal(hasReverseMapping('', 3722), false)
})

test('AdbKeepalive reuses existing active adb server without start-server, restores missing reverse, and avoids log spam', async () => {
  const calls: string[][] = []
  const logs: string[] = []
  let reversed = false

  const keepalive = new AdbKeepalive({
    usbPort: 3722,
    env: { PATH: '/usr/bin' },
    home: '/Users/demo',
    exists: p => p === '/Users/demo/Library/Android/sdk/platform-tools/adb',
    probePort: async port => port === 5480,
    log: msg => logs.push(msg),
    exec: async (file, args): Promise<CommandResult> => {
      calls.push([file, ...args])
      if (file === '/bin/ps') {
        return { code: 0, stdout: 'adb -L tcp:5480 fork-server server --reply-fd 4\n', stderr: '' }
      }
      if (args.includes('devices')) {
        return {
          code: 0,
          stdout: [
            'List of devices attached',
            'DEMO-TABLET-001         device usb:2-2.2',
            'emulator-5554          device product:emu'
          ].join('\n'),
          stderr: ''
        }
      }
      if (args.includes('--list')) {
        return { code: 0, stdout: reversed ? 'UsbFfs tcp:3722 tcp:3722\n' : '', stderr: '' }
      }
      if (args.includes('reverse') && args.includes('tcp:3722')) {
        reversed = true
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  // First tick: missing reverse -> auto-creates it, skips emulator-5554, never calls start-server/kill-server
  await keepalive.tick()
  assert.equal(reversed, true)
  assert.equal(calls.some(c => c.includes('start-server') || c.includes('kill-server')), false)
  assert.equal(calls.some(c => c.includes('emulator-5554')), false)
  assert.equal(calls.filter(c => c.includes('reverse') && !c.includes('--list')).length, 1)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /已自动建立.*DEMO-TABLET-001.*5480/)

  // Second tick: reverse already exists -> skips reverse add and stays silent
  await keepalive.tick()
  assert.equal(calls.filter(c => c.includes('reverse') && !c.includes('--list')).length, 1)
  assert.equal(logs.length, 1)

  // Simulate reverse lost (e.g. USB reconnect / manual remove) -> restores & logs recovery
  reversed = false
  await keepalive.tick()
  assert.equal(reversed, true)
  assert.equal(calls.filter(c => c.includes('reverse') && !c.includes('--list')).length, 2)
  assert.equal(logs.length, 2)
  assert.match(logs[1], /已自动恢复.*DEMO-TABLET-001.*5480/)
})

test('AdbKeepalive auto-starts default port 5037 when 0 adb servers are active and rebuilds reverse', async () => {
  const calls: string[][] = []
  const logs: string[] = []
  let serverPort: number | null = null
  let reversed = false

  const keepalive = new AdbKeepalive({
    usbPort: 3722,
    env: { PATH: '/usr/bin' },
    home: '/Users/demo',
    exists: p => p === '/Users/demo/Library/Android/sdk/platform-tools/adb',
    probePort: async port => serverPort === port,
    log: msg => logs.push(msg),
    exec: async (file, args): Promise<CommandResult> => {
      calls.push([file, ...args])
      if (file === '/bin/ps') {
        return {
          code: 0,
          stdout: serverPort ? `adb -L tcp:${serverPort} fork-server server --reply-fd 4\n` : '',
          stderr: ''
        }
      }
      if (args.includes('start-server')) {
        serverPort = Number(args[1])
        return { code: 0, stdout: '* daemon started successfully\n', stderr: '' }
      }
      if (args.includes('devices')) {
        return { code: 0, stdout: 'List of devices attached\nDEMO-TABLET-001 device usb:2-2.2\n', stderr: '' }
      }
      if (args.includes('--list')) {
        return { code: 0, stdout: reversed ? 'UsbFfs tcp:3722 tcp:3722\n' : '', stderr: '' }
      }
      if (args.includes('reverse') && args.includes('tcp:3722')) {
        reversed = true
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  await keepalive.tick()
  assert.equal(serverPort, 5037)
  assert.equal(reversed, true)
  const startCalls = calls.filter(c => c.includes('start-server'))
  assert.equal(startCalls.length, 1)
  assert.deepEqual(startCalls[0].slice(1), ['-P', '5037', 'start-server'])
  assert.equal(logs.length, 2)
  assert.match(logs[0], /自动拉起.*adb-port=5037/)
  assert.match(logs[1], /已自动建立.*DEMO-TABLET-001.*5037/)

  // Next tick sees server active -> read-only reuse, no second start-server, no extra logs
  await keepalive.tick()
  assert.equal(calls.filter(c => c.includes('start-server')).length, 1)
  assert.equal(logs.length, 2)
})

test('AdbKeepalive remembers previously reused external adb port (5480) and re-launches it after unexpected exit', async () => {
  const calls: string[][] = []
  const logs: string[] = []
  let serverPort: number | null = 5480
  let reversed = true

  const keepalive = new AdbKeepalive({
    usbPort: 3722,
    env: { PATH: '/usr/bin' },
    home: '/Users/demo',
    exists: p => p === '/Users/demo/Library/Android/sdk/platform-tools/adb',
    probePort: async port => serverPort === port,
    log: msg => logs.push(msg),
    exec: async (file, args): Promise<CommandResult> => {
      calls.push([file, ...args])
      if (file === '/bin/ps') {
        return {
          code: 0,
          stdout: serverPort ? `adb -L tcp:${serverPort} fork-server server --reply-fd 4\n` : '',
          stderr: ''
        }
      }
      if (args.includes('start-server')) {
        serverPort = Number(args[1])
        return { code: 0, stdout: '* daemon started successfully\n', stderr: '' }
      }
      if (args.includes('devices')) {
        return { code: 0, stdout: 'List of devices attached\nDEMO-TABLET-001 device usb:2-2.2\n', stderr: '' }
      }
      if (args.includes('--list')) {
        return { code: 0, stdout: reversed ? 'UsbFfs tcp:3722 tcp:3722\n' : '', stderr: '' }
      }
      if (args.includes('reverse') && args.includes('tcp:3722')) {
        reversed = true
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  // Tick 1: reuse external 5480 (no start-server)
  await keepalive.tick()
  assert.equal(calls.filter(c => c.includes('start-server')).length, 0)
  assert.match(logs[0], /已就绪.*5480/)

  // Simulate external adb exiting and losing reverse mapping
  serverPort = null
  reversed = false

  // Tick 2: auto-starts remembered port 5480 and immediately restores reverse
  await keepalive.tick()
  const startCalls = calls.filter(c => c.includes('start-server'))
  assert.equal(startCalls.length, 1)
  assert.deepEqual(startCalls[0].slice(1), ['-P', '5480', 'start-server'])
  assert.equal(serverPort, 5480)
  assert.equal(reversed, true)
  assert.match(logs[1], /自动拉起.*adb-port=5480/)
  assert.match(logs[2], /已自动恢复.*DEMO-TABLET-001.*5480/)
})

test('AdbKeepalive honors explicit ORCA_DECK_ADB_PORT: reuses when listening, skips on conflict, auto-starts when 0 servers exist', async () => {
  const queriedPorts: string[] = []
  const explicitListening = new AdbKeepalive({
    env: { ORCA_DECK_ADB_PORT: '5480', ORCA_DECK_ADB_SERIAL: 'DEMO-TABLET-001' },
    home: '/Users/demo',
    exists: p => p.endsWith('/adb'),
    probePort: async port => port === 5480,
    log: () => {},
    exec: async (file, args): Promise<CommandResult> => {
      if (file.endsWith('/adb') && args[0] === '-P') queriedPorts.push(args[1])
      if (args.includes('devices')) return { code: 0, stdout: 'List of devices attached\nDEMO-TABLET-001 device\nDEMO-TABLET-003 device\n', stderr: '' }
      if (args.includes('--list')) return { code: 0, stdout: 'UsbFfs tcp:3722 tcp:3722\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
  })
  await explicitListening.tick()
  assert.deepEqual(queriedPorts, ['5480', '5480'])

  // When explicit port is NOT listening but another adb server IS running on 5480, do not spawn a competing daemon
  const conflicting: string[][] = []
  const explicitConflict = new AdbKeepalive({
    env: { ORCA_DECK_ADB_PORT: '5037' },
    home: '/Users/demo',
    exists: p => p.endsWith('/adb'),
    probePort: async () => false,
    log: () => {},
    exec: async (file, args): Promise<CommandResult> => {
      if (file === '/bin/ps') return { code: 0, stdout: 'adb -L tcp:5480 fork-server server --reply-fd 4\n', stderr: '' }
      conflicting.push([file, ...args])
      return { code: 0, stdout: '', stderr: '' }
    }
  })
  await explicitConflict.tick()
  assert.equal(conflicting.length, 0)

  // When explicit port is NOT listening and 0 adb servers exist, auto-start explicit port
  let startedPort: number | null = null
  const explicitAutoStart = new AdbKeepalive({
    env: { ORCA_DECK_ADB_PORT: '5555' },
    home: '/Users/demo',
    exists: p => p.endsWith('/adb'),
    probePort: async port => startedPort === port,
    log: () => {},
    exec: async (file, args): Promise<CommandResult> => {
      if (file === '/bin/ps') return { code: 0, stdout: '', stderr: '' }
      if (args.includes('start-server')) {
        startedPort = Number(args[1])
        return { code: 0, stdout: '', stderr: '' }
      }
      if (args.includes('devices')) return { code: 0, stdout: 'List of devices attached\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
  })
  await explicitAutoStart.tick()
  assert.equal(startedPort, 5555)
})

test('AdbKeepalive double-checks before start-server and never auto-starts when /bin/ps fails', async () => {
  // Race: first ps shows 0 servers, second ps (double-check) shows external 5480 appeared -> must NOT call start-server
  let psCount = 0
  const raceCalls: string[][] = []
  const raceKeepalive = new AdbKeepalive({
    env: { PATH: '/usr/bin' },
    home: '/Users/demo',
    exists: p => p.endsWith('/adb'),
    probePort: async port => psCount >= 2 && port === 5480,
    log: () => {},
    exec: async (file, args): Promise<CommandResult> => {
      raceCalls.push([file, ...args])
      if (file === '/bin/ps') {
        psCount += 1
        return {
          code: 0,
          stdout: psCount >= 2 ? 'adb -L tcp:5480 fork-server server --reply-fd 4\n' : '',
          stderr: ''
        }
      }
      if (args.includes('devices')) return { code: 0, stdout: 'List of devices attached\nDEMO-TABLET-001 device\n', stderr: '' }
      if (args.includes('--list')) return { code: 0, stdout: 'UsbFfs tcp:3722 tcp:3722\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
  })
  await raceKeepalive.tick()
  assert.equal(psCount, 2)
  assert.equal(raceCalls.some(c => c.includes('start-server')), false)
  assert.equal(raceCalls.some(c => c.includes('devices') && c.includes('5480')), true)

  // /bin/ps failure: must neither auto-start nor misreport missing adb binary
  const psFailLogs: string[] = []
  const psFailAdbCalls: string[][] = []
  const psFailKeepalive = new AdbKeepalive({
    env: { PATH: '/usr/bin' },
    home: '/Users/demo',
    exists: p => p.endsWith('/adb'),
    probePort: async () => false,
    log: msg => psFailLogs.push(msg),
    exec: async (file, args): Promise<CommandResult> => {
      if (file === '/bin/ps') return { code: null, stdout: '', stderr: 'ps timeout' }
      psFailAdbCalls.push([file, ...args])
      return { code: 0, stdout: '', stderr: '' }
    }
  })
  await psFailKeepalive.tick()
  await psFailKeepalive.tick()
  assert.equal(psFailAdbCalls.length, 0)
  assert.equal(psFailLogs.length, 1)
  assert.doesNotMatch(psFailLogs[0], /未找到 adb/)
  assert.match(psFailLogs[0], /进程巡检失败/)
})

test('AdbKeepalive never misreports non-ENOENT probe errors or transient volume unavailability as missing adb binary', async () => {
  // Case 1: non-ENOENT access error (e.g. EIO/EACCES)
  const ioLogs: string[] = []
  let probeState: 'ok' | 'missing' | string = 'EIO'
  const ioKeepalive = new AdbKeepalive({
    env: { PATH: '/usr/bin' },
    home: '/Users/demo',
    checkExecutable: p => (p === '/Users/demo/Library/Android/sdk/platform-tools/adb' ? probeState : 'missing'),
    probePort: async port => port === 5480,
    log: msg => ioLogs.push(msg),
    exec: async (file, args): Promise<CommandResult> => {
      if (file === '/bin/ps') return { code: 0, stdout: 'adb -L tcp:5480 fork-server server\n', stderr: '' }
      if (args.includes('devices')) return { code: 0, stdout: 'List of devices attached\nDEMO-TABLET-001 device\n', stderr: '' }
      if (args.includes('--list')) return { code: 0, stdout: 'UsbFfs tcp:3722 tcp:3722\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
  })
  await ioKeepalive.tick()
  await ioKeepalive.tick()
  assert.equal(ioLogs.length, 1)
  assert.doesNotMatch(ioLogs[0], /未找到 adb/)
  assert.match(ioLogs[0], /探测失败.*EIO/)

  // Recovers once error clears
  probeState = 'ok'
  await ioKeepalive.tick()
  assert.equal(ioLogs.length, 2)
  assert.match(ioLogs[1], /已就绪.*DEMO-TABLET-001/)

  // Case 2: Previously resolved symlink/external-volume adb temporarily becomes ENOENT -> warns transient, never "未找到 adb"
  const transientLogs: string[] = []
  let volumeMounted = true
  let serverPort: number | null = 5480
  let reversed = true
  const transientKeepalive = new AdbKeepalive({
    env: { PATH: '/usr/bin' },
    home: '/Users/demo',
    checkExecutable: p => (volumeMounted && p === '/Users/demo/Library/Android/sdk/platform-tools/adb' ? 'ok' : 'missing'),
    probePort: async port => serverPort === port,
    log: msg => transientLogs.push(msg),
    exec: async (file, args): Promise<CommandResult> => {
      if (file === '/bin/ps') return { code: 0, stdout: serverPort ? `adb -L tcp:${serverPort} fork-server server\n` : '', stderr: '' }
      if (args.includes('start-server')) {
        serverPort = Number(args[1])
        return { code: 0, stdout: '', stderr: '' }
      }
      if (args.includes('devices')) return { code: 0, stdout: 'List of devices attached\nDEMO-TABLET-001 device\n', stderr: '' }
      if (args.includes('--list')) return { code: 0, stdout: reversed ? 'UsbFfs tcp:3722 tcp:3722\n' : '', stderr: '' }
      if (args.includes('reverse') && args.includes('tcp:3722')) {
        reversed = true
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
  })

  await transientKeepalive.tick()
  assert.match(transientLogs[0], /已就绪.*5480/)

  // External volume disconnects briefly + adb exits
  volumeMounted = false
  serverPort = null
  reversed = false
  await transientKeepalive.tick()
  await transientKeepalive.tick()
  assert.equal(transientLogs.length, 2)
  assert.doesNotMatch(transientLogs[1], /未找到 adb/)
  assert.match(transientLogs[1], /暂时不可访问/)

  // External volume remounts -> remembers 5480, auto-starts 5480, and restores reverse
  volumeMounted = true
  await transientKeepalive.tick()
  assert.equal(serverPort, 5480)
  assert.equal(reversed, true)
  assert.match(transientLogs[2], /自动拉起.*adb-port=5480/)
  assert.match(transientLogs[3], /已自动恢复.*DEMO-TABLET-001.*5480/)

  // Case 3: Truly missing adb (never found) degrades cleanly with a single log
  const missingLogs: string[] = []
  const noBinary = new AdbKeepalive({
    env: { PATH: '/usr/bin' },
    home: '/Users/demo',
    exists: () => false,
    probePort: async () => true,
    log: msg => missingLogs.push(msg),
    exec: async () => {
      assert.fail('should not invoke exec when adb binary is missing')
    }
  })
  await noBinary.tick()
  await noBinary.tick()
  assert.equal(missingLogs.length, 1)
  assert.match(missingLogs[0], /未找到 adb 可执行文件/)
})

test('AdbKeepalive enforces concurrency lock and exponential backoff on start-server failures without log spam', async () => {
  let clock = 1_000_000
  const logs: string[] = []
  let startAttempts = 0
  let shouldSucceed = false
  let serverPort: number | null = null
  let releaseStart!: () => void
  const firstStartPending = new Promise<void>(resolve => {
    releaseStart = resolve
  })

  const keepalive = new AdbKeepalive({
    env: { PATH: '/usr/bin' },
    home: '/Users/demo',
    exists: p => p.endsWith('/adb'),
    probePort: async port => serverPort === port,
    startRetryBaseMs: 30_000,
    startRetryMaxMs: 120_000,
    now: () => clock,
    log: msg => logs.push(msg),
    exec: async (file, args): Promise<CommandResult> => {
      if (file === '/bin/ps') {
        return { code: 0, stdout: serverPort ? `adb -L tcp:${serverPort} fork-server server\n` : '', stderr: '' }
      }
      if (args.includes('start-server')) {
        startAttempts += 1
        if (startAttempts === 1) await firstStartPending
        if (!shouldSucceed) return { code: 1, stdout: '', stderr: 'daemon failed to bind' }
        serverPort = Number(args[1])
        return { code: 0, stdout: '', stderr: '' }
      }
      if (args.includes('devices')) return { code: 0, stdout: 'List of devices attached\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
  })

  // Launch two concurrent ticks while start-server is in flight -> concurrency lock allows only 1 attempt
  const t1 = keepalive.tick()
  const t2 = keepalive.tick()
  await new Promise(resolve => setTimeout(resolve, 10))
  releaseStart()
  await Promise.all([t1, t2])
  assert.equal(startAttempts, 1)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /自动拉起 adb server 失败.*30s 后重试/)

  // Within 30s backoff window (e.g. +10s, +20s) -> skipped silently without new start-server attempts
  clock += 10_000
  await keepalive.tick()
  clock += 10_000
  await keepalive.tick()
  assert.equal(startAttempts, 1)
  assert.equal(logs.length, 1)

  // At +30s -> retries once, fails again -> backs off to 60s, deduplicated log does not spam same error
  clock += 10_000
  await keepalive.tick()
  assert.equal(startAttempts, 2)
  assert.equal(logs.length, 1)

  // At +30s (only half of 60s backoff) -> still throttled
  clock += 30_000
  await keepalive.tick()
  assert.equal(startAttempts, 2)

  // At +60s -> retries and succeeds -> resets backoff and logs auto-start
  clock += 30_000
  shouldSucceed = true
  await keepalive.tick()
  assert.equal(startAttempts, 3)
  assert.equal(serverPort, 5037)
  assert.equal(logs.length, 2)
  assert.match(logs[1], /自动拉起.*adb-port=5037/)
})
