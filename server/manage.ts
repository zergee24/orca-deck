import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { createConnection } from 'node:net'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  configFilePath,
  defaultConfigDir,
  modeLabel,
  parseDeckMode,
  readDeckConfig,
  resolveDeckMode,
  saveDeckConfig
} from './config.ts'

const CHROMIUM_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
]

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function detectChromiumBrowser(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const custom = env.ORCA_DECK_BROWSER_BIN?.trim()
  if (custom && isExecutable(custom)) return custom
  return CHROMIUM_CANDIDATES.find(isExecutable)
}

export function sendAdminCommand(dir: string, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(join(dir, 'admin.sock'))
    let output = ''
    socket.setEncoding('utf8')
    socket.setTimeout(5000, () => socket.destroy(new Error('本地管理连接超时')))
    socket.on('connect', () => socket.write(command + '\n'))
    socket.on('data', chunk => { output += chunk })
    socket.on('end', () => resolve(output))
    socket.on('error', reject)
  })
}

export type OpenCliOptions = {
  appMode: 'auto' | 'force' | 'off'
  printOnly: boolean
  label?: string
}

export function parseOpenArgs(args: readonly string[]): OpenCliOptions {
  let appMode: OpenCliOptions['appMode'] = 'auto'
  let printOnly = false
  let label: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--app') {
      appMode = 'force'
    } else if (arg === '--no-app') {
      appMode = 'off'
    } else if (arg === '--print-only') {
      printOnly = true
    } else if (arg === '--label') {
      const value = args[++i]
      if (!value) throw new Error('--label 缺少设备名称')
      label = value
    } else if (arg.startsWith('--label=')) {
      label = arg.slice('--label='.length)
    } else {
      throw new Error(`未知 open 参数：${arg}（可用 --app | --no-app | --print-only | --label <名称>）`)
    }
  }
  return { appMode, printOnly, label }
}

function launchUrl(url: string, options: OpenCliOptions, env: NodeJS.ProcessEnv = process.env): string {
  const disableApp = options.appMode === 'off' || (options.appMode === 'auto' && env.ORCA_DECK_NO_APP === '1')
  const chromium = disableApp ? undefined : detectChromiumBrowser(env)
  if (chromium) {
    const child = spawn(chromium, [`--app=${url}`], { detached: true, stdio: 'ignore' })
    child.unref()
    return `已以独立无地址栏应用窗口打开（${basename(chromium)}）`
  }
  const opener = process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open'
  const child = spawn(opener, [url], { detached: true, stdio: 'ignore' })
  child.unref()
  return options.appMode === 'force'
    ? '未检测到 Chrome/Edge/Chromium，已回退至系统默认浏览器打开'
    : '已通过系统默认浏览器打开'
}

async function handleOpen(dir: string, rest: readonly string[]) {
  const options = parseOpenArgs(rest)
  const sanitizedLabel = options.label?.replace(/[\r\n]/g, ' ').trim().slice(0, 48)
  const command = sanitizedLabel ? `open ${sanitizedLabel}` : 'open'
  let raw: string
  try {
    raw = await sendAdminCommand(dir, command)
  } catch {
    console.error('无法连接本机 Deck 服务，请先启动服务（例如 npm start 或 bash scripts/install-launchd.sh）')
    process.exitCode = 1
    return
  }
  let data: { url?: string; mode?: string; error?: string }
  try {
    data = JSON.parse(raw)
  } catch {
    console.error('本机 Deck 返回异常响应，请重启服务后重试')
    process.exitCode = 1
    return
  }
  if (!data.url) {
    console.error(data.error ?? '未能签发一次性直开链接')
    process.exitCode = 1
    return
  }
  console.log('ORCA DECK 本机直开链接（单次有效，60 秒内过期）：')
  console.log(`  ${data.url}`)
  if (!options.printOnly) {
    const launched = launchUrl(data.url, options)
    console.log(launched)
  }
}

async function handleMode(dir: string, rest: readonly string[]) {
  if (rest.length > 1) {
    throw new Error('用法：npm run manage -- mode [adb|browser]')
  }
  if (rest.length === 1) {
    const nextMode = parseDeckMode(rest[0], 'mode')
    saveDeckConfig(dir, { mode: nextMode })
    const launchdLabel = process.env.ORCA_DECK_LAUNCHD_LABEL || 'com.orca-deck'
    console.log(`已将默认运行模式切换为：${modeLabel(nextMode)}`)
    console.log(`配置文件：${configFilePath(dir)}（权限 0600）`)
    console.log('请重启服务以生效：')
    console.log(`  - 常驻服务：若 plist 中固定了 ORCA_DECK_MODE，请卸载后重跑 bash scripts/install-launchd.sh --mode ${nextMode}；否则执行 launchctl kickstart -k "gui/$(id -u)/${launchdLabel}"`)
    console.log('  - 前台运行：重新执行 npm start')
    if (nextMode === 'browser') {
      console.log('  - 启动后一键在浏览器打开：npm run open')
    } else {
      console.log('  - 首次使用平板局域网模式请确认已签发证书：bash scripts/certs.sh')
    }
    return
  }
  const persisted = readDeckConfig(dir)
  const resolved = resolveDeckMode({ dir, env: process.env })
  console.log(`当前生效模式：${modeLabel(resolved.mode)}（来源：${resolved.source}）`)
  console.log(`持久化配置：${persisted.mode ? modeLabel(persisted.mode) : '未设置（默认 adb）'} · ${configFilePath(dir)}`)
  if (process.env.ORCA_DECK_MODE) {
    console.log(`环境变量 ORCA_DECK_MODE=${process.env.ORCA_DECK_MODE}`)
  }
  try {
    const raw = await sendAdminCommand(dir, 'status')
    const status = JSON.parse(raw) as { mode?: string; origin?: string; lanOrigin?: string | null; pid?: number }
    if (status.mode) {
      console.log(`运行中服务：${modeLabel(parseDeckMode(status.mode, 'status.mode'))} · PID ${status.pid ?? '—'} · ${status.origin ?? ''}${status.lanOrigin ? ` / ${status.lanOrigin}` : ''}`)
    }
  } catch {
    console.log('运行中服务：未检测到活跃实例')
  }
  console.log('切换模式：npm run manage -- mode adb  或  npm run manage -- mode browser')
}

async function main() {
  const args = process.argv.slice(2)
  const sub = args[0]
  const dir = defaultConfigDir()

  if (sub === 'relay') {
    let command = args.join(' ')
    if (args[1] === 'pair' && args.length > 2) {
      if (args.length !== 4 || args[2] !== '--ttl' || !/^(?:[1-9]|[12]\d|30)m$/.test(args[3])) {
        throw new Error('用法：npm run manage -- relay pair [--ttl <1-30>m]')
      }
      command = `relay pair ${Number(args[3].slice(0, -1)) * 60_000}`
    } else if (!/^relay (?:setup https?:\/\/\S+|pair|status|devices|revoke [\da-f-]{36}|off)$/.test(command)) {
      throw new Error('relay setup <https://origin> | pair [--ttl <1-30>m] | status | devices | revoke <id> | off')
    }
    let password = ''
    if (args[1] === 'setup' && !process.stdin.isTTY) {
      for await (const chunk of process.stdin) password += chunk
      password = password.trim()
      if (password && !/^[\w+/=-]{32,128}$/.test(password)) throw new Error('请通过标准输入传入随机主机密钥')
    }
    const data = JSON.parse(await sendAdminCommand(dir, command + (password ? ' ' + password : '')))
    if (data.error) throw new Error(data.error)
    if (args[1] === 'pair') {
      const qr = spawnSync('/usr/bin/swift', [fileURLToPath(new URL('../native/relay-qr.swift', import.meta.url))],
        { input: data.url, encoding: 'utf8', timeout: 30_000 })
      if (qr.status === 0) process.stdout.write(qr.stdout)
      else console.error('二维码生成失败，请在副屏直接打开下方链接')
      const minutes = Math.ceil((data.expiresAt - Date.now()) / 60_000)
      console.log(`${minutes === 5 ? '五' : minutes}分钟内单次有效，请勿分享或记录`)
      console.log(data.url)
    } else console.log(JSON.stringify(data, null, 2))
    return
  }
  if (sub === 'mode') {
    await handleMode(dir, args.slice(1))
    return
  }
  if (sub === 'open') {
    await handleOpen(dir, args.slice(1))
    return
  }

  const arg = args.join(' ')
  if (!/^(pair|list|status|revoke [\da-f-]{36})$/.test(arg)) {
    throw new Error('npm run manage -- pair | open [--app|--no-app|--print-only] | mode [adb|browser] | list | status | revoke <设备 ID>')
  }
  try {
    const output = await sendAdminCommand(dir, arg)
    process.stdout.write(output)
  } catch {
    console.error('无法连接本机 Deck 管理套接字')
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
