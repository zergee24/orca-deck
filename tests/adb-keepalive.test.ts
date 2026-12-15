import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AdbKeepalive,
  hasReverseMapping,
  parseAdbServerPortsFromPs,
  parsePhysicalDevices,
  resolveAdbBinary,
  type CommandResult
} from '../server/adb-keepalive.ts'

test('resolveAdbBinary prefers ORCA_DECK_ADB_BIN, then PATH, then Android SDK fallback', () => {
  const available = new Set(['/custom/adb', '/opt/homebrew/bin/adb', '/Users/demo/Library/Android/sdk/platform-tools/adb'])
  const exists = (p: string) => available.has(p)

  assert.equal(
    resolveAdbBinary({ ORCA_DECK_ADB_BIN: '/custom/adb', PATH: '/opt/homebrew/bin' }, '/Users/demo', exists),
    '/custom/adb'
  )
  assert.equal(
    resolveAdbBinary({ ORCA_DECK_ADB_BIN: '/missing/adb', PATH: '/opt/homebrew/bin' }, '/Users/demo', exists),
    null
  )
  assert.equal(
    resolveAdbBinary({ PATH: '/usr/bin:/opt/homebrew/bin' }, '/Users/demo', exists),
    '/opt/homebrew/bin/adb'
  )
  assert.equal(
    resolveAdbBinary({ PATH: '/usr/bin:/bin' }, '/Users/demo', exists),
    '/Users/demo/Library/Android/sdk/platform-tools/adb'
  )
  assert.equal(
    resolveAdbBinary({ PATH: '/usr/bin:/bin' }, '/Users/nobody', () => false),
    null
  )
})

test('parseAdbServerPortsFromPs extracts ports only from running adb server processes', () => {
  const ps = [
    'adb -L tcp:5480 fork-server server --reply-fd 4',
    '/Users/demo/Library/Android/sdk/platform-tools/adb -L tcp:localhost:5037 fork-server server --reply-fd 5',
    'adb -P 5555 nodaemon server',
    'adb fork-server server',
    'grep adb -L tcp:9999 fork-server server',
    '/bin/zsh -c adb devices'
  ].join('\n')
  assert.deepEqual(parseAdbServerPortsFromPs(ps), [5480, 5037, 5555])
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

test('AdbKeepalive restores missing reverse, skips when already present, and avoids log spam', async () => {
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

  // First tick: missing reverse -> auto-creates it and skips emulator-5554
  await keepalive.tick()
  assert.equal(reversed, true)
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

test('AdbKeepalive never spawns a new adb daemon when no server is listening and degrades silently without adb', async () => {
  const adbCalls: string[][] = []
  const logs: string[] = []

  const noServer = new AdbKeepalive({
    env: { PATH: '/usr/bin' },
    home: '/Users/demo',
    exists: p => p.endsWith('/adb'),
    probePort: async () => false,
    log: msg => logs.push(msg),
    exec: async (file, args): Promise<CommandResult> => {
      if (file !== '/bin/ps') adbCalls.push([file, ...args])
      return { code: 0, stdout: '', stderr: '' }
    }
  })
  await noServer.tick()
  assert.equal(adbCalls.length, 0)
  assert.equal(logs.length, 0)

  const noBinary = new AdbKeepalive({
    env: { PATH: '/usr/bin' },
    home: '/Users/demo',
    exists: () => false,
    probePort: async () => true,
    log: msg => logs.push(msg),
    exec: async () => {
      assert.fail('should not invoke exec when adb binary is missing')
    }
  })
  await noBinary.tick()
  await noBinary.tick()
  assert.equal(logs.length, 1)
  assert.match(logs[0], /未找到 adb/)
})

test('AdbKeepalive honors explicit ORCA_DECK_ADB_PORT and skips conflicting port if another adb server owns USB', async () => {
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
})
