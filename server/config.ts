import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { DeckMode } from '../shared/types.ts'
import { saveJson } from './files.ts'

export const DEFAULT_MODE: DeckMode = 'adb'
export const DEFAULT_LAN_PORT = 3721
export const DEFAULT_USB_PORT = 3722

export type DeckConfig = {
  mode?: DeckMode
  updatedAt?: string
}

export type ModeSource = 'cli' | 'env' | 'config' | 'default'

export type ResolvedMode = {
  mode: DeckMode
  source: ModeSource
}

export type ServerCliArgs = {
  mode?: DeckMode
  usbPort?: number
  lanPort?: number
}

export function defaultConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.ORCA_DECK_DIR?.trim() || join(homedir(), '.config/orca-deck'))
}

export function configFilePath(dir: string): string {
  return join(dir, 'config.json')
}

export function isDeckMode(value: unknown): value is DeckMode {
  return value === 'adb' || value === 'browser'
}

export function parseDeckMode(raw: unknown, source = 'mode'): DeckMode {
  if (typeof raw !== 'string') throw new Error(`${source} 无效，仅支持 adb 或 browser`)
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'adb' || normalized === 'browser') return normalized
  throw new Error(`${source} 无效（${raw}），仅支持 adb 或 browser`)
}

export function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 1023 && port <= 65535
}

export function parsePort(raw: unknown, source = 'port'): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN
  if (!validPort(num)) throw new Error(`${source} 无效（${String(raw)}），须为 1024-65535 之间的整数`)
  return num
}

export function readDeckConfig(dir: string): DeckConfig {
  const file = configFilePath(dir)
  let rawText: string
  try {
    rawText = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error(`配置文件不是有效的 JSON：${file}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`配置文件格式无效（须为 JSON 对象）：${file}`)
  }
  const obj = parsed as Record<string, unknown>
  const result: DeckConfig = {}
  if (obj.mode !== undefined) result.mode = parseDeckMode(obj.mode, 'config.json 中的 mode')
  if (typeof obj.updatedAt === 'string') result.updatedAt = obj.updatedAt
  return result
}

export function saveDeckConfig(dir: string, patch: { mode: DeckMode }): DeckConfig {
  const mode = parseDeckMode(patch.mode, 'mode')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  let existing: Record<string, unknown> = {}
  const file = configFilePath(dir)
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // Preserve fail-closed behavior if config exists with invalid JSON rather than silently clobbering unrelated data.
      throw new Error(`现有配置文件无法解析，请先修复或清理：${file}`)
    }
  }
  const next: DeckConfig = {
    ...existing,
    mode,
    updatedAt: new Date().toISOString()
  }
  saveJson(file, next)
  chmodSync(file, 0o600)
  return next
}

export function parseServerCliArgs(argv: readonly string[]): ServerCliArgs {
  const result: ServerCliArgs = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--mode') {
      const value = argv[++i]
      if (value === undefined) throw new Error('--mode 缺少参数值（仅支持 adb 或 browser）')
      result.mode = parseDeckMode(value, '--mode')
    } else if (arg.startsWith('--mode=')) {
      result.mode = parseDeckMode(arg.slice('--mode='.length), '--mode')
    } else if (arg === '--port' || arg === '--usb-port') {
      const value = argv[++i]
      if (value === undefined) throw new Error(`${arg} 缺少端口值`)
      result.usbPort = parsePort(value, arg)
    } else if (arg.startsWith('--port=')) {
      result.usbPort = parsePort(arg.slice('--port='.length), '--port')
    } else if (arg.startsWith('--usb-port=')) {
      result.usbPort = parsePort(arg.slice('--usb-port='.length), '--usb-port')
    } else if (arg === '--lan-port') {
      const value = argv[++i]
      if (value === undefined) throw new Error('--lan-port 缺少端口值')
      result.lanPort = parsePort(value, '--lan-port')
    } else if (arg.startsWith('--lan-port=')) {
      result.lanPort = parsePort(arg.slice('--lan-port='.length), '--lan-port')
    } else {
      throw new Error(`未知启动参数：${arg}`)
    }
  }
  return result
}

export function resolveDeckMode(options: {
  cliMode?: string
  env?: NodeJS.ProcessEnv
  dir: string
}): ResolvedMode {
  if (options.cliMode !== undefined) {
    return { mode: parseDeckMode(options.cliMode, '--mode'), source: 'cli' }
  }
  const envRaw = options.env?.ORCA_DECK_MODE
  if (envRaw !== undefined && envRaw.trim() !== '') {
    return { mode: parseDeckMode(envRaw, 'ORCA_DECK_MODE'), source: 'env' }
  }
  const config = readDeckConfig(options.dir)
  if (config.mode !== undefined) {
    return { mode: config.mode, source: 'config' }
  }
  return { mode: DEFAULT_MODE, source: 'default' }
}

export function resolveUsbPort(options: { cliPort?: number; env?: NodeJS.ProcessEnv }): number {
  if (options.cliPort !== undefined) return parsePort(options.cliPort, '--port')
  const envRaw = options.env?.ORCA_DECK_USB_PORT
  if (envRaw !== undefined && envRaw.trim() !== '') return parsePort(envRaw, 'ORCA_DECK_USB_PORT')
  return DEFAULT_USB_PORT
}

export function resolveLanPort(options: { cliPort?: number; env?: NodeJS.ProcessEnv }): number {
  if (options.cliPort !== undefined) return parsePort(options.cliPort, '--lan-port')
  const envRaw = options.env?.ORCA_DECK_LAN_PORT
  if (envRaw !== undefined && envRaw.trim() !== '') return parsePort(envRaw, 'ORCA_DECK_LAN_PORT')
  return DEFAULT_LAN_PORT
}

export function modeLabel(mode: DeckMode): string {
  return mode === 'browser' ? '本机浏览器模式 (browser)' : 'ADB 平板副屏模式 (adb)'
}
