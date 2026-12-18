import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { Access } from '../server/access.ts'
import { Orca, type Run } from '../server/cli.ts'
import { Deck } from '../server/deck.ts'
import { Web } from '../server/http.ts'
import { aggregateWorkItems, classifyWorkItemTags, isBlockedWaitText } from '../server/items.ts'
import { detailFrom } from '../server/model.ts'
import { TelemetrySampler } from '../server/telemetry.ts'
import {
  beijingDayRange,
  beijingPeriodRange,
  computeWorkBriefing,
  filterWorkItems,
  formatBeijingDate,
  isBeijingToday
} from '../shared/briefing.ts'
import { computeQuestionFingerprint, matches } from '../shared/decision.ts'
import { bot, chat, item, result } from './fixtures.ts'

const okRun = (data: unknown): Run => result(data)
const failRun = (message = 'simulated failure'): Run => ({
  code: 1,
  signal: null,
  stdout: JSON.stringify({ ok: false, error: { message } })
})

test('Issue #1 acceptance: multi-execution item with blocked + needs_decision dedupes openCount to 1 and moves to done_today on close', () => {
  // 2026-06-16 14:00:00 Asia/Shanghai = 2026-06-16T06:00:00Z
  const now = Date.parse('2026-06-16T06:00:00Z')
  const rawItem = {
    uid: 'uid-alpha',
    number: 2001,
    owner: { botId: 'bot-a', name: '规划助手' },
    title: '合成测试：跨模块契约升级',
    description: '需要确认变更范围并处理构建异常',
    doneMeans: '完成评审并合并验证',
    status: 'needs_you',
    chat: { id: chat, title: '主线会话' },
    question: {
      eventId: 'q5',
      text: '请选择回滚策略',
      decisions: [
        { question: '发布策略？', replies: [{ label: '灰度发布', recommended: true }, { label: '全量发布' }], multi: false }
      ]
    },
    wait: null,
    links: [
      { kind: 'dispatch', ref: 'ctx_exec_1', title: '第一次执行：接口扫描', state: 'completed', agent: 'codex', startedAt: now - 7_200_000, settledAt: now - 5_400_000 },
      { kind: 'dispatch', ref: 'ctx_exec_2', title: '第二次执行：集成验证', state: 'failed', agent: 'codex', startedAt: now - 3_600_000, settledAt: now - 1_800_000, reason: '编译失败' }
    ],
    version: 5,
    lastEventId: 'e50',
    createdAt: now - 10_800_000,
    updatedAt: now - 1_800_000,
    lastActivityAt: now - 1_800_000,
    closedAt: null
  }

  // Feed the same raw item twice plus matching bot work & orchestration tasks to verify strict dedup
  const aggregated = aggregateWorkItems({
    rawItems: [rawItem, { ...rawItem, version: 4 }],
    rawWorks: [
      { botId: 'bot-a', botName: '规划助手', id: 'w-2', dispatchId: 'ctx_exec_2', title: '第二次执行：集成验证', state: 'failed', agent: 'codex', startedAt: now - 3_600_000 }
    ],
    rawRuns: [
      {
        id: 'run_synth_1',
        objective: '契约升级编排目标 item:2001',
        createdAt: now - 7_200_000,
        updatedAt: now - 1_800_000,
        tasks: [
          { id: 't1', title: '步骤 1：接口扫描', status: 'completed', dispatchId: 'ctx_exec_1', createdAt: now - 7_200_000, completedAt: now - 5_400_000 },
          { id: 't2', title: '步骤 2：集成验证', status: 'failed', dispatchId: 'ctx_exec_2', createdAt: now - 3_600_000 }
        ]
      }
    ],
    now
  })

  assert.equal(aggregated.workItems.length, 1)
  const record = aggregated.workItems[0]
  assert.equal(record.executions.length, 2)
  assert.equal(record.failedCount, 1)
  assert.deepEqual(record.stepProgress, { completed: 1, total: 2 })
  assert.equal(record.tags.includes('blocked'), true)
  assert.equal(record.tags.includes('needs_decision'), true)
  assert.equal(record.tags.includes('dispatched'), true)

  // Filtering either 'blocked' or 'needs_decision' hits this item, while openCount is strictly 1
  assert.equal(filterWorkItems(aggregated.workItems, { tag: 'blocked' }).length, 1)
  assert.equal(filterWorkItems(aggregated.workItems, { tag: 'needs_decision' }).length, 1)
  assert.equal(aggregated.summary.openCount, 1)
  assert.equal(aggregated.summary.byTag.blocked, 1)
  assert.equal(aggregated.summary.byTag.needs_decision, 1)
  assert.equal(aggregated.summary.todayCompletedCount, 0)

  // Now close the item today (Beijing time)
  const closedAgg = aggregateWorkItems({
    rawItems: [{
      ...rawItem,
      status: 'done',
      version: 6,
      lastEventId: 'e60',
      closedAt: now - 300_000,
      updatedAt: now - 300_000,
      lastActivityAt: now - 300_000
    }],
    now
  })

  assert.equal(closedAgg.summary.openCount, 0)
  assert.equal(closedAgg.summary.todayCompletedCount, 1)
  assert.equal(closedAgg.workItems[0].isOpen, false)
  assert.equal(closedAgg.workItems[0].tags.includes('done_today'), true)
  assert.equal(closedAgg.workItems[0].tags.includes('blocked'), false)

  const briefing = computeWorkBriefing(closedAgg.workItems, [], 'today', now)
  assert.equal(briefing.completed.length, 1)
  assert.equal(briefing.completed[0].number, 2001)
  assert.equal(briefing.updatedOpen.length, 0)
  assert.equal(briefing.carriedOver.length, 0)
})

test('all 8 open status tags, pinned-first sorting, >24h stale detection, and combined keyword+tag filtering', () => {
  const now = Date.parse('2026-06-16T08:00:00Z')
  const hour = 3_600_000

  // Verify needs_confirm (no choice list) vs needs_decision (with choices)
  assert.deepEqual(
    classifyWorkItemTags({
      status: 'needs-you', hasDecisionChoices: false, questionText: '请确认日志', waitText: '', title: '确认事项',
      executions: [], closedAt: null, now
    }),
    ['needs_confirm']
  )
  assert.deepEqual(
    classifyWorkItemTags({
      status: 'planned', hasDecisionChoices: false, questionText: '', waitText: '', title: '新建计划',
      executions: [], closedAt: null, now
    }),
    ['unhandled']
  )

  const rawItems = [
    {
      uid: 'u-old-pinned', number: 3001, owner: { botId: 'b1', name: '开发桩' },
      title: '老旧但置顶的待核实事项', status: 'waiting', version: 2, lastEventId: 'e2',
      wait: { text: '执行完成，待验收回执' },
      links: [{ kind: 'dispatch', ref: 'ctx_done_1', title: '构建', state: 'completed', startedAt: now - 30 * hour, settledAt: now - 28 * hour }],
      createdAt: now - 40 * hour, updatedAt: now - 26 * hour, lastActivityAt: now - 26 * hour, closedAt: null
    },
    {
      uid: 'u-newest', number: 3002, owner: { botId: 'b1', name: '开发桩' },
      title: '最新处理中事项', status: 'in_progress', version: 3, lastEventId: 'e3',
      links: [{ kind: 'dispatch', ref: 'ctx_run_1', title: '跑回归测试', state: 'working', startedAt: now - hour }],
      createdAt: now - 2 * hour, updatedAt: now - 600_000, lastActivityAt: now - 600_000, closedAt: null
    },
    {
      uid: 'u-unhandled', number: 3003, owner: { botId: 'b2', name: '架构桩' },
      title: '待规划事项：缓存治理', status: 'planned', version: 1, lastEventId: 'e1',
      links: [],
      createdAt: now - 25 * hour, updatedAt: now - 25 * hour, lastActivityAt: now - 25 * hour, closedAt: null
    }
  ]

  const { workItems, summary } = aggregateWorkItems({
    rawItems,
    pinnedIds: new Set(['u-old-pinned']),
    now
  })

  // Pinned item floats strictly above newer unpinned item; rest ordered by updatedAt desc
  assert.deepEqual(workItems.map(i => i.number), [3001, 3002, 3003])
  assert.equal(workItems[0].pinned, true)
  assert.equal(workItems[0].staleOver24h, true)
  assert.equal(workItems[1].staleOver24h, false)
  assert.equal(workItems[2].staleOver24h, true)

  assert.equal(workItems[0].tags.includes('waiting_external'), true)
  assert.equal(workItems[0].tags.includes('needs_verify'), true)
  assert.equal(workItems[0].tags.includes('dispatched'), true)
  assert.equal(workItems[1].tags.includes('in_progress'), true)
  assert.equal(workItems[2].tags.includes('unhandled'), true)
  assert.equal(summary.openCount, 3)

  // Keyword + tag combined filter
  assert.deepEqual(
    filterWorkItems(workItems, { tag: 'all_open', query: '缓存' }).map(i => i.number),
    [3003]
  )
  assert.deepEqual(
    filterWorkItems(workItems, { tag: 'in_progress', query: '缓存' }),
    []
  )
  assert.deepEqual(
    filterWorkItems(workItems, { tag: 'all_open', query: '#3002' }).map(i => i.number),
    [3002]
  )
})

test('blocked text fallback ignores patrol log stats (WarnException / 0报错) while catching real blockers & failed workers', () => {
  const now = Date.parse('2026-06-16T08:00:00Z')

  // Benign patrol / observation notes must NEVER false-positive as blocked
  for (const waitText of [
    '等待下轮巡检，当前 0报错，WarnException 已收敛',
    '灰度观察中：WarnException 2 条已忽略，0异常，等待窗口结束',
    '继续观察：0 failed，无异常，待次日复核',
    '未受阻，无阻塞，等待外部发布窗口',
    'not blocked, waiting for external approval',
    'unblocked and queued for next cycle'
  ]) {
    assert.equal(isBlockedWaitText(waitText), false, `should not match blocked: ${waitText}`)
    const tags = classifyWorkItemTags({
      status: 'waiting',
      hasDecisionChoices: false,
      questionText: '',
      waitText,
      title: '巡检观察事项',
      executions: [],
      closedAt: null,
      now
    })
    assert.equal(tags.includes('blocked'), false, `waitText falsely tagged blocked: ${waitText}`)
    assert.equal(tags.includes('waiting_external'), true)
  }

  // Explicit blocking wording in waitText MUST match blocked
  for (const waitText of [
    '执行受阻，等待权限开通',
    '当前阻塞在第三方证书审批',
    '构建流水线卡住，待排查',
    'Task blocked on upstream API key'
  ]) {
    assert.equal(isBlockedWaitText(waitText), true, `should match blocked: ${waitText}`)
    const tags = classifyWorkItemTags({
      status: 'waiting',
      hasDecisionChoices: false,
      questionText: '',
      waitText,
      title: '受阻事项',
      executions: [],
      closedAt: null,
      now
    })
    assert.equal(tags.includes('blocked'), true, `waitText missed blocked: ${waitText}`)
  }

  // Real failed / escalated / blocked worker executions ALWAYS tag blocked even with benign waitText
  const tagsWithFailedExec = classifyWorkItemTags({
    status: 'waiting',
    hasDecisionChoices: false,
    questionText: '',
    waitText: '等待重试，0报错统计',
    title: '关联执行异常事项',
    executions: [{
      id: 'exec-1',
      title: '回归执行',
      state: 'escalated',
      failed: false,
      blocked: true,
      active: false,
      completed: false,
      startedAt: now - 600_000,
      updatedAt: now - 60_000,
      settledAt: null,
      source: 'work'
    }],
    closedAt: null,
    now
  })
  assert.equal(tagsWithFailedExec.includes('blocked'), true)
})

test('Beijing time (Asia/Shanghai UTC+8) midnight boundaries and briefing periods (today/yesterday/week/date)', () => {
  // UTC 2026-06-15T16:30:00Z === 2026-06-16 00:30:00 Asia/Shanghai (Tuesday)
  const utcAfterBjtMidnight = Date.parse('2026-06-15T16:30:00Z')
  // UTC 2026-06-15T15:59:59Z === 2026-06-15 23:59:59 Asia/Shanghai (Monday)
  const utcBeforeBjtMidnight = Date.parse('2026-06-15T15:59:59Z')

  assert.equal(formatBeijingDate(utcAfterBjtMidnight), '2026-06-16')
  assert.equal(formatBeijingDate(utcBeforeBjtMidnight), '2026-06-15')
  assert.equal(isBeijingToday(utcAfterBjtMidnight, utcAfterBjtMidnight), true)
  assert.equal(isBeijingToday(utcBeforeBjtMidnight, utcAfterBjtMidnight), false)

  const dayRange = beijingDayRange('2026-06-16')
  assert.equal(dayRange.start, Date.parse('2026-06-15T16:00:00.000Z'))
  assert.equal(dayRange.end, Date.parse('2026-06-16T15:59:59.999Z'))

  // Sunday check: 2026-06-21 10:00 CST -> Monday of that week is 2026-06-15
  const sundayNow = Date.parse('2026-06-21T02:00:00Z')
  const weekWin = beijingPeriodRange('week', sundayNow)
  assert.equal(weekWin.startDate, '2026-06-15')
  assert.equal(weekWin.endDate, '2026-06-21')

  const now = Date.parse('2026-06-16T04:00:00Z') // 2026-06-16 12:00 CST (Tuesday)
  const { workItems, orchestrationGoals } = aggregateWorkItems({
    rawItems: [
      {
        uid: 'b-done-today', number: 4001, owner: { botId: 'b1', name: '助手A' },
        title: '今日凌晨00:30结项', status: 'done', version: 2, lastEventId: 'e2',
        createdAt: Date.parse('2026-06-14T08:00:00Z'),
        updatedAt: utcAfterBjtMidnight,
        lastActivityAt: utcAfterBjtMidnight,
        closedAt: utcAfterBjtMidnight
      },
      {
        uid: 'b-done-yesterday', number: 4002, owner: { botId: 'b1', name: '助手A' },
        title: '昨日23:59结项', status: 'done', version: 2, lastEventId: 'e2',
        createdAt: Date.parse('2026-06-14T08:00:00Z'),
        updatedAt: utcBeforeBjtMidnight,
        lastActivityAt: utcBeforeBjtMidnight,
        closedAt: utcBeforeBjtMidnight
      },
      {
        uid: 'b-updated-today', number: 4003, owner: { botId: 'b1', name: '助手A' },
        title: '今日更新仍未结', status: 'in_progress', version: 3, lastEventId: 'e3',
        createdAt: Date.parse('2026-06-14T08:00:00Z'),
        updatedAt: now - 1_800_000,
        lastActivityAt: now - 1_800_000,
        closedAt: null
      },
      {
        uid: 'b-carried', number: 4004, owner: { botId: 'b1', name: '助手A' },
        title: '三天前遗留事项', status: 'waiting', version: 2, lastEventId: 'e2',
        createdAt: Date.parse('2026-06-12T08:00:00Z'),
        updatedAt: Date.parse('2026-06-13T08:00:00Z'),
        lastActivityAt: Date.parse('2026-06-13T08:00:00Z'),
        closedAt: null
      }
    ],
    rawRuns: [
      {
        id: 'run_b_1',
        objective: '周度联调编排 item:4003',
        createdAt: now - 3_600_000,
        updatedAt: now - 600_000,
        tasks: [
          { id: 'rt1', title: '子任务A', status: 'completed', createdAt: now - 3_600_000, completedAt: now - 1_800_000 },
          { id: 'rt2', title: '子任务B', status: 'blocked', createdAt: now - 1_800_000 }
        ]
      }
    ],
    now
  })

  const todayBrief = computeWorkBriefing(workItems, orchestrationGoals, 'today', now)
  assert.deepEqual(todayBrief.completed.map(i => i.number), [4001])
  assert.deepEqual(todayBrief.updatedOpen.map(i => i.number), [4003])
  assert.deepEqual(todayBrief.carriedOver.map(i => i.number), [4004])
  assert.equal(todayBrief.orchestrations.length, 1)
  assert.equal(todayBrief.orchestrations[0].linkedItemNumber, 4003)
  assert.equal(todayBrief.orchestrations[0].blockedCount, 1)

  const yestBrief = computeWorkBriefing(workItems, orchestrationGoals, 'yesterday', now)
  assert.deepEqual(yestBrief.completed.map(i => i.number), [4002])
  assert.deepEqual(yestBrief.carriedOver.map(i => i.number), [4004])

  const weekBrief = computeWorkBriefing(workItems, orchestrationGoals, 'week', now)
  assert.deepEqual(weekBrief.completed.map(i => i.number), [4001, 4002])
  assert.deepEqual(weekBrief.updatedOpen.map(i => i.number), [4003])
  assert.deepEqual(weekBrief.carriedOver.map(i => i.number), [4004])

  const dateBrief = computeWorkBriefing(workItems, orchestrationGoals, 'date', now, '2026-06-15')
  assert.deepEqual(dateBrief.completed.map(i => i.number), [4002])
})

test('optimistic lock intercepts changed question (version or fingerprint) with 409 Conflict and never sends stale reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-items-lock-'))
  let liveRecord = item(3, 'needs_you', true)
  let sendCalls = 0
  const cli = new Orca(async (program, args) => {
    if (!program.endsWith('orca')) return { stdout: '', code: 0, signal: null }
    if (args[0] === 'worktree') return okRun({ worktrees: [], truncated: false })
    if (args[0] === 'automations') return okRun({ automations: [] })
    if (args[0] === 'account') return okRun({ rateLimits: {} })
    if (args[0] === 'orchestration' && args[1] === 'send') { sendCalls++; return okRun({ messageId: 'm1' }) }
    if (args[0] === 'orchestration' && args[1] === 'run-list') return okRun({ runs: [] })
    if (args[0] === 'orchestration' && args[1] === 'task-list') return okRun({ tasks: [] })
    if (args[0] === 'bot' && args[1] === 'list') return okRun({ bots: [bot] })
    if (args[0] === 'bot' && args[1] === 'chats') return okRun({ chats: [{ id: chat, closed: false }] })
    if (args[0] === 'bot' && args[1] === 'work' && args[2] === 'list') return okRun({ items: [] })
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') return okRun({ item: liveRecord, events: [] })
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
      return okRun({ botId: bot.id, items: [liveRecord], counts: { needs_you: 1 } })
    }
    throw new Error(`unexpected command: ${args.join(' ')}`)
  })
  const deck = new Deck(cli, dir, () => {}, undefined, undefined, new TelemetrySampler({ codexDirs: [], agyDirs: [], claudeDirs: [] }))
  const access = new Access(dir)
  const web = new Web(deck, access, dir)
  let origin = ''
  const server = createServer((req, res) => void web.handle({ channel: 'usb', origin }, req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  try {
    await deck.tick()
    const boot = await fetch(`${origin}/api/bootstrap`)
    const bootJson = await boot.json() as { csrf: string }
    const pairCookie = boot.headers.get('set-cookie')!.split(';')[0]
    const paired = await fetch(`${origin}/api/pair`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: pairCookie, 'Content-Type': 'application/json', 'X-CSRF-Token': bootJson.csrf },
      body: JSON.stringify({ code: access.pairCode().code, label: 'TestPad' })
    })
    const authCookie = paired.headers.get('set-cookie')!.split(';')[0]
    const authCsrf = (await paired.json() as { csrf: string }).csrf

    // Read initial detail and capture questionFingerprint
    const initialDetailRes = await fetch(`${origin}/api/items/1701`, { headers: { Cookie: authCookie } })
    assert.equal(initialDetailRes.status, 200)
    const initialDetail = await initialDetailRes.json()
    assert.ok(initialDetail.questionFingerprint)
    assert.equal(initialDetail.questionFingerprint, computeQuestionFingerprint(initialDetail))

    // Case 1: Question text/options changed on server while version was unchanged (fingerprint mismatch)
    const modifiedSameVersion = {
      ...liveRecord,
      question: {
        eventId: 'q3',
        text: '原题已被修改',
        decisions: [
          { question: '新问题？', replies: [{ label: '丙' }], multi: false }
        ]
      }
    }
    assert.equal(matches(detailFrom({ item: modifiedSameVersion, events: [] }), {
      version: 3, lastEventId: 'e3', questionEvent: 'q3',
      questionFingerprint: initialDetail.questionFingerprint,
      answers: [{ index: 0, options: [0] }, { index: 1, options: [0] }]
    }), false)

    // Case 2: Version incremented on server -> HTTP 409 Conflict with error: 'question_changed' & latest returned
    liveRecord = item(4, 'needs_you', true)
    const conflictRes = await fetch(`${origin}/api/items/1701/decide`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: authCookie, 'Content-Type': 'application/json', 'X-CSRF-Token': authCsrf },
      body: JSON.stringify({
        expectedVersion: 3,
        lastEventId: 'e3',
        questionEvent: 'q3',
        questionFingerprint: initialDetail.questionFingerprint,
        answers: [{ index: 0, options: [0] }, { index: 1, options: [0] }]
      })
    })
    assert.equal(conflictRes.status, 409)
    const conflictBody = await conflictRes.json()
    assert.equal(conflictBody.error, 'question_changed')
    assert.match(conflictBody.message, /拦截旧答复/)
    assert.equal(conflictBody.conflict, true)
    assert.equal(conflictBody.latest.version, 4)
    assert.equal(sendCalls, 0)

    // Case 3: Pin persistence writes 0600 file and survives restart
    const pinRes = await fetch(`${origin}/api/items/1701/pin`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: authCookie, 'Content-Type': 'application/json', 'X-CSRF-Token': authCsrf },
      body: JSON.stringify({ pinned: true })
    })
    assert.equal(pinRes.status, 200)
    const pinMode = statSync(join(dir, 'pinned-items.json')).mode & 0o777
    assert.equal(pinMode, 0o600)
    assert.equal(deck.snapshot.workItems?.[0]?.pinned, true)

    const restarted = new Deck(cli, dir, () => {}, undefined, undefined, new TelemetrySampler({ codexDirs: [], agyDirs: [], claudeDirs: [] }))
    await restarted.tick()
    assert.equal(restarted.snapshot.workItems?.[0]?.pinned, true)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(dir, { recursive: true })
  }
})

test('partial source failure preserves last valid workItems snapshot and reports workItemsMeta.errors clearly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-items-partial-'))
  let failWorks = false
  let failOrch = false
  const cli = new Orca(async (program, args) => {
    if (!program.endsWith('orca')) return { stdout: '', code: 0, signal: null }
    if (args[0] === 'worktree') return okRun({ worktrees: [], truncated: false })
    if (args[0] === 'automations') return okRun({ automations: [] })
    if (args[0] === 'account') return okRun({ rateLimits: {} })
    if (args[0] === 'bot' && args[1] === 'list') return okRun({ bots: [bot] })
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
      return okRun({ botId: bot.id, items: [item(3, 'in_progress', false)], counts: { in_progress: 1 } })
    }
    if (args[0] === 'bot' && args[1] === 'work' && args[2] === 'list') {
      return failWorks ? failRun('work list timeout') : okRun({ items: [] })
    }
    if (args[0] === 'orchestration' && args[1] === 'run-list') {
      return failOrch ? failRun('orch unavailable') : okRun({
        runs: [{ id: 'run_keep_1', objective: '保留编排目标 item:1701', created_at: '2026-06-16T01:00:00Z', updated_at: '2026-06-16T02:00:00Z' }]
      })
    }
    if (args[0] === 'orchestration' && args[1] === 'task-list') {
      return okRun({ tasks: [{ id: 't1', title: '子任务', status: 'working' }] })
    }
    throw new Error(`unexpected command: ${args.join(' ')}`)
  })
  const deck = new Deck(cli, dir, () => {}, undefined, undefined, new TelemetrySampler({ codexDirs: [], agyDirs: [], claudeDirs: [] }))
  try {
    await deck.tick()
    assert.equal(deck.snapshot.workItems?.length, 1)
    assert.equal(deck.snapshot.orchestrationGoals?.length, 1)
    assert.equal(deck.snapshot.workItemsMeta?.partial, false)
    assert.deepEqual(deck.snapshot.workItemsMeta?.errors, [])

    // Trigger partial failure on work list & orchestration
    failWorks = true
    failOrch = true
    await deck.refreshWorkItemsNow()
    assert.equal(deck.snapshot.workItems?.length, 1)
    assert.equal(deck.snapshot.orchestrationGoals?.length, 1)
    assert.equal(deck.snapshot.workItemsMeta?.partial, true)
    assert.equal((deck.snapshot.workItemsMeta?.errors.length ?? 0) >= 2, true)

    // Recovery clears errors
    failWorks = false
    failOrch = false
    await deck.refreshWorkItemsNow()
    assert.equal(deck.snapshot.workItemsMeta?.partial, false)
    assert.deepEqual(deck.snapshot.workItemsMeta?.errors, [])
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('SSE hot/cold split omits heavy workItems from /api/events, serves /api/work-items on demand, and streams lightweight telemetry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-sse-split-'))
  const cli = new Orca(async (program, args) => {
    if (!program.endsWith('orca')) return { stdout: '', code: 0, signal: null }
    if (args[0] === 'worktree') return okRun({ worktrees: [], truncated: false })
    if (args[0] === 'bot' && args[1] === 'list') return okRun({ bots: [bot], truncated: false })
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
      if (args.includes('--all')) {
        const many = Array.from({ length: 200 }, (_, i) => ({
          uid: `wi-${i + 1}`,
          number: 5000 + i,
          owner: { botId: bot.id, name: bot.name },
          title: `历史工作事项 #${5000 + i}`,
          description: '长正文内容'.repeat(40),
          status: i < 5 ? 'in_progress' : 'done',
          version: 1,
          lastEventId: `e${i}`,
          createdAt: '2026-06-15T01:00:00Z',
          updatedAt: '2026-06-16T02:00:00Z'
        }))
        return okRun({ botId: bot.id, items: many, truncated: false })
      }
      return okRun({ botId: bot.id, items: [], counts: { needs_you: 0 }, truncated: false })
    }
    if (args[0] === 'bot' && args[1] === 'work') return okRun({ items: [] })
    if (args[0] === 'orchestration' && args[1] === 'run-list') return okRun({ runs: [] })
    if (args[0] === 'automations') return okRun({ automations: [] })
    if (args[0] === 'account') return okRun({ rateLimits: {} })
    throw new Error(`unexpected command: ${args.join(' ')}`)
  })
  const access = new Access(dir)
  let web!: Web
  const deck = new Deck(
    cli,
    dir,
    kind => (kind === 'telemetry' ? web.broadcastTelemetry() : web.broadcast()),
    undefined,
    undefined,
    new TelemetrySampler({ codexDirs: [], agyDirs: [], claudeDirs: [] })
  )
  web = new Web(deck, access, dir)
  let origin = ''
  const server = createServer((req, res) => void web.handle({ channel: 'usb', origin }, req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    await deck.tick()
    assert.equal(deck.snapshot.workItems?.length, 200)
    const issued = access.pair(access.pairCode().code, 'Test', 'usb')
    assert(issued)
    const headers = { Cookie: `deck_usb=${issued}` }

    // 1) /api/events initial snapshot frame omits workItems & orchestrationGoals, carries workItemsRevision
    const ac = new AbortController()
    const sseRes = await fetch(`${origin}/api/events`, { headers, signal: ac.signal })
    assert.equal(sseRes.status, 200)
    const reader = sseRes.body!.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let snapEvent = ''
    let telEvent = ''
    while (!snapEvent) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const m = buf.match(/event: snapshot\ndata: ([^\n]+)\n\n/)
      if (m) snapEvent = m[1]
    }
    assert(snapEvent.length > 0 && snapEvent.length < 20_000, `hot SSE snapshot should be compact, got ${snapEvent.length} B`)
    const hotSnap = JSON.parse(snapEvent)
    assert.equal(hotSnap.workItems, undefined)
    assert.equal(hotSnap.orchestrationGoals, undefined)
    assert.equal(hotSnap.workItemsSummary.openCount, 5)
    assert.equal(typeof hotSnap.workItemsRevision, 'string')
    assert(hotSnap.workItemsRevision.length > 0)

    // 2) broadcastTelemetry sends tiny `event: telemetry` frame (< 2KB)
    web.broadcastTelemetry()
    while (!telEvent) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const m = buf.match(/event: telemetry\ndata: ([^\n]+)\n\n/)
      if (m) telEvent = m[1]
    }
    assert(telEvent.length > 0 && telEvent.length < 2048, `telemetry event should be tiny, got ${telEvent.length} B`)
    ac.abort()

    // 3) Cold /api/work-items serves full 200 items + matching revision on demand
    const coldRes = await fetch(`${origin}/api/work-items`, { headers })
    assert.equal(coldRes.status, 200)
    const cold = await coldRes.json()
    assert.equal(cold.workItems.length, 200)
    assert.equal(cold.workItemsRevision, hotSnap.workItemsRevision)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(dir, { recursive: true })
  }
})
