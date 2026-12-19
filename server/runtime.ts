import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { createServer as http, type Server as HttpServer } from 'node:http'
import { createServer as https, type Server as HttpsServer } from 'node:https'
import { createConnection, createServer as ipc, isIPv4, type AddressInfo } from 'node:net'
import { networkInterfaces } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { DeckMode } from '../shared/types.ts'
import { Access } from './access.ts'
import { AdbKeepalive } from './adb-keepalive.ts'
import { Orca } from './cli.ts'
import {
  defaultConfigDir,
  parseServerCliArgs,
  resolveDeckMode,
  resolveLanPort,
  resolveUsbPort,
  type ModeSource
} from './config.ts'
import { Deck } from './deck.ts'
import { ContextLensEngine } from './context-lens.ts'
import { checkDistFreshness, formatDistWarning, RUNTIME_DIST_SOURCE_ENTRIES } from './dist-check.ts'
import { Web } from './http.ts'
import { relayClient } from './relay-client.ts'
import { MicBridge } from './mic.ts'
import { SignalsEngine } from './signals.ts'

export type KeepaliveController = { start(): void; stop(): void }

export type StartDeckServerOptions = {
  argv?: readonly string[]
  env?: NodeJS.ProcessEnv
  dir?: string
  rootDir?: string
  distDir?: string
  orca?: Orca
  mic?: MicBridge
  signals?: SignalsEngine
  contextLens?: ContextLensEngine
  networkInterfacesFn?: typeof networkInterfaces
  createAdbKeepalive?: (opts: { usbPort: number }) => KeepaliveController
  log?: (line: string) => void
  startDeckLoop?: boolean
}

export type DeckServerHandle = {
  mode: DeckMode
  modeSource: ModeSource
  usbPort: number
  lanPort: number | null
  usbOrigin: string
  lanOrigin: string | null
  adminSocket: string
  httpsStarted: boolean
  adbStarted: boolean
  access: Access
  deck: Deck
  mic: MicBridge
  contextLens: ContextLensEngine
  web: Web
  stop: () => Promise<void>
}

export async function startDeckServer(options: StartDeckServerOptions = {}): Promise<DeckServerHandle> {
  const env = options.env ?? process.env
  const argv = options.argv ?? process.argv.slice(2)
  const directory = resolve(options.dir ?? defaultConfigDir(env))
  const distDir = resolve(options.distDir ?? 'dist')
  const log = options.log ?? console.log
  const getInterfaces = options.networkInterfacesFn ?? networkInterfaces

  const cli = parseServerCliArgs(argv)
  const { mode, source: modeSource } = resolveDeckMode({ cliMode: cli.mode, env, dir: directory })
  const usbPort = resolveUsbPort({ cliPort: cli.usbPort, env })

  let lan: string | undefined
  let lanPort: number | null = null
  let caPath: string | undefined
  let tls: { key: Buffer; cert: Buffer } | undefined

  if (mode === 'adb') {
    const interfaces = Object.values(getInterfaces()).flat().filter((address): address is NonNullable<typeof address> => Boolean(address))
    lan = env.ORCA_DECK_LAN?.trim() || interfaces.find(address => address.family === 'IPv4' && !address.internal)?.address
    lanPort = resolveLanPort({ cliPort: cli.lanPort, env })
    if (!lan || !isIPv4(lan) || !interfaces.some(address => address.address === lan && !address.internal)) {
      throw new Error('设置 ORCA_DECK_LAN 为当前 Mac 的局域网 IPv4，端口须合法')
    }
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const dirStat = lstatSync(directory)
  if (!dirStat.isDirectory() || (dirStat.mode & 0o077)) {
    throw new Error('配置目录必须为私有目录（0700）')
  }

  const socket = join(directory, 'admin.sock')
  if (Buffer.byteLength(socket) >= 100) throw new Error('管理套接字路径过长')

  if (mode === 'adb') {
    const certs = join(directory, 'certs')
    caPath = join(certs, 'ca.crt')
    tls = { key: readFileSync(join(certs, 'server.key')), cert: readFileSync(join(certs, 'server.crt')) }
    readFileSync(caPath)
  }

  try {
    const old = lstatSync(socket)
    if (!old.isSocket()) throw new Error('管理套接字位置已被占用')
    await new Promise<void>((resolveReady, rejectReady) => {
      const connection = createConnection(socket)
      connection.once('connect', () => { connection.destroy(); rejectReady(new Error('Deck 已在运行')) })
      connection.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ECONNREFUSED') resolveReady()
        else rejectReady(error)
      })
    })
    unlinkSync(socket)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const access = new Access(directory)
  let deck!: Deck
  const signals = options.signals ?? new SignalsEngine({
    configDir: directory,
    env,
    onChange: () => deck?.syncSignals()
  })
  deck = new Deck(
    options.orca ?? new Orca(),
    directory,
    kind => {
      if (kind === 'telemetry') web.broadcastTelemetry()
      else web.broadcast()
      if (kind !== 'lens') relay.broadcast(kind)
    },
    undefined,
    undefined,
    undefined,
    signals
  )
  deck.snapshot.mode = mode
  const contextLens = options.contextLens ?? new ContextLensEngine({
    configDir: directory,
    rootDir: options.rootDir ?? dirname(distDir),
    env,
    getCorpus: () => ({
      workItems: deck.snapshot.workItems ?? [],
      items: deck.snapshot.items,
      bots: deck.snapshot.bots,
      standalone: deck.snapshot.standalone,
      signals: deck.snapshot.signals?.items ?? [],
      knowledge: []
    }),
    onChange: next => deck.syncContextLens(next),
    log
  })
  deck.attachContextLens(contextLens)
  const mic = options.mic ?? new MicBridge({
    configDir: directory,
    rootDir: options.rootDir ?? dirname(distDir),
    env,
    onStatusChange: () => { web.broadcast(); relay.broadcast() },
    log
  })
  const web = new Web(deck, access, distDir, caPath, mode, mic)

  const relay = relayClient(directory, env, deck, web, access, mic)

  const lanEntry = mode === 'adb' && lan && lanPort !== null
    ? ({ channel: 'lan', origin: `https://${lan}:${lanPort}` } as const)
    : undefined
  const usbEntry = { channel: 'usb', origin: `http://localhost:${usbPort}` } as const

  const admin = ipc(connection => {
    connection.setTimeout(5000, () => connection.destroy())
    let input = ''
    connection.on('error', () => {})
    connection.on('data', async chunk => {
      input += chunk
      if (input.length > 512) return connection.destroy()
      if (!input.endsWith('\n')) return
      connection.pause()
      const command = input.trim()
      try {
        let response: unknown
        if (command.startsWith('relay ')) {
          response = await relay.admin(command)
        } else if (command === 'pair') {
          response = access.pairCode()
        } else if (command === 'list') {
          response = access.list()
        } else if (command === 'status') {
          response = {
            mode,
            modeSource,
            port: usbPort,
            origin: usbEntry.origin,
            lanOrigin: lanEntry?.origin ?? null,
            pid: process.pid
          }
        } else if (command === 'open' || command.startsWith('open ')) {
          const label = command.length > 5 ? command.slice(5).trim() : undefined
          const issued = access.launchToken(label)
          response = {
            token: issued.token,
            url: `${usbEntry.origin}/?pair=${issued.token}`,
            origin: usbEntry.origin,
            mode,
            port: usbPort,
            expiresAt: issued.expiresAt
          }
        } else if (/^revoke [\da-f-]{36}$/.test(command)) {
          response = access.hasRelay(command.slice(7)) ? await relay.admin('relay ' + command) : { revoked: web.revoke(command.slice(7)) }
        } else {
          response = { error: '使用 pair / open / list / status / revoke <设备 ID>' }
        }
        connection.end(JSON.stringify(response) + '\n')
      } catch {
        connection.end('{"error":"本地设备管理失败"}\n')
      }
    })
  })

  const lanServer: HttpsServer | undefined = lanEntry && tls
    ? https(tls, (req, res) => void web.handle(lanEntry, req, res))
    : undefined
  const usbServer: HttpServer = http((req, res) => void web.handle(usbEntry, req, res))
  if (lanServer && lanEntry) {
    lanServer.on('upgrade', (req, socket, head) => web.handleUpgrade(lanEntry, req, socket, head))
  }
  usbServer.on('upgrade', (req, socket, head) => web.handleUpgrade(usbEntry, req, socket, head))

  await new Promise<void>((resolveReady, rejectReady) => {
    admin.once('error', rejectReady)
    admin.listen(socket, () => { chmodSync(socket, 0o600); resolveReady() })
  })

  try {
    const listens: Promise<void>[] = [
      new Promise<void>((resolveReady, rejectReady) => {
        usbServer.once('error', rejectReady)
        usbServer.listen(usbPort, '127.0.0.1', resolveReady)
      })
    ]
    if (lanServer && lan && lanPort !== null) {
      listens.push(new Promise<void>((resolveReady, rejectReady) => {
        lanServer.once('error', rejectReady)
        lanServer.listen(lanPort!, lan!, resolveReady)
      }))
    }
    await Promise.all(listens)
  } catch {
    admin.close()
    lanServer?.close()
    usbServer.close()
    throw new Error('Deck 监听失败，请检查地址和端口占用')
  }

  const boundUsbPort = (usbServer.address() as AddressInfo | null)?.port ?? usbPort
  const distCheck = checkDistFreshness({
    rootDir: options.rootDir ?? dirname(distDir),
    distDir,
    sources: RUNTIME_DIST_SOURCE_ENTRIES
  })
  const distWarn = formatDistWarning(distCheck, 'runtime')
  if (distWarn) log(distWarn)
  if (mode === 'browser') {
    log(`ORCA DECK · 模式: 本机浏览器 (browser) · ${usbEntry.origin} · 本机运行 npm run open 一键直开（或 npm run manage -- pair）`)
  } else {
    log(`ORCA DECK · ${lanEntry!.origin} · USB ${usbEntry.origin} · 本机运行 npm run manage -- pair`)
  }

  relay.start()
  const heartbeat = setInterval(() => web.heartbeat(), 10_000)
  let adbKeepalive: KeepaliveController | undefined
  if (options.startDeckLoop !== false) {
    deck.start()
    mic.start()
  }
  if (mode === 'adb') {
    const makeKeepalive = options.createAdbKeepalive ?? (opts => new AdbKeepalive(opts))
    adbKeepalive = makeKeepalive({ usbPort: boundUsbPort })
    adbKeepalive.start()
  }

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    adbKeepalive?.stop()
    relay.stop()
    deck.stop()
    clearInterval(heartbeat)
    await contextLens.stop()
    await mic.stop()
    const closes: Promise<void>[] = []
    for (const server of [lanServer, usbServer]) {
      if (!server) continue
      closes.push(new Promise<void>(resolveClose => server.close(() => resolveClose())))
      server.closeAllConnections()
    }
    closes.push(new Promise<void>(resolveClose => admin.close(() => resolveClose())))
    await Promise.all(closes)
  }

  return {
    mode,
    modeSource,
    usbPort: boundUsbPort,
    lanPort,
    usbOrigin: usbEntry.origin,
    lanOrigin: lanEntry?.origin ?? null,
    adminSocket: socket,
    httpsStarted: Boolean(lanServer),
    adbStarted: Boolean(adbKeepalive),
    access,
    deck,
    mic,
    contextLens,
    web,
    stop
  }
}
