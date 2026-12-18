import { Orca, type Run } from '../server/cli.ts'
export const chat = '28e60745-703b-49e6-acda-2b40280438f8'
export const bot = { id: 'test-bot-id', name: '隔离草稿桩' }
export const worktree = '72fed687-c0ca-4492-9fa9-f23c4d241070::/tmp/test'
export function item(version = 3, status = 'needs_you', question = true) {
  return {
    uid: 'test-item', title: '隔离测试事项', number: 1701, owner: { name: bot.name, botId: bot.id },
    chat: { id: chat }, version, status, lastEventId: 'e' + version, updatedAt: Date.now(),
    question: question ? { eventId: 'q' + version, text: '完整原题', decisions: [
      { question: '选哪些？', replies: [{ label: '甲', detail: '细节甲', recommended: true }, { label: '乙' }], multi: true },
      { question: '原因？', replies: [{ label: '已核对' }] }
    ] } : { eventId: 'q' + version, text: '只有评论' }
  }
}
export const result = (data: unknown): Run => ({ code: 0, signal: null, stdout: JSON.stringify({ ok: true, result: data }) })
export function stub(initialBots = [bot], initialWorktrees: unknown[] = [
  { workspaceKind: 'git', worktreeId: worktree, displayName: '独立测试工作区', sidebarStatus: 'working', agents: [] }
], rateLimits: Record<string, unknown> = {}) {
  let bots = [...initialBots]
  let worktrees = [...initialWorktrees]
  let otherBots: typeof initialBots | undefined = initialBots
  let botListCalls = 0
  let record = item()
  let listing: 'normal' | 'truncated' | 'paginate' = 'normal'
  let send = result({ messageId: 'test-message' })
  let body: string | undefined
  let argv: string[] | undefined
  let calls = 0
  const cli = new Orca(async (program, args, input) => {
    if (program.endsWith('ioreg')) return { stdout: '', code: 0, signal: null }
    if (!program.endsWith('orca')) return { stdout: '', code: 0, signal: null }
    if (args[0] === 'worktree') return result({
      worktrees, truncated: false, ...(otherBots ? { otherBots } : {})
    })
    if (args[0] === 'automations') return result({ automations: [] })
    if (args[0] === 'account') return result({ rateLimits })
    if (args[0] === 'orchestration' && args[1] === 'send') { calls++; body = input; argv = args; return send }
    if (args[0] === 'orchestration' && args[1] === 'run-list') return result({ runs: [] })
    if (args[0] === 'orchestration' && args[1] === 'task-list') return result({ tasks: [] })
    if (args[0] === 'bot' && args[1] === 'work' && args[2] === 'list') return result({ items: [] })
    if (args[1] === 'list') { botListCalls++; return result({ bots }) }
    if (args[1] === 'chats') return result({ chats: [{ id: chat, closed: false }] })
    if (args[2] === 'show') return result({ item: record, events: [] })
    if (args[2] === 'list') {
      const owner = bots.find(entry => entry.name === args[args.indexOf('--bot') + 1])
      const allMode = args.includes('--all')
      if (owner && owner.id !== bot.id) return result({ botId: owner.id, items: [], counts: {} })
      if (listing === 'truncated') return result({ botId: bot.id, items: [], counts: {}, truncated: true })
      if (listing === 'paginate') return args.includes('--cursor')
        ? result({ botId: bot.id, items: [{ ...item(), uid: 'second', number: 1702 }], counts: { needs_you: 2 } })
        : result({ botId: bot.id, items: [item()], counts: { needs_you: 2 }, nextCursor: 'abc' })
      if (allMode) {
        return result({ botId: bot.id, items: [record], counts: { [record.status]: 1 } })
      }
      const pending = record.status === 'needs_you'
      return result({ botId: bot.id, items: pending ? [record] : [], counts: pending ? { needs_you: 1 } : {} })
    }
    throw new Error('unmatched test command')
  })
  return {
    cli, current(value: typeof record) { record = value },
    setBots(value: typeof initialBots, syncOther = true) { bots = [...value]; if (syncOther) otherBots = [...value] },
    setWorktrees(value: unknown[], nextOtherBots?: typeof initialBots) { worktrees = [...value]; if (nextOtherBots !== undefined) otherBots = nextOtherBots },
    listing(value: typeof listing) { listing = value }, response(value: Run) { send = value },
    botListCalls: () => botListCalls,
    captured: () => ({ calls, body, argv })
  }
}
