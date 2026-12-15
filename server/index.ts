import { chmodSync, mkdirSync, readFileSync, lstatSync, unlinkSync } from 'node:fs'
import { createServer as http } from 'node:http'
import { createServer as https } from 'node:https'
import { createConnection, createServer as ipc, isIPv4 } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { Access } from './access.ts'
import { AdbKeepalive } from './adb-keepalive.ts'
import { Orca } from './cli.ts'
import { Deck } from './deck.ts'
import { Web } from './http.ts'

process.umask(0o077)
const directory = resolve(process.env.ORCA_DECK_DIR ?? join(homedir(), '.config/orca-deck'))
const lan = process.env.ORCA_DECK_LAN ?? Object.values(networkInterfaces()).flat()
  .find(address => address?.family === 'IPv4' && !address.internal)?.address
const lanPort = Number(process.env.ORCA_DECK_LAN_PORT ?? 3721)
const usbPort = Number(process.env.ORCA_DECK_USB_PORT ?? 3722)
function validPort(port: number) { return Number.isInteger(port) && port > 1023 && port <= 65535 }
if (!lan || !isIPv4(lan) || !Object.values(networkInterfaces()).flat().some(address => address?.address === lan && !address.internal)
  || !validPort(lanPort) || !validPort(usbPort)) throw new Error('设置 ORCA_DECK_LAN 为当前 Mac 的局域网 IPv4，端口须合法')
mkdirSync(directory, { recursive: true, mode: 0o700 })
if (!lstatSync(directory).isDirectory() || (lstatSync(directory).mode & 0o077)) throw new Error('配置目录必须为私有目录（0700）')
const socket = join(directory, 'admin.sock')
const certs = join(directory, 'certs')
const ca = join(certs, 'ca.crt')
const tls = { key: readFileSync(join(certs, 'server.key')), cert: readFileSync(join(certs, 'server.crt')) }
readFileSync(ca)
if (Buffer.byteLength(socket) >= 100) throw new Error('管理套接字路径过长')
const admin = ipc(connection => {
  connection.setTimeout(5000, () => connection.destroy())
  let input = ''
  connection.on('error', () => {})
  connection.on('data', chunk => {
    input += chunk
    if (input.length > 256) return connection.destroy()
    if (!input.endsWith('\n')) return
    connection.pause()
    const command = input.trim()
    try {
      const response = command === 'pair' ? access.pairCode() : command === 'list' ? access.list()
        : /^revoke [\da-f-]{36}$/.test(command) ? { revoked: web.revoke(command.slice(7)) } : { error: '使用 pair / list / revoke <设备 ID>' }
      connection.end(JSON.stringify(response) + '\n')
    } catch { connection.end('{"error":"本地设备管理失败"}\n') }
  })
})
try {
  const old = lstatSync(socket)
  if (!old.isSocket()) throw new Error('管理套接字位置已被占用')
  await new Promise<void>((resolve, reject) => {
    const connection = createConnection(socket)
    connection.once('connect', () => { connection.destroy(); reject(new Error('Deck 已在运行')) })
    connection.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') resolve()
      else reject(error)
    })
  })
  unlinkSync(socket)
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}

const access = new Access(directory)
const deck = new Deck(new Orca(), directory, () => web.broadcast())
const web = new Web(deck, access, resolve('dist'), ca)
const lanEntry = { channel: 'lan', origin: `https://${lan}:${lanPort}` } as const
const usbEntry = { channel: 'usb', origin: `http://localhost:${usbPort}` } as const
const lanServer = https(tls, (req, res) => void web.handle(lanEntry, req, res))
const usbServer = http((req, res) => void web.handle(usbEntry, req, res))
await new Promise<void>((resolve, reject) => {
  admin.once('error', reject)
  admin.listen(socket, () => { chmodSync(socket, 0o600); resolve() })
})
try {
  await Promise.all([
    new Promise<void>((resolve, reject) => { lanServer.once('error', reject); lanServer.listen(lanPort, lan, resolve) }),
    new Promise<void>((resolve, reject) => { usbServer.once('error', reject); usbServer.listen(usbPort, '127.0.0.1', resolve) })
  ])
} catch {
  admin.close()
  lanServer.close()
  usbServer.close()
  throw new Error('Deck 监听失败，请检查地址和端口占用')
}
console.log(`ORCA DECK · ${lanEntry.origin} · USB ${usbEntry.origin} · 本机运行 npm run manage -- pair`)
const heartbeat = setInterval(() => web.heartbeat(), 10_000)
const adbKeepalive = new AdbKeepalive({ usbPort })
deck.start()
adbKeepalive.start()
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => {
  adbKeepalive.stop()
  deck.stop()
  clearInterval(heartbeat)
  for (const server of [lanServer, usbServer]) { server.close(); server.closeAllConnections() }
  admin.close()
})
