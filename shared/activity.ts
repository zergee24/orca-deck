import { STALL_THRESHOLD_MS, type Session } from './types.ts'

export type ActionCategory = {
  full: string
  verb: string
  sessionLabel: string
}

const THINKING: ActionCategory = { full: '模型思考生成中', verb: '思考生成', sessionLabel: '思考生成中' }
const TERMINAL: ActionCategory = { full: '正在执行终端命令', verb: '执行终端', sessionLabel: '执行终端命令' }
const READ: ActionCategory = { full: '正在读取文件', verb: '读取文件', sessionLabel: '读取文件' }
const EDIT: ActionCategory = { full: '正在修改代码', verb: '修改代码', sessionLabel: '修改代码' }
const SEARCH: ActionCategory = { full: '正在检索代码/资料', verb: '检索', sessionLabel: '检索代码/资料' }
const SUBAGENT: ActionCategory = { full: '正在协调子代理', verb: '协调子代理', sessionLabel: '协调子代理' }
const TOOL: ActionCategory = { full: '正在调用工具', verb: '调用工具', sessionLabel: '调用工具' }

export function classifyToolAction(toolName?: string | null): ActionCategory {
  const raw = typeof toolName === 'string' ? toolName.trim().toLowerCase() : ''
  if (!raw) return THINKING

  // MCP / browser / GUI automation tools
  if (
    raw.startsWith('mcp_')
    || raw.startsWith('mcp:')
    || raw.startsWith('mcp/')
    || raw.includes('chrome-devtools')
    || raw.includes('browser')
    || raw.includes('playwright')
    || raw.includes('puppeteer')
    || raw.includes('computer')
    || raw.includes('screenshot')
  ) {
    return TOOL
  }

  // Strip optional namespace prefix (e.g. "default_api:run_command", "functions.exec_command")
  const name = raw.replace(/^.*[:/.]/, '')

  // Terminal / shell execution
  if (
    name === 'execute'
    || name === 'shell'
    || name === 'bash'
    || name === 'terminal'
    || name === 'run_command'
    || name === 'exec_command'
    || name === 'command_status'
    || name === 'send_command_input'
    || name === 'write_stdin'
    || name === 'manage_task'
    || name.includes('shell')
    || name.includes('terminal')
    || name.includes('command')
  ) {
    return TERMINAL
  }

  // Subagent / orchestration / swarm coordination
  if (
    name === 'invoke_subagent'
    || name === 'define_subagent'
    || name === 'manage_subagents'
    || name === 'send_message'
    || name === 'orchestration'
    || name === 'swarm'
    || name === 'run_workflow'
    || name === 'delegate_task'
    || name === 'spawn_agent'
    || name.includes('subagent')
    || name.includes('orchestration')
    || name.includes('swarm')
    || name.includes('delegate')
  ) {
    return SUBAGENT
  }

  // File / code editing & writing
  if (
    name === 'edit_file'
    || name === 'write_file'
    || name === 'write_to_file'
    || name === 'apply_patch'
    || name === 'patch'
    || name === 'replace_file_content'
    || name === 'multi_replace_file_content'
    || name === 'str_replace'
    || name === 'edit'
    || name === 'write'
    || name.includes('edit')
    || name.includes('write')
    || name.includes('patch')
    || name.includes('replace')
  ) {
    return EDIT
  }

  // Code / web search & retrieval
  if (
    name === 'search'
    || name === 'grep'
    || name === 'grep_search'
    || name === 'find_by_name'
    || name === 'find_files'
    || name === 'glob'
    || name === 'ripgrep'
    || name === 'search_web'
    || name === 'web_search'
    || name === 'read_url_content'
    || name === 'fetch'
    || name.includes('search')
    || name.includes('grep')
    || name.includes('find')
    || name.includes('glob')
  ) {
    return SEARCH
  }

  // File reading & directory inspection
  if (
    name === 'read_file'
    || name === 'view_file'
    || name === 'view_file_outline'
    || name === 'view_code_item'
    || name === 'read'
    || name === 'cat'
    || name === 'list'
    || name === 'list_dir'
    || name === 'ls'
    || name.includes('read_file')
    || name.includes('view_file')
  ) {
    return READ
  }

  return TOOL
}

export function toolActionLabel(toolName?: string | null): string {
  return classifyToolAction(toolName).full
}

export function toolActionSessionLabel(toolName?: string | null): string {
  return classifyToolAction(toolName).sessionLabel
}

export function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(ms) ? ms : 0))
  const totalSec = Math.floor(safe / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) return `${totalMin}m`
  const hours = Math.floor(totalMin / 60)
  const mins = totalMin % 60
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
}

export function sessionElapsedMs(session: Pick<Session, 'light' | 'startedAt'>, now: number): number | null {
  if (session.light !== 'running' || session.startedAt === undefined || !Number.isFinite(session.startedAt)) return null
  return Math.max(0, now - session.startedAt)
}

export function sessionSilentMs(session: Pick<Session, 'light' | 'activityAt' | 'at' | 'startedAt'>, now: number): number | null {
  if (session.light !== 'running') return null
  const ref = session.activityAt ?? session.at ?? session.startedAt
  if (ref === undefined || !Number.isFinite(ref)) return null
  return Math.max(0, now - ref)
}

export function isSessionStalled(
  session: Pick<Session, 'light' | 'stalled' | 'activityAt' | 'at' | 'startedAt'>,
  now: number,
  thresholdMs = STALL_THRESHOLD_MS
): boolean {
  if (session.light !== 'running') return false
  if (session.stalled === true) return true
  const ref = session.activityAt
  if (ref === undefined || !Number.isFinite(ref)) return false
  return now - ref >= thresholdMs
}

export function botMaxRunningElapsedMs(sessions: readonly Session[], now: number): number | null {
  let maxMs: number | null = null
  for (const s of sessions) {
    const ms = sessionElapsedMs(s, now)
    if (ms !== null && (maxMs === null || ms > maxMs)) maxMs = ms
  }
  return maxMs
}

export function botStalledSilentMs(
  sessions: readonly Session[],
  now: number,
  thresholdMs = STALL_THRESHOLD_MS
): number | null {
  let maxSilent: number | null = null
  for (const s of sessions) {
    if (!isSessionStalled(s, now, thresholdMs)) continue
    const silent = sessionSilentMs(s, now) ?? thresholdMs
    if (maxSilent === null || silent > maxSilent) maxSilent = silent
  }
  return maxSilent
}

export type RunningBotSummary = {
  stalled: boolean
  silentMs: number | null
  elapsedMs: number | null
  label: string
}

export function summarizeRunningBot(
  sessions: readonly Session[],
  now: number,
  thresholdMs = STALL_THRESHOLD_MS
): RunningBotSummary {
  const running = sessions.filter(s => s.light === 'running')
  if (!running.length) return { stalled: false, silentMs: null, elapsedMs: null, label: '空闲' }

  const stalledSilent = botStalledSilentMs(running, now, thresholdMs)
  const maxElapsed = botMaxRunningElapsedMs(running, now)
  if (stalledSilent !== null) {
    return {
      stalled: true,
      silentMs: stalledSilent,
      elapsedMs: maxElapsed,
      label: `疑似卡顿 · ${formatDuration(stalledSilent)} 无进展`
    }
  }

  if (running.length === 1) {
    const s = running[0]
    const action = s.actionLabel || toolActionLabel(s.toolName)
    return {
      stalled: false,
      silentMs: null,
      elapsedMs: maxElapsed,
      label: maxElapsed !== null ? `${action} · ${formatDuration(maxElapsed)}` : action
    }
  }

  const ordered = [...running].sort((a, b) => (b.activityAt ?? b.at ?? 0) - (a.activityAt ?? a.at ?? 0))
  const verbs: string[] = []
  for (const s of ordered) {
    const verb = classifyToolAction(s.toolName).verb
    if (!verbs.includes(verb)) verbs.push(verb)
    if (verbs.length >= 2) break
  }
  const verbPart = verbs.join('/')
  return {
    stalled: false,
    silentMs: null,
    elapsedMs: maxElapsed,
    label: maxElapsed !== null
      ? `${running.length} 路并行 · ${verbPart} · ${formatDuration(maxElapsed)}`
      : `${running.length} 路并行 · ${verbPart}`
  }
}
