import { lstatSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

export type DistFreshnessStatus = 'fresh' | 'missing' | 'stale'

export type DistFreshness = {
  status: DistFreshnessStatus
  distIndexPath: string
  distMtimeMs: number | null
  newestSourcePath: string | null
  newestSourceMtimeMs: number | null
}

export const DIST_SOURCE_ENTRIES: readonly string[] = [
  'src',
  'shared',
  'public',
  'index.html',
  'package.json',
  'vite.config.ts'
]

export const RUNTIME_DIST_SOURCE_ENTRIES: readonly string[] = [
  'src',
  'shared',
  'index.html'
]

const IGNORED_NAMES = new Set(['.DS_Store', '.git', 'node_modules'])

export function checkDistFreshness(options: {
  rootDir?: string
  distDir?: string
  sources?: readonly string[]
} = {}): DistFreshness {
  const rootDir = resolve(options.rootDir ?? process.cwd())
  const distDir = resolve(rootDir, options.distDir ?? 'dist')
  const distIndexPath = join(distDir, 'index.html')

  let distMtimeMs: number
  try {
    const st = statSync(distIndexPath)
    if (!st.isFile()) {
      return { status: 'missing', distIndexPath, distMtimeMs: null, newestSourcePath: null, newestSourceMtimeMs: null }
    }
    distMtimeMs = st.mtimeMs
  } catch {
    return { status: 'missing', distIndexPath, distMtimeMs: null, newestSourcePath: null, newestSourceMtimeMs: null }
  }

  let newestSourcePath: string | null = null
  let newestSourceMtimeMs: number | null = null

  const considerFile = (fullPath: string, mtimeMs: number) => {
    if (newestSourceMtimeMs === null || mtimeMs > newestSourceMtimeMs) {
      newestSourceMtimeMs = mtimeMs
      newestSourcePath = relative(rootDir, fullPath) || fullPath
    }
  }

  const walk = (target: string, depth: number) => {
    if (depth > 8) return
    let st
    try { st = lstatSync(target) } catch { return }
    if (st.isSymbolicLink()) return
    if (st.isFile()) {
      considerFile(target, st.mtimeMs)
      return
    }
    if (!st.isDirectory()) return
    let entries
    try { entries = readdirSync(target, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (IGNORED_NAMES.has(entry.name) || entry.isSymbolicLink()) continue
      walk(join(target, entry.name), depth + 1)
    }
  }

  const sources = options.sources ?? DIST_SOURCE_ENTRIES
  for (const entry of sources) {
    walk(resolve(rootDir, entry), 0)
  }

  const status: DistFreshnessStatus = newestSourceMtimeMs !== null && distMtimeMs < newestSourceMtimeMs
    ? 'stale'
    : 'fresh'

  return { status, distIndexPath, distMtimeMs, newestSourcePath, newestSourceMtimeMs }
}

export function formatDistWarning(check: DistFreshness, context: 'runtime' | 'setup' = 'runtime'): string | null {
  if (check.status === 'fresh') return null
  if (context === 'setup') {
    if (check.status === 'missing') {
      return '提示：尚未检测到前端构建产物（dist/index.html），启动服务前请先运行：npm run build'
    }
    return `提示：前端构建产物已落后于源码（${check.newestSourcePath ?? 'src/'}），启动前请先运行：npm run build`
  }
  if (check.status === 'missing') {
    return '警告：未找到前端构建产物 dist/index.html，请先执行 npm run build 并重启服务。'
  }
  return `警告：前端构建产物 dist/index.html 已落后于源码（${check.newestSourcePath ?? 'src/'}），请执行 npm run build 并重启服务以加载最新界面。`
}
