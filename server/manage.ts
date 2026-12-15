import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const arg = process.argv.slice(2).join(' ')
if (!/^(pair|list|revoke [\da-f-]{36})$/.test(arg)) throw new Error('npm run manage -- pair | list | revoke <设备 ID>')
const socket = createConnection(join(resolve(process.env.ORCA_DECK_DIR ?? join(homedir(), '.config/orca-deck')), 'admin.sock'))
socket.setEncoding('utf8')
socket.setTimeout(5000, () => socket.destroy(new Error('本地管理连接超时')))
socket.on('connect', () => socket.write(arg + '\n'))
socket.on('data', chunk => process.stdout.write(chunk))
socket.on('error', () => { console.error('无法连接本机 Deck 管理套接字'); process.exitCode = 1 })
