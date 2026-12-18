import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  Bot,
  ContextMatchCard,
  ContextMatchKind,
  ContextSourceApp,
  ContextSourceKind,
  DeckSignalView,
  Item,
  Session,
  WorkItemRecord
} from '../shared/types.ts'

export const MATCH_SCORE_THRESHOLD = 60
export const MAX_CONTEXT_MATCHES = 5

export type RawContextSignal = {
  sourceKind: ContextSourceKind
  bundleId?: string
  windowTitle?: string
  url?: string | null
  incognito?: boolean
}

export type KnowledgeEntry = {
  id: string
  title: string
  subtitle?: string
  url?: string | null
  keywords?: string[]
  updatedAt?: number
}

export type OrcaChromeActiveContext = {
  title?: string
  url?: string | null
  updatedAt?: number
}

export type OrcaChromeReadResult = {
  knowledge: KnowledgeEntry[]
  activeContext: OrcaChromeActiveContext | null
}

export type ContextMatchCorpus = {
  workItems: readonly WorkItemRecord[]
  items: readonly Item[]
  bots: readonly Bot[]
  standalone: readonly Session[]
  signals: readonly DeckSignalView[]
  knowledge: readonly KnowledgeEntry[]
}

export type ContextMatchResult = {
  sourceApp: ContextSourceApp
  sourceKind: ContextSourceKind
  reason: string
  matches: ContextMatchCard[]
}

export function sourceAppForKind(kind: ContextSourceKind): ContextSourceApp {
  switch (kind) {
    case 'chrome': return 'Google Chrome'
    case 'orca-chrome': return 'Orca Chrome'
    case 'lark-doc': return '飞书文档'
  }
}

export function isGenericOrcaChromeTitle(title: string | null | undefined): boolean {
  const trimmed = (title ?? '').trim().toLowerCase()
  if (!trimmed) return true
  return trimmed === 'orca chrome'
    || trimmed === 'orca-chrome'
    || trimmed === 'new tab'
    || trimmed === '新标签页'
    || trimmed === 'untitled'
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return clean.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…'
}

// MARK: - URL Normalization & Anchor Extraction

export function normalizeUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  const proto = parsed.protocol.toLowerCase()
  if (proto !== 'http:' && proto !== 'https:' && proto !== 'orca:') return null
  // Immediately strip query and fragment for privacy & canonical comparison.
  parsed.search = ''
  parsed.hash = ''
  parsed.username = ''
  parsed.password = ''
  const host = parsed.hostname.toLowerCase()
  const port = parsed.port && !((proto === 'http:' && parsed.port === '80') || (proto === 'https:' && parsed.port === '443'))
    ? `:${parsed.port}`
    : ''
  let pathname = parsed.pathname.replace(/\/{2,}/g, '/')
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1)
  }
  return `${proto}//${host}${port}${pathname}`
}

function urlPathLength(normalizedUrl: string): number {
  try {
    const parsed = new URL(normalizedUrl)
    return parsed.pathname === '/' ? 0 : parsed.pathname.length
  } catch {
    return 0
  }
}

function urlPathSegments(normalizedUrl: string): string[] {
  try {
    const parsed = new URL(normalizedUrl)
    return parsed.pathname.split('/').filter(Boolean)
  } catch {
    return []
  }
}

function matchUrls(activeNormalized: string | null, candidateRaw: string | null | undefined): 'exact' | 'prefix' | null {
  if (!activeNormalized || !candidateRaw) return null
  const candidate = normalizeUrl(candidateRaw)
  if (!candidate) return null
  const activePathLen = urlPathLength(activeNormalized)
  const candPathLen = urlPathLength(candidate)
  if (activeNormalized === candidate) {
    // Require a meaningful path (never match bare root domain homepages like https://github.com)
    return activePathLen >= 4 ? 'exact' : null
  }
  // Prefix match only on deep document/repo paths (>= 2 path segments and >= 12 chars)
  const candSegs = urlPathSegments(candidate)
  const activeSegs = urlPathSegments(activeNormalized)
  if (candSegs.length >= 2 && candPathLen >= 12 && activeNormalized.startsWith(candidate + '/')) {
    return 'prefix'
  }
  if (activeSegs.length >= 2 && activePathLen >= 12 && candidate.startsWith(activeNormalized + '/')) {
    return 'prefix'
  }
  return null
}

type PrMrAnchor = {
  repo: string
  ownerRepo: string | null
  number: number
}

export function extractPrMrAnchors(normalizedUrl: string | null, rawTitle: string): PrMrAnchor[] {
  const anchors: PrMrAnchor[] = []
  const seen = new Set<string>()
  const push = (repo: string, ownerRepo: string | null, num: number) => {
    const cleanRepo = repo.toLowerCase().trim()
    if (!cleanRepo || !Number.isSafeInteger(num) || num <= 0) return
    const key = `${cleanRepo}#${num}`
    if (seen.has(key)) return
    seen.add(key)
    anchors.push({ repo: cleanRepo, ownerRepo: ownerRepo ? ownerRepo.toLowerCase().trim() : null, number: num })
  }

  if (normalizedUrl) {
    // GitHub PR: https://host/owner/repo/pull/123
    const gh = /\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)\/pull\/(\d{1,6})(?:\/|$)/i.exec(normalizedUrl)
    if (gh) push(gh[2], `${gh[1]}/${gh[2]}`, Number(gh[3]))
    // GitLab MR: https://host/.../repo/-/merge_requests/123 or /owner/repo/merge_requests/123
    const gl = /\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)(?:\/-)?\/merge_requests\/(\d{1,6})(?:\/|$)/i.exec(normalizedUrl)
    if (gl) push(gl[2], `${gl[1]}/${gl[2]}`, Number(gl[3]))
  }

  // Title pattern: "feat: ... by user · Pull Request #42 · owner/repo" or "Merge Request !42 · owner/repo"
  const ghTitle = /(?:pull request|pr)\s*#(\d{1,6})\s*[·\-|]\s*([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)/i.exec(rawTitle)
  if (ghTitle) push(ghTitle[3], `${ghTitle[2]}/${ghTitle[3]}`, Number(ghTitle[1]))

  const glTitle = /([a-zA-Z0-9_.-]+)(?:\/([a-zA-Z0-9_.-]+))?\s*!(\d{1,6})\b/i.exec(rawTitle)
  if (glTitle) {
    const repo = glTitle[2] ? glTitle[2] : glTitle[1]
    const ownerRepo = glTitle[2] ? `${glTitle[1]}/${glTitle[2]}` : null
    push(repo, ownerRepo, Number(glTitle[3]))
  }

  return anchors
}

function matchesPrMrAnchor(anchor: PrMrAnchor, texts: readonly string[], links: readonly { ref?: string; title?: string }[]): boolean {
  const numStr = String(anchor.number)
  const repoEsc = anchor.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const numPattern = new RegExp(`(?:#|!|/pull/|/merge_requests/|\\bpr\\s*|\\bmr\\s*)${numStr}(?!\\d)`, 'i')
  const repoPattern = new RegExp(`(?:^|[^a-z0-9_-])${repoEsc}(?:$|[^a-z0-9_-])`, 'i')

  // Check structured links first (strongest dual-match: repo AND PR/MR number in the same link)
  for (const link of links) {
    const combined = `${link.ref ?? ''} ${link.title ?? ''}`
    if (!combined.trim()) continue
    const linkNorm = normalizeUrl(link.ref)
    if (linkNorm) {
      const linkAnchors = extractPrMrAnchors(linkNorm, link.title ?? '')
      if (linkAnchors.some(a => a.number === anchor.number && (a.repo === anchor.repo || (anchor.ownerRepo && a.ownerRepo === anchor.ownerRepo)))) {
        return true
      }
    }
    if (repoPattern.test(combined) && numPattern.test(combined)) {
      return true
    }
  }

  // Also allow dual-match across the entity's own title/description/links combined (both repo AND number present)
  const allText = [...texts, ...links.map(l => `${l.ref ?? ''} ${l.title ?? ''}`)].join(' ')
  return repoPattern.test(allText) && numPattern.test(allText)
}

export function isOrcaContext(signal: RawContextSignal, normalizedUrl: string | null): boolean {
  const title = (signal.windowTitle ?? '').trim()
  if (normalizedUrl) {
    if (normalizedUrl.startsWith('orca://')) return true
    try {
      const parsed = new URL(normalizedUrl)
      const host = parsed.hostname.toLowerCase()
      const path = parsed.pathname.toLowerCase()
      // Never treat third-party issue trackers as Orca item-number context
      if (/(?:^|\.)(?:github\.com|gitlab\.com|bitbucket\.org|jira\.|linear\.app|zhihu\.com|weibo\.com|x\.com|twitter\.com|reddit\.com)$/i.test(host)) {
        return false
      }
      if ((host === 'localhost' || host === '127.0.0.1') && (parsed.port === '3722' || path.includes('orca'))) {
        return true
      }
    } catch {
      // Ignore malformed URL
    }
  }
  // Title explicitly indicates Orca work-item context (and not a third-party issue URL)
  if (/\b(?:orca\s*deck|orca\s*item|orca\s*事项)\b/i.test(title) || /(?:工作事项|待拍板|Orca\s*事项)/i.test(title)) {
    return true
  }
  return false
}

export function extractItemNumberAnchors(signal: RawContextSignal, normalizedUrl: string | null): number[] {
  const numbers = new Set<number>()
  const text = `${signal.windowTitle ?? ''} ${normalizedUrl ?? ''}`

  // Explicit `item:123` is always a deliberate Orca item anchor
  for (const match of text.matchAll(/\bitem:(\d{1,6})\b/gi)) {
    const n = Number(match[1])
    if (Number.isSafeInteger(n) && n > 0) numbers.add(n)
  }

  // `#NNN` (2-5 digits) is ONLY treated as an item anchor inside Orca context (Dario P0 guard)
  if (isOrcaContext(signal, normalizedUrl)) {
    for (const match of (signal.windowTitle ?? '').matchAll(/(?:^|[\s([【（·])#(\d{2,5})(?!\d)/g)) {
      const n = Number(match[1])
      if (Number.isSafeInteger(n) && n > 0) numbers.add(n)
    }
  }

  return [...numbers]
}

// MARK: - Title Cleaning & Bilingual Tokenization

const SUFFIX_PATTERNS: readonly RegExp[] = [
  /\s*[-–—|·]\s*(?:Google Chrome|Chromium|Orca Chrome)$/i,
  /\s*[-–—|·]\s*(?:飞书云文档|飞书文档|飞书|Lark Docs|Feishu Docs|Lark|Feishu)$/i,
  /\s*[-–—|·]\s*(?:GitHub|GitLab|Notion|Confluence|Jira|Google Docs|Figma|Linear|Vercel)$/i
]

export function cleanWindowTitle(raw: string): string {
  let text = raw.replace(/\s+/g, ' ').trim()
  // Strip unread count prefix like "(3) Title"
  text = text.replace(/^\(\d+\)\s*/, '')
  for (let pass = 0; pass < 3; pass++) {
    const before = text
    for (const pattern of SUFFIX_PATTERNS) {
      text = text.replace(pattern, '').trim()
    }
    if (text === before) break
  }
  return text
}

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'onto', 'over', 'under', 'about', 'after', 'before',
  'your', 'our', 'their', 'are', 'was', 'were', 'have', 'has', 'had', 'not', 'but', 'all', 'any', 'can', 'will',
  'new', 'tab', 'home', 'page', 'index', 'main', 'app', 'web', 'site', 'portal', 'docs', 'doc', 'wiki', 'help',
  'login', 'signin', 'signup', 'auth', 'account', 'profile', 'settings', 'setting', 'config', 'dashboard', 'console',
  'overview', 'summary', 'detail', 'details', 'list', 'view', 'edit', 'create', 'update', 'delete', 'search', 'query',
  'issue', 'issues', 'pull', 'pulls', 'request', 'requests', 'merge', 'commit', 'commits', 'branch', 'branches',
  'file', 'files', 'blob', 'tree', 'code', 'repo', 'repository', 'project', 'projects', 'task', 'tasks', 'item', 'items',
  'status', 'report', 'reports', 'log', 'logs', 'test', 'tests', 'spec', 'draft', 'final', 'v1', 'v2', 'v3',
  'http', 'https', 'www', 'com', 'org', 'net', 'io', 'dev', 'cn', 'html', 'htm', 'php', 'jsp', 'asp',
  'google', 'chrome', 'firefox', 'safari', 'lark', 'feishu', 'github', 'gitlab', 'notion', 'slack', 'zoom',
  'untitled', 'document', 'sheet', 'slide', 'inbox', 'mail', 'chat', 'message', 'messages', 'notification',
  'today', 'yesterday', 'weekly', 'daily', 'monthly', 'news', 'blog', 'post', 'article', 'video', 'watch', 'feed',
  'system', 'systems', 'service', 'services', 'management', 'manager', 'platform', 'center', 'panel', 'admin', 'workspace', 'data'
])

const ZH_STOPWORDS = new Set([
  '首页', '主页', '文档', '云文档', '在线文档', '工作台', '控制台', '控制面板', '管理后台', '管理系统', '管理平台', '管理中心', '管理首页', '管理页面', '系统管理',
  '系统', '管理', '平台', '页面', '中心', '服务', '工作', '处理', '控制', '面板', '后台', '项目', '任务', '事项', '问题', '需求', '方案', '设计', '开发', '测试',
  '列表', '详情', '概览', '总览', '汇总', '统计', '数据', '报表', '记录', '日志', '监控', '告警', '配置', '设置',
  '查看', '编辑', '新建', '创建', '更新', '删除', '搜索', '查询', '全部', '默认', '当前', '最新', '最近', '历史',
  '进行中', '已完成', '待处理', '未处理', '待确认', '待决策', '已关闭', '待审批', '待审核', '待发布', '已发布',
  '今天', '昨天', '本周', '本月', '每日', '定时',
  '飞书', '浏览器', '无痕', '新标签页', '新标签', '未命名', '通知', '消息', '聊天', '讨论', '会议', '纪要', '周报', '日报',
  '我们', '你们', '他们', '以及', '关于', '如何', '使用', '指南', '说明', '介绍', '总结', '分析', '优化', '修复',
  '支持', '实现', '方案评审', '技术方案', '产品方案',
  '操作', '功能', '状态', '信息', '内容', '账号', '账户', '登录', '注册', '入门', '教程',
  '服务器', '客户端', '服务端', '管理员', '开发者', '工作区', '测试版', '正式版', '预览版',
  '管理端', '用户端', '移动端', '桌面端', '仪表盘', '优先级', '工具栏', '侧边栏', '导航栏', '状态栏', '标签页'
])

// Strictly grammatical particles/conjunctions — never strip characters that form domain compounds (e.g. 无/中/上/下/可/不/有/版)
const ZH_CHAR_STOP = new Set(['的', '了', '和', '与', '及', '或', '在', '是', '为', '对', '之', '将', '把', '被', '按', '从', '到', '个', '条', '次', '第', '等'])

function stripCjkEdgeStopwords(rawPhrase: string): string {
  let phrase = rawPhrase
  for (let pass = 0; pass < 6 && phrase.length > 0; pass++) {
    const before = phrase
    if (ZH_STOPWORDS.has(phrase)) return ''
    while (phrase.length > 0 && ZH_CHAR_STOP.has(phrase[0])) {
      phrase = phrase.slice(1)
    }
    while (phrase.length > 0 && ZH_CHAR_STOP.has(phrase[phrase.length - 1])) {
      phrase = phrase.slice(0, -1)
    }
    if (ZH_STOPWORDS.has(phrase)) return ''
    // Strip leading generic stopword (longest first: 4 -> 3 -> 2)
    for (const len of [4, 3, 2]) {
      if (phrase.length >= len && ZH_STOPWORDS.has(phrase.slice(0, len))) {
        phrase = phrase.slice(len)
        break
      }
    }
    // Strip trailing generic stopword (longest first: 4 -> 3 -> 2)
    for (const len of [4, 3, 2]) {
      if (phrase.length >= len && ZH_STOPWORDS.has(phrase.slice(phrase.length - len))) {
        phrase = phrase.slice(0, phrase.length - len)
        break
      }
    }
    if (phrase === before) break
  }
  if (phrase.length < 2 || ZH_STOPWORDS.has(phrase)) return ''
  return phrase
}

function isCleanCjkCompound(phrase: string): boolean {
  if (phrase.length < 3 || ZH_STOPWORDS.has(phrase)) return false
  if (phrase.length === 3) {
    // Require that neither 2-char slice of a 3-char compound is a generic stopword
    return !ZH_STOPWORDS.has(phrase.slice(0, 2)) && !ZH_STOPWORDS.has(phrase.slice(1, 3))
  }
  // For 4+ char phrases, ensure at least 3 chars remain outside generic stopword spans
  const covered = new Array<boolean>(phrase.length).fill(false)
  for (let i = 0; i < phrase.length; i++) {
    for (const len of [4, 3, 2]) {
      if (i + len <= phrase.length && ZH_STOPWORDS.has(phrase.slice(i, i + len))) {
        for (let k = i; k < i + len; k++) covered[k] = true
      }
    }
  }
  const uncovered = covered.filter(c => !c).length
  return uncovered >= 3
}

type ExtractedTokens = {
  latin: Set<string>
  cjkRuns: string[]
  cjkNgrams: Set<string>
}

export function extractTokens(rawText: string): ExtractedTokens {
  const latin = new Set<string>()
  const cjkRuns: string[] = []
  const cjkNgrams = new Set<string>()

  // 1. Latin / alphanumeric identifiers (ignore pure digits)
  for (const match of rawText.toLowerCase().matchAll(/[a-z][a-z0-9_-]{1,39}|[a-z0-9]+[-_][a-z0-9_-]+/g)) {
    const full = match[0].replace(/^[-_]+|[-_]+$/g, '')
    if (!full || /^\d+$/.test(full)) continue
    if (full.length >= 2 && !EN_STOPWORDS.has(full)) {
      latin.add(full)
    }
    if (full.includes('-') || full.includes('_')) {
      for (const part of full.split(/[-_]+/)) {
        if (part.length >= 2 && !/^\d+$/.test(part) && !EN_STOPWORDS.has(part)) {
          latin.add(part)
        }
      }
    }
  }

  // 2. CJK runs & meaningful n-grams
  for (const match of rawText.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0]
    // Split on high-frequency single-char particles
    let seg = ''
    const pushSeg = (s: string) => {
      if (s.length < 2) return
      if (ZH_STOPWORDS.has(s)) return
      cjkRuns.push(s)
      if (s.length <= 6) cjkNgrams.add(s)
      for (let i = 0; i <= s.length - 2; i++) {
        const bi = s.slice(i, i + 2)
        if (!ZH_STOPWORDS.has(bi)) cjkNgrams.add(bi)
      }
      for (let i = 0; i <= s.length - 3; i++) {
        const tri = s.slice(i, i + 3)
        if (!ZH_STOPWORDS.has(tri)) cjkNgrams.add(tri)
      }
    }
    for (const ch of run) {
      if (ZH_CHAR_STOP.has(ch)) {
        pushSeg(seg)
        seg = ''
      } else {
        seg += ch
      }
    }
    pushSeg(seg)
  }

  return { latin, cjkRuns, cjkNgrams }
}

function extractUrlPathTokens(normalizedUrl: string | null): ExtractedTokens {
  if (!normalizedUrl) return { latin: new Set(), cjkRuns: [], cjkNgrams: new Set() }
  try {
    const parsed = new URL(normalizedUrl)
    const decodedPath = decodeURIComponent(parsed.pathname)
    return extractTokens(decodedPath.replace(/[/._-]+/g, ' '))
  } catch {
    return { latin: new Set(), cjkRuns: [], cjkNgrams: new Set() }
  }
}

function mergeTokens(a: ExtractedTokens, b: ExtractedTokens): ExtractedTokens {
  return {
    latin: new Set([...a.latin, ...b.latin]),
    cjkRuns: [...a.cjkRuns, ...b.cjkRuns],
    cjkNgrams: new Set([...a.cjkNgrams, ...b.cjkNgrams])
  }
}

type KeywordScoreResult = {
  score: number
  distinctHits: number
  maxCjkPhraseLen: number
  strongLatinHit: boolean
}

function scoreKeywordOverlap(query: ExtractedTokens, target: ExtractedTokens): KeywordScoreResult {
  let score = 0
  let distinctHits = 0
  let strongLatinHit = false

  // 1. Latin matches (avoid double-counting parts already counted in a matching compound token)
  const matchedLatin = [...target.latin].filter(tok => query.latin.has(tok))
  matchedLatin.sort((a, b) => b.length - a.length)
  const usedLatin = new Set<string>()
  for (const tok of matchedLatin) {
    if ([...usedLatin].some(longer => longer.includes(tok))) continue
    usedLatin.add(tok)
    distinctHits++
    if (tok.length >= 8 || ((tok.includes('-') || tok.includes('_')) && tok.length >= 6)) {
      score += 36
      strongLatinHit = true
    } else if (tok.length >= 5) {
      score += 28
    } else if (tok.length >= 3) {
      score += 20
    } else {
      score += 12
    }
  }

  // 2. Contiguous CJK phrase matches (iterative non-overlapping longest common substrings >= 2 chars)
  // Extracts all non-overlapping 2-gram, 3-gram, and 4+ char meaningful domain segments
  // while stripping generic UI/admin stopwords to prevent false positives.
  const matchedPhrases: string[] = []
  let maxCjkPhraseLen = 0
  let strongCjkHit = false
  for (const qRun of query.cjkRuns) {
    for (const tRun of target.cjkRuns) {
      const m = qRun.length
      const n = tRun.length
      const qUsed = new Array<boolean>(m).fill(false)
      const tUsed = new Array<boolean>(n).fill(false)
      for (let iter = 0; iter < 6; iter++) {
        let bestLen = 0
        let bestQEnd = 0
        let bestTEnd = 0
        const prev = new Array<number>(n + 1).fill(0)
        for (let i = 1; i <= m; i++) {
          let diag = 0
          for (let j = 1; j <= n; j++) {
            const temp = prev[j]
            if (!qUsed[i - 1] && !tUsed[j - 1] && qRun[i - 1] === tRun[j - 1]) {
              const val = diag + 1
              prev[j] = val
              if (val > bestLen) {
                bestLen = val
                bestQEnd = i
                bestTEnd = j
              }
            } else {
              prev[j] = 0
            }
            diag = temp
          }
        }
        if (bestLen < 2) break
        for (let k = bestQEnd - bestLen; k < bestQEnd; k++) qUsed[k] = true
        for (let k = bestTEnd - bestLen; k < bestTEnd; k++) tUsed[k] = true
        const rawSub = qRun.slice(bestQEnd - bestLen, bestQEnd)
        const cleaned = stripCjkEdgeStopwords(rawSub)
        if (cleaned.length >= 2) {
          matchedPhrases.push(cleaned)
        }
      }
    }
  }

  // Deduplicate overlapping CJK phrases (keep longest unique ones)
  matchedPhrases.sort((a, b) => b.length - a.length)
  const uniquePhrases: string[] = []
  for (const phrase of matchedPhrases) {
    if (uniquePhrases.some(existing => existing.includes(phrase) || phrase.includes(existing))) continue
    uniquePhrases.push(phrase)
    if (phrase.length > maxCjkPhraseLen) maxCjkPhraseLen = phrase.length
    distinctHits++
    if (phrase.length >= 6) {
      score += 74
      if (isCleanCjkCompound(phrase)) strongCjkHit = true
    } else if (phrase.length === 5) {
      score += 66
      if (isCleanCjkCompound(phrase)) strongCjkHit = true
    } else if (phrase.length === 4) {
      if (isCleanCjkCompound(phrase)) {
        score += 60
        strongCjkHit = true
      } else {
        score += 42
      }
    } else if (phrase.length === 3) {
      if (isCleanCjkCompound(phrase)) {
        score += 60
        strongCjkHit = true
      } else {
        score += 32
      }
    } else {
      score += 22
    }
  }

  // 3. Multi-concept corroboration bonus
  if (distinctHits >= 2) {
    score += 16
  }
  if (distinctHits >= 3) {
    score += 8
  }

  // 4. Target title coverage bonus (when multiple concepts or strong phrase match and cover >= 50% of target)
  const targetConceptCount = Math.max(1, target.latin.size + target.cjkRuns.length)
  if ((distinctHits >= 2 || strongCjkHit) && distinctHits / targetConceptCount >= 0.5) {
    score += 10
  }

  // 5. Minimum evidence gate: single short generic token must NEVER cross MATCH_SCORE_THRESHOLD
  const passesGate = distinctHits >= 2 || strongCjkHit || strongLatinHit
  if (!passesGate) {
    score = Math.min(score, MATCH_SCORE_THRESHOLD - 10)
  }

  return {
    score: Math.min(95, score),
    distinctHits,
    maxCjkPhraseLen,
    strongLatinHit
  }
}

// MARK: - Read-Only Orca Chrome SQLite & Active Context Adapter

export function defaultOrcaChromeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ORCA_DECK_ORCA_CHROME_DIR?.trim()
  if (override) return override
  return join(homedir(), 'Library', 'Application Support', 'orca-chrome')
}

export function readOrcaChromeStore(options: {
  dir?: string
  sqlitePath?: string
  activeContextPath?: string
  now?: number
} = {}): OrcaChromeReadResult {
  const dir = options.dir ?? defaultOrcaChromeDir()
  const sqlitePath = options.sqlitePath ?? join(dir, 'exploration.sqlite')
  const activeContextPath = options.activeContextPath ?? join(dir, 'active-context.json')
  const now = options.now ?? Date.now()

  let activeContext: OrcaChromeActiveContext | null = null
  try {
    if (existsSync(activeContextPath)) {
      const st = statSync(activeContextPath)
      if (st.isFile() && st.size <= 64 * 1024) {
        const parsed = JSON.parse(readFileSync(activeContextPath, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const title = typeof parsed.title === 'string' ? parsed.title.trim() : ''
          const url = typeof parsed.url === 'string' ? parsed.url.trim() : null
          const updatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
            ? parsed.updatedAt
            : st.mtimeMs
          // Only honor active-context.json if updated within the last 30 minutes
          if ((title || url) && now - updatedAt <= 30 * 60_000) {
            activeContext = { title, url, updatedAt }
          }
        }
      }
    }
  } catch {
    activeContext = null
  }

  const knowledge: KnowledgeEntry[] = []
  if (!existsSync(sqlitePath)) {
    return { knowledge, activeContext }
  }

  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(sqlitePath, { readOnly: true })
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: string }>)
        .map(r => r.name)
        .filter((n): n is string => typeof n === 'string')
    )

    const getColumns = (table: string): Set<string> => {
      try {
        const rows = db!.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>
        return new Set(rows.map(r => r.name).filter((n): n is string => typeof n === 'string'))
      } catch {
        return new Set()
      }
    }

    // 1. topics table (real orca-chrome schema)
    if (tables.has('topics')) {
      const cols = getColumns('topics')
      if (cols.has('title')) {
        const selectParts = [
          cols.has('id') ? 'id' : 'rowid AS id',
          'title',
          cols.has('intent') ? 'intent' : "'' AS intent",
          cols.has('keywords') ? 'keywords' : "'[]' AS keywords",
          cols.has('updated_at') ? 'updated_at' : '0 AS updated_at'
        ]
        const orderBy = cols.has('updated_at') ? 'ORDER BY updated_at DESC' : 'ORDER BY id DESC'
        const rows = db.prepare(`SELECT ${selectParts.join(', ')} FROM topics ${orderBy} LIMIT 60`).all() as Array<Record<string, unknown>>
        for (const row of rows) {
          const title = typeof row.title === 'string' ? row.title.trim() : ''
          if (!title) continue
          let keywords: string[] = []
          if (typeof row.keywords === 'string') {
            try {
              const parsed = JSON.parse(row.keywords)
              if (Array.isArray(parsed)) keywords = parsed.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
            } catch {
              keywords = row.keywords.split(/[,，\s]+/).filter(Boolean)
            }
          }
          knowledge.push({
            id: `topic:${row.id}`,
            title: truncateText(title, 48),
            subtitle: typeof row.intent === 'string' && row.intent.trim() ? truncateText(row.intent, 48) : '知识主题',
            keywords,
            updatedAt: typeof row.updated_at === 'number' ? row.updated_at : undefined
          })
        }
      }
    }

    // 2. nodes table (real orca-chrome schema: saved notes/pages/quotes)
    if (tables.has('nodes')) {
      const cols = getColumns('nodes')
      if (cols.has('title')) {
        const selectParts = [
          cols.has('id') ? 'id' : 'rowid AS id',
          'title',
          cols.has('summary') ? 'summary' : "'' AS summary",
          cols.has('note') ? 'note' : "'' AS note",
          cols.has('url') ? 'url' : 'NULL AS url',
          cols.has('created') ? 'created' : '0 AS created'
        ]
        const orderBy = cols.has('created') ? 'ORDER BY created DESC' : 'ORDER BY id DESC'
        const rows = db.prepare(`SELECT ${selectParts.join(', ')} FROM nodes ${orderBy} LIMIT 120`).all() as Array<Record<string, unknown>>
        for (const row of rows) {
          const title = typeof row.title === 'string' ? row.title.trim() : ''
          if (!title) continue
          const subRaw = (typeof row.summary === 'string' && row.summary.trim())
            ? row.summary
            : (typeof row.note === 'string' && row.note.trim() ? row.note : '知识图谱已读')
          knowledge.push({
            id: `node:${row.id}`,
            title: truncateText(title, 48),
            subtitle: truncateText(subRaw, 48),
            url: typeof row.url === 'string' ? normalizeUrl(row.url) : null,
            updatedAt: typeof row.created === 'number' ? row.created : undefined
          })
        }
      }
    }

    // 3. trail_steps table (real orca-chrome exploration steps; prefer trails.updated order when available)
    if (tables.has('trail_steps')) {
      const cols = getColumns('trail_steps')
      if (cols.has('title')) {
        const hasTrails = tables.has('trails')
        const trailCols = hasTrails ? getColumns('trails') : new Set<string>()
        let rows: Array<Record<string, unknown>>
        if (hasTrails && trailCols.has('id') && trailCols.has('head') && trailCols.has('updated') && cols.has('trail')) {
          rows = db.prepare(`
            SELECT
              ts.id AS id,
              ts.title AS title,
              ${cols.has('summary') ? 'ts.summary' : "''"} AS summary,
              ${cols.has('url') ? 'ts.url' : 'NULL'} AS url,
              COALESCE(tr.updated, 0) AS updated_at
            FROM trail_steps ts
            LEFT JOIN trails tr ON tr.id = ts.trail
            ORDER BY COALESCE(tr.updated, 0) DESC, ts.id DESC
            LIMIT 80
          `).all() as Array<Record<string, unknown>>
          // Active context from most recently updated trail's head step
          if (!activeContext) {
            const headRow = db.prepare(`
              SELECT
                ts.title AS title,
                ${cols.has('url') ? 'ts.url' : 'NULL'} AS url,
                tr.updated AS updated_at
              FROM trails tr
              JOIN trail_steps ts ON ts.id = tr.head
              ORDER BY tr.updated DESC
              LIMIT 1
            `).get() as Record<string, unknown> | undefined
            if (headRow) {
              const latestTitle = typeof headRow.title === 'string' ? headRow.title.trim() : ''
              const latestUrl = typeof headRow.url === 'string' ? headRow.url.trim() : null
              const updatedAt = typeof headRow.updated_at === 'number' ? headRow.updated_at : undefined
              if (latestTitle || latestUrl) {
                activeContext = { title: latestTitle, url: latestUrl, updatedAt }
              }
            }
          }
        } else {
          const selectParts = [
            cols.has('id') ? 'id' : 'rowid AS id',
            'title',
            cols.has('summary') ? 'summary' : "'' AS summary",
            cols.has('url') ? 'url' : 'NULL AS url'
          ]
          rows = db.prepare(`SELECT ${selectParts.join(', ')} FROM trail_steps ORDER BY id DESC LIMIT 80`).all() as Array<Record<string, unknown>>
        }
        for (const row of rows) {
          const title = typeof row.title === 'string' ? row.title.trim() : ''
          if (!title) continue
          knowledge.push({
            id: `step:${row.id}`,
            title: truncateText(title, 48),
            subtitle: typeof row.summary === 'string' && row.summary.trim() ? truncateText(row.summary, 48) : '深度探索路径',
            url: typeof row.url === 'string' ? normalizeUrl(row.url) : null,
            updatedAt: typeof row.updated_at === 'number' && row.updated_at > 0 ? row.updated_at : undefined
          })
        }
        // Fallback active context when active-context.json is absent: most recent trail step
        if (!activeContext && rows.length > 0) {
          const latest = rows[0]
          const latestTitle = typeof latest.title === 'string' ? latest.title.trim() : ''
          const latestUrl = typeof latest.url === 'string' ? latest.url.trim() : null
          if (latestTitle || latestUrl) {
            activeContext = { title: latestTitle, url: latestUrl }
          }
        }
      }
    }

    // Fallback active context to latest node or topic if trail_steps had none
    if (!activeContext && knowledge.length > 0) {
      const freshest = [...knowledge].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]
      if (freshest) {
        const kwSuffix = freshest.keywords?.length ? ` ${freshest.keywords.slice(0, 6).join(' ')}` : ''
        activeContext = {
          title: `${freshest.title}${kwSuffix}`.trim(),
          url: freshest.url ?? null,
          updatedAt: freshest.updatedAt
        }
      }
    }

    // 4. Generic fallback tables (`items` / `notes` / `pages`) if present in simplified/custom schemas
    for (const table of ['notes', 'pages', 'items'] as const) {
      if (!tables.has(table)) continue
      const cols = getColumns(table)
      if (!cols.has('title')) continue
      const selectParts = [
        cols.has('id') ? 'id' : 'rowid AS id',
        'title',
        cols.has('summary') ? 'summary' : cols.has('content') ? 'content AS summary' : "'' AS summary",
        cols.has('url') ? 'url' : 'NULL AS url'
      ]
      const rows = db.prepare(`SELECT ${selectParts.join(', ')} FROM ${table} ORDER BY id DESC LIMIT 60`).all() as Array<Record<string, unknown>>
      for (const row of rows) {
        const title = typeof row.title === 'string' ? row.title.trim() : ''
        if (!title) continue
        knowledge.push({
          id: `${table}:${row.id}`,
          title: truncateText(title, 48),
          subtitle: typeof row.summary === 'string' && row.summary.trim() ? truncateText(row.summary, 48) : '知识库条目',
          url: typeof row.url === 'string' ? normalizeUrl(row.url) : null
        })
      }
    }
  } catch {
    // Gracefully degrade on SQLITE_BUSY, permission error, or schema mismatch — never crash or write.
  } finally {
    try { db?.close() } catch { /* ignore close errors */ }
  }

  return { knowledge, activeContext }
}

// MARK: - Main Zero-Token Matcher

const KIND_ORDER: Record<ContextMatchKind, number> = {
  item: 0,
  signal: 1,
  session: 2,
  knowledge: 3
}

function summarizeReason(matches: readonly ContextMatchCard[]): string {
  if (matches.length === 0) return ''
  const top = matches[0]
  const kinds = new Set(matches.map(m => m.kind))
  const parts: string[] = []
  if (kinds.has('item')) parts.push('事项')
  if (kinds.has('signal')) parts.push('态势')
  if (kinds.has('session')) parts.push('会话')
  if (kinds.has('knowledge')) parts.push('知识图谱')
  return `关联 ${parts.join(' / ')} · ${top.reason}`
}

export function matchContext(signal: RawContextSignal, corpus: ContextMatchCorpus): ContextMatchResult {
  const sourceApp = sourceAppForKind(signal.sourceKind)
  const empty: ContextMatchResult = {
    sourceApp,
    sourceKind: signal.sourceKind,
    reason: '',
    matches: []
  }

  // Hard privacy guard: skip incognito windows immediately
  if (signal.incognito) return empty

  let rawTitle = (signal.windowTitle ?? '').trim()
  let normalizedUrl = normalizeUrl(signal.url)

  // Filter Lark main window (belt-and-suspenders on server side too)
  if (signal.sourceKind === 'lark-doc') {
    const lowerTitle = rawTitle.toLowerCase()
    if (!rawTitle || lowerTitle === '飞书' || lowerTitle === 'lark' || lowerTitle === 'feishu') {
      return empty
    }
  }

  // Orca Chrome's native window title is often just "Orca Chrome".
  // Never drop it as a generic title — hydrate from the freshest knowledge/reading entry when available.
  let implicitOrcaChromeEntry: KnowledgeEntry | null = null
  if (signal.sourceKind === 'orca-chrome' && isGenericOrcaChromeTitle(rawTitle) && !normalizedUrl) {
    if (corpus.knowledge.length === 0) return empty
    const ranked = [...corpus.knowledge].sort((a, b) => {
      const timeDiff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      if (timeDiff !== 0) return timeDiff
      const rank = (id: string) => (id.startsWith('step:') ? 0 : id.startsWith('node:') ? 1 : 2)
      return rank(a.id) - rank(b.id)
    })
    implicitOrcaChromeEntry = ranked[0] ?? null
    if (!implicitOrcaChromeEntry) return empty
    const kwText = implicitOrcaChromeEntry.keywords?.length
      ? ` ${implicitOrcaChromeEntry.keywords.slice(0, 6).join(' ')}`
      : ''
    rawTitle = `${implicitOrcaChromeEntry.title}${kwText}`.trim()
    normalizedUrl = normalizeUrl(implicitOrcaChromeEntry.url)
  }

  // Skip empty context
  if (!rawTitle && !normalizedUrl) return empty

  const cleanedTitle = cleanWindowTitle(rawTitle)
  const titleTokens = extractTokens(cleanedTitle)
  const urlTokens = extractUrlPathTokens(normalizedUrl)
  const queryTokens = mergeTokens(titleTokens, urlTokens)

  const itemNumberAnchors = new Set(extractItemNumberAnchors(signal, normalizedUrl))
  const prMrAnchors = extractPrMrAnchors(normalizedUrl, rawTitle)

  const candidates = new Map<string, ContextMatchCard>()
  const upsert = (card: ContextMatchCard) => {
    const existing = candidates.get(card.id)
    if (!existing || card.score > existing.score) {
      candidates.set(card.id, card)
    }
  }

  // 1. Match WorkItems (richest metadata: title, links, stage, nextStep)
  const matchedItemNumbers = new Set<number>()
  for (const wi of corpus.workItems) {
    let bestScore = 0
    let bestReason = ''

    // Anchor A: explicit item:N or Orca-context #N
    if (itemNumberAnchors.has(wi.number)) {
      bestScore = 110
      bestReason = '事项编号命中'
    }

    // Anchor B: PR/MR dual-match (repo + number)
    if (bestScore < 105 && prMrAnchors.length > 0) {
      const hitPr = prMrAnchors.some(anchor =>
        matchesPrMrAnchor(anchor, [wi.title, wi.description, wi.chatTitle, wi.nextStep], wi.links)
      )
      if (hitPr) {
        bestScore = 105
        bestReason = 'PR/MR 双重命中'
      }
    }

    // Anchor C: Normalized URL exact / prefix match against links
    if (bestScore < 100 && normalizedUrl && wi.links.length > 0) {
      for (const link of wi.links) {
        const urlHit = matchUrls(normalizedUrl, link.ref)
        if (urlHit === 'exact' && bestScore < 100) {
          bestScore = 100
          bestReason = '链接精确命中'
        } else if (urlHit === 'prefix' && bestScore < 88) {
          bestScore = 88
          bestReason = '同文档路径命中'
        }
      }
    }

    // Weighted keyword matching
    if (bestScore < MATCH_SCORE_THRESHOLD) {
      const titleScore = scoreKeywordOverlap(queryTokens, extractTokens(wi.title))
      let kwScore = titleScore.score
      if (wi.links.length > 0) {
        const linkText = wi.links.map(l => l.title ?? '').join(' ')
        if (linkText.trim()) {
          const linkScore = scoreKeywordOverlap(queryTokens, extractTokens(linkText))
          kwScore = Math.max(kwScore, Math.round(linkScore.score * 0.9))
        }
      }
      const extraText = `${wi.stage} ${wi.nextStep}`.trim()
      if (extraText) {
        const extraScore = scoreKeywordOverlap(queryTokens, extractTokens(extraText))
        kwScore = Math.max(kwScore, Math.round(extraScore.score * 0.72))
      }
      if (wi.isOpen && kwScore >= MATCH_SCORE_THRESHOLD) {
        kwScore = Math.min(96, kwScore + 4)
      }
      if (kwScore > bestScore) {
        bestScore = kwScore
        bestReason = '关键词高相关'
      }
    }

    if (bestScore >= MATCH_SCORE_THRESHOLD) {
      matchedItemNumbers.add(wi.number)
      upsert({
        id: `item:${wi.number}`,
        kind: 'item',
        title: truncateText(`#${wi.number} ${wi.title}`, 48),
        subtitle: truncateText(`${wi.botName}${wi.stage ? ` · ${wi.stage}` : ''}`, 40),
        reason: bestReason,
        score: bestScore,
        itemNumber: wi.number,
        focus: wi.focus
      })
    }
  }

  // 2. Match pending Items not already covered by WorkItems
  for (const it of corpus.items) {
    if (matchedItemNumbers.has(it.number)) continue
    let bestScore = 0
    let bestReason = ''
    if (itemNumberAnchors.has(it.number)) {
      bestScore = 110
      bestReason = '事项编号命中'
    } else if (prMrAnchors.length > 0 && prMrAnchors.some(a => matchesPrMrAnchor(a, [it.title], []))) {
      bestScore = 105
      bestReason = 'PR/MR 双重命中'
    } else {
      const kw = scoreKeywordOverlap(queryTokens, extractTokens(it.title))
      bestScore = kw.score
      bestReason = '关键词高相关'
    }
    if (bestScore >= MATCH_SCORE_THRESHOLD) {
      upsert({
        id: `item:${it.number}`,
        kind: 'item',
        title: truncateText(`#${it.number} ${it.title}`, 48),
        subtitle: truncateText(`${it.owner} · 待拍板`, 40),
        reason: bestReason,
        score: bestScore,
        itemNumber: it.number,
        focus: it.focus
      })
    }
  }

  // 3. Match Deck Signals
  for (const sig of corpus.signals) {
    let bestScore = 0
    let bestReason = ''
    if (normalizedUrl && sig.deepLink) {
      const urlHit = matchUrls(normalizedUrl, sig.deepLink)
      if (urlHit === 'exact') {
        bestScore = 100
        bestReason = '链接精确命中'
      } else if (urlHit === 'prefix') {
        bestScore = 88
        bestReason = '同文档路径命中'
      }
    }
    if (bestScore < MATCH_SCORE_THRESHOLD) {
      const titleScore = scoreKeywordOverlap(queryTokens, extractTokens(sig.title))
      const headlineScore = scoreKeywordOverlap(queryTokens, extractTokens(sig.headline))
      const combined = Math.max(titleScore.score, Math.round(headlineScore.score * 0.78))
      if (combined > bestScore) {
        bestScore = combined
        bestReason = '态势关键词命中'
      }
    }
    if (bestScore >= MATCH_SCORE_THRESHOLD) {
      upsert({
        id: `signal:${sig.id}`,
        kind: 'signal',
        title: truncateText(sig.title, 48),
        subtitle: truncateText(`${sig.group} · ${sig.headline}`, 40),
        reason: bestReason,
        score: bestScore,
        signalId: sig.id,
        itemNumber: sig.itemNumber
      })
    }
  }

  // 4. Match Bot & Standalone Sessions
  const allSessions: Array<{ session: Session; botId?: string; owner: string }> = [
    ...corpus.bots.flatMap(b => b.sessions.map(session => ({ session, botId: b.id, owner: b.name }))),
    ...corpus.standalone.map(session => ({ session, botId: undefined, owner: '独立工作区' }))
  ]
  for (const entry of allSessions) {
    const title = entry.session.title.trim()
    if (title.length < 4) continue
    let bestScore = 0
    let bestReason = ''
    if (prMrAnchors.length > 0 && prMrAnchors.some(a => matchesPrMrAnchor(a, [title], []))) {
      bestScore = 102
      bestReason = 'PR/MR 双重命中'
    } else {
      const kw = scoreKeywordOverlap(queryTokens, extractTokens(title))
      bestScore = kw.score
      bestReason = '会话主题相关'
    }
    if (bestScore >= MATCH_SCORE_THRESHOLD) {
      upsert({
        id: `session:${entry.botId ?? 'standalone'}:${entry.session.key}`,
        kind: 'session',
        title: truncateText(title, 48),
        subtitle: truncateText(entry.owner, 40),
        reason: bestReason,
        score: bestScore,
        botId: entry.botId,
        focus: entry.session.focus
      })
    }
  }

  // 5. Match Knowledge Base (`orca-chrome` read-only entries)
  for (const kn of corpus.knowledge) {
    let bestScore = 0
    let bestReason = ''
    if (normalizedUrl && kn.url) {
      const urlHit = matchUrls(normalizedUrl, kn.url)
      if (urlHit === 'exact') {
        bestScore = 98
        bestReason = '知识图谱已读'
      } else if (urlHit === 'prefix') {
        bestScore = 86
        bestReason = '知识路径相关'
      }
    }
    if (bestScore < MATCH_SCORE_THRESHOLD) {
      const titleTokensK = extractTokens(kn.title)
      const kwText = (kn.keywords ?? []).join(' ')
      const combinedTarget = kwText ? mergeTokens(titleTokensK, extractTokens(kwText)) : titleTokensK
      const titleScore = scoreKeywordOverlap(queryTokens, combinedTarget)
      let kwScore = titleScore.score
      if (kn.subtitle) {
        const subScore = scoreKeywordOverlap(queryTokens, extractTokens(kn.subtitle))
        kwScore = Math.max(kwScore, Math.round(subScore.score * 0.72))
      }
      if (kwScore > bestScore) {
        bestScore = kwScore
        bestReason = '知识图谱相关'
      }
    }
    if (bestScore >= MATCH_SCORE_THRESHOLD) {
      upsert({
        id: `knowledge:${kn.id}`,
        kind: 'knowledge',
        title: truncateText(kn.title, 48),
        subtitle: kn.subtitle ? truncateText(kn.subtitle, 40) : 'Orca Chrome 知识图谱',
        reason: bestReason,
        score: bestScore
      })
    }
  }

  // If Orca Chrome was hydrated from its freshest reading/topic entry and nothing else scored higher,
  // still surface that active reading entry as a knowledge card.
  if (implicitOrcaChromeEntry && !candidates.has(`knowledge:${implicitOrcaChromeEntry.id}`)) {
    upsert({
      id: `knowledge:${implicitOrcaChromeEntry.id}`,
      kind: 'knowledge',
      title: truncateText(implicitOrcaChromeEntry.title, 48),
      subtitle: implicitOrcaChromeEntry.subtitle ? truncateText(implicitOrcaChromeEntry.subtitle, 40) : 'Orca Chrome 最近阅读',
      reason: '最近阅读上下文',
      score: 82
    })
  }

  const sorted = [...candidates.values()]
    .sort((a, b) =>
      b.score - a.score
      || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
      || a.title.localeCompare(b.title, 'zh-Hans-CN')
    )
    .slice(0, MAX_CONTEXT_MATCHES)

  if (sorted.length === 0) return empty

  return {
    sourceApp,
    sourceKind: signal.sourceKind,
    reason: summarizeReason(sorted),
    matches: sorted
  }
}
