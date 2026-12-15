import { createHash } from 'node:crypto'
import { lstatSync, openSync, closeSync, readSync, readdirSync, readFileSync, realpathSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import type { BotAvatar } from '../shared/types.ts'

export type AvatarFile = {
  kind: 'upload' | 'mascot'
  file: string
  mime: 'image/png' | 'image/webp' | 'image/jpeg' | 'image/svg+xml'
  rev: string
}

const safeId = /^[A-Za-z0-9_-]{1,128}$/
const mascotRef = /^mascot:([A-Z]\d{1,2})$/
const mascotAsset = /^([A-Z]\d{1,2})-(?!rim-|cut-)[A-Za-z0-9_-]+\.(webp|svg)$/
const uploadCandidates: readonly { name: string; mime: 'image/png' | 'image/webp' | 'image/jpeg' }[] = [
  { name: 'avatar.png', mime: 'image/png' },
  { name: 'avatar.webp', mime: 'image/webp' },
  { name: 'avatar.jpg', mime: 'image/jpeg' },
  { name: 'avatar.jpeg', mime: 'image/jpeg' }
]
const maxBytes = 5 * 1024 * 1024

export function botMonogram(name: string) {
  const clean = name.trim()
  if (!clean) return 'B'
  const cjk = clean.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u)
  if (cjk) return cjk[0]
  const words = clean.split(/[\s_-]+/).filter(Boolean)
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase()
  return clean.slice(0, 2).toUpperCase()
}

function inside(root: string, target: string) {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)
}

function sniffImage(file: string, expected: AvatarFile['mime']) {
  const fd = openSync(file, 'r')
  try {
    const header = Buffer.alloc(16)
    const n = readSync(fd, header, 0, header.length, 0)
    if (n < 4) return false
    if (expected === 'image/png') return n >= 8 && header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    if (expected === 'image/webp') return n >= 12 && header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP'
    if (expected === 'image/jpeg') return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff
    if (expected === 'image/svg+xml') {
      const text = header.subarray(0, n).toString('utf8').trimStart()
      return text.startsWith('<svg') || text.startsWith('<?xml')
    }
    return false
  } finally { closeSync(fd) }
}

function revision(parts: (string | number | undefined)[]) {
  return createHash('sha256').update(parts.map(part => String(part ?? '')).join('|')).digest('hex').slice(0, 12)
}

export class AvatarStore {
  private botsDir: string
  private assetsDir: string
  private entries = new Map<string, AvatarFile>()
  private mascots = new Map<string, AvatarFile>()
  private mascotsLoaded = false

  constructor(
    botsDir = process.env.ORCA_BOTS_DIR ?? join(homedir(), '.orca/bots'),
    assetsDir = process.env.ORCA_APP_ASSETS_DIR ?? '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/renderer/assets'
  ) {
    this.botsDir = botsDir
    this.assetsDir = assetsDir
  }

  private loadMascots() {
    if (this.mascotsLoaded) return
    this.mascotsLoaded = true
    let root: string
    let files: string[]
    try {
      root = realpathSync(this.assetsDir)
      files = readdirSync(root)
    } catch { return }
    for (const name of files.sort()) {
      const match = mascotAsset.exec(name)
      if (!match) continue
      const [, code, ext] = match
      const existing = this.mascots.get(code)
      if (existing && existing.mime === 'image/webp') continue
      const candidate = join(root, name)
      try {
        const stat = lstatSync(candidate)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > maxBytes) continue
        const resolved = realpathSync(candidate)
        if (!inside(root, resolved)) continue
        const mime = ext === 'webp' ? 'image/webp' as const : 'image/svg+xml' as const
        if (!sniffImage(resolved, mime)) continue
        this.mascots.set(code, { kind: 'mascot', file: resolved, mime, rev: revision(['mascot', code, name, stat.size]) })
      } catch { /* Ignore unreadable asset. */ }
    }
  }

  refresh() {
    this.loadMascots()
    const next = new Map<string, AvatarFile>()
    let root: string
    let dirs: Dirent[]
    try {
      root = realpathSync(this.botsDir)
      dirs = readdirSync(root, { withFileTypes: true })
    } catch {
      this.entries = next
      return
    }
    for (const entry of dirs) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const dir = join(root, entry.name)
      let realDir: string
      let config: any
      try {
        realDir = realpathSync(dir)
        if (!inside(root, realDir)) continue
        const configPath = join(realDir, 'bot.json')
        const configStat = lstatSync(configPath)
        if (!configStat.isFile() || configStat.isSymbolicLink() || configStat.size > 256 * 1024) continue
        config = JSON.parse(readFileSync(configPath, 'utf8'))
      } catch { continue }
      const id = typeof config?.id === 'string' ? config.id : ''
      if (!safeId.test(id)) continue
      const rawAvatar = typeof config?.avatar === 'string' ? config.avatar : ''
      const revHint = typeof config?.avatarRevision === 'number' || typeof config?.avatarRevision === 'string'
        ? String(config.avatarRevision) : ''
      let resolved: AvatarFile | undefined
      if (!rawAvatar.startsWith('mascot:')) {
        for (const candidate of uploadCandidates) {
          const path = join(realDir, candidate.name)
          try {
            const stat = lstatSync(path)
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > maxBytes) continue
            const file = realpathSync(path)
            if (!inside(realDir, file)) continue
            if (!sniffImage(file, candidate.mime)) continue
            resolved = {
              kind: 'upload',
              file,
              mime: candidate.mime,
              rev: revision(['upload', id, rawAvatar, revHint, stat.mtimeMs, stat.size])
            }
            break
          } catch { /* Try next image filename. */ }
        }
      }
      if (!resolved) {
        const match = mascotRef.exec(rawAvatar)
        if (match) resolved = this.mascots.get(match[1])
      }
      if (resolved) next.set(id, resolved)
    }
    this.entries = next
  }

  get(botId: string): AvatarFile | undefined {
    if (!safeId.test(botId)) return undefined
    return this.entries.get(botId)
  }

  describe(botId: string, name: string): BotAvatar {
    const entry = this.get(botId)
    const fallback = botMonogram(name)
    if (!entry) return { kind: 'fallback', fallback }
    return { kind: entry.kind, url: `/api/bots/${botId}/avatar?v=${entry.rev}`, fallback }
  }
}
