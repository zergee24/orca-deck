import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import type { DeckMode } from '../shared/types.ts'
import {
  configFilePath,
  DEFAULT_MODE,
  defaultConfigDir,
  modeLabel,
  parseDeckMode,
  readDeckConfig,
  saveDeckConfig
} from './config.ts'
import { checkDistFreshness, formatDistWarning } from './dist-check.ts'

export type SetupCliArgs = {
  mode?: DeckMode
  nonInteractive: boolean
  help: boolean
}

export function parseSetupArgs(argv: readonly string[]): SetupCliArgs {
  let mode: DeckMode | undefined
  let nonInteractive = false
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--mode') {
      const value = argv[++i]
      if (!value) throw new Error('--mode 缺少参数值（仅支持 adb 或 browser）')
      mode = parseDeckMode(value, '--mode')
    } else if (arg.startsWith('--mode=')) {
      mode = parseDeckMode(arg.slice('--mode='.length), '--mode')
    } else if (arg === '--non-interactive') {
      nonInteractive = true
    } else if (arg === '-h' || arg === '--help') {
      help = true
    } else {
      throw new Error(`未知参数：${arg}（可用 --mode adb|browser | --non-interactive）`)
    }
  }
  return { mode, nonInteractive, help }
}

async function promptMode(current: DeckMode): Promise<DeckMode> {
  const defaultChoice = current === 'browser' ? '2' : '1'
  console.log('请选择 ORCA DECK 运行模式：')
  console.log('  [1] ADB 平板副屏模式（USB adb reverse 自动保活 + 局域网 HTTPS，适合 Android 平板副屏）')
  console.log('  [2] 本机浏览器模式（纯本机 http://localhost:3722，免 ADB、免证书，直接在电脑浏览器/副屏窗口打开）')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    while (true) {
      let answer: string
      try {
        answer = (await rl.question(`请输入选项 [1/2]（默认 ${defaultChoice}）：`)).trim().toLowerCase()
      } catch {
        throw new Error('已取消配置')
      }
      if (answer === '') return current
      if (answer === '1' || answer === 'adb') return 'adb'
      if (answer === '2' || answer === 'browser') return 'browser'
      console.log('请输入 1（adb）或 2（browser）。')
    }
  } finally {
    rl.close()
  }
}

export function printNextSteps(mode: DeckMode, dir: string, options: { rootDir?: string; distDir?: string; log?: (line: string) => void } = {}) {
  const log = options.log ?? console.log
  const distWarn = formatDistWarning(checkDistFreshness({ rootDir: options.rootDir, distDir: options.distDir }), 'setup')
  log('')
  log(`已完成配置：${modeLabel(mode)}`)
  log(`配置文件已写入：${configFilePath(dir)}（权限 0600）`)
  if (distWarn) {
    log('')
    log(distWarn)
  }
  log('')
  log('下一步：')
  if (mode === 'browser') {
    log('  1) 安装 macOS 登录自启：bash scripts/install-launchd.sh --mode browser')
    log('     或前台启动：npm start')
    log('  2) 一键在本机浏览器打开：npm run open')
  } else {
    log('  1) 安装 macOS 登录自启（自动签发本地证书）：bash scripts/install-launchd.sh --mode adb')
    log('     或前台启动：bash scripts/certs.sh && npm start')
    log('  2) 生成平板配对码：npm run manage -- pair')
  }
  log('  * 随时切换模式：npm run manage -- mode adb  或  npm run manage -- mode browser')
}

async function main() {
  process.umask(0o077)
  const parsed = parseSetupArgs(process.argv.slice(2))
  if (parsed.help) {
    console.log('用法：npm run setup -- [--mode adb|browser] [--non-interactive]')
    console.log('也可通过环境变量 ORCA_DECK_MODE=adb|browser 非交互指定模式。')
    return
  }

  const dir = defaultConfigDir()
  const existing = readDeckConfig(dir).mode
  const envRaw = process.env.ORCA_DECK_MODE?.trim()
  let chosen: DeckMode

  if (parsed.mode) {
    chosen = parsed.mode
  } else if (envRaw) {
    chosen = parseDeckMode(envRaw, 'ORCA_DECK_MODE')
  } else if (!parsed.nonInteractive && process.stdin.isTTY && process.stdout.isTTY) {
    chosen = await promptMode(existing ?? DEFAULT_MODE)
  } else {
    chosen = existing ?? DEFAULT_MODE
    console.log(`检测到非交互终端，未指定 --mode / ORCA_DECK_MODE，使用模式：${chosen}`)
  }

  saveDeckConfig(dir, { mode: chosen })
  printNextSteps(chosen, dir)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
