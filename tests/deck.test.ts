import assert from 'node:assert/strict'
import { createServer, get } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { Access } from '../server/access.ts'
import { AvatarStore, botMonogram } from '../server/avatars.ts'
import { Serial } from '../server/cli.ts'
import { Deck, receipt } from '../server/deck.ts'
import { Web } from '../server/http.ts'
import { automationsFrom, detailFrom, ERROR_ALERT_TTL_MS, quotasFrom, STALL_THRESHOLD_MS, targetArgs, worktreesFrom } from '../server/model.ts'
import { defaultProfileStateDbPath, parseBotSidebarOrder, readBotSidebarOrder, sortBotsBySidebarOrder } from '../server/sidebar-order.ts'
import { TelemetrySampler } from '../server/telemetry.ts'
import { makeBody } from '../shared/decision.ts'
import { deliveryText, emptyTelemetry } from '../shared/types.ts'
import {
  acknowledgeBotError, answers, automationProgress, botAlertErrorAt, botLight, botMaxRunningElapsedMs,
  botRunningCount, botStalledSilentMs, compactSessionTitle, dragDotProgress, editDraft, emptyDraft,
  formatCacheHitRate, formatChannelTag, formatDuration, formatTokens, isAlertableErrorSession, isBotErrorAcked, isMobileViewport, isOffline,
  isSessionStalled, isTelemetryEmpty, needsStatusKind, nextMotionPref, normalizeMotionPref,
  PIXEL_SHIFT_INTERVAL_MS, PIXEL_SHIFT_PATH, pixelShiftAt, pickDraft,
  quotaLevel, resolveBotGridLayout, runningMotionDurations, speedDisplay, speedMotionDurations, summarizeRunningBot, tightestQuotaWindow, tileStateLabel,
  tileTone, toolActionLabel, toolActionSessionLabel, worstQuotaLevel
} from '../src/state.ts'
import { bot, chat, item, result, stub } from './fixtures.ts'

const decision = { version: 3, lastEventId: 'e3', questionEvent: 'q3',
  answers: [{ index: 0, options: [0, 1] }, { index: 1, text: '--on nowhere\n中文完整答复' }] }

test('serial queue shares in-flight reads and preserves order after rejection', async () => {
  const queue = new Serial()
  const log: string[] = []
  let release!: () => void
  const first = queue.read('same', async () => { log.push('start'); await new Promise<void>(r => { release = r }); log.push('end'); return 42 })
  assert.equal(first, queue.read('same', async () => assert.fail()))
  const failed = queue.run(async () => { log.push('bad'); throw Error('forced') })
  const last = queue.run(async () => log.push('after'))
  const cleared = assert.rejects(failed)
  await Promise.resolve()
  assert.deepEqual(log, ['start'])
  release()
  assert.equal(await first, 42)
  await Promise.all([cleared, last])
  assert.deepEqual(log, ['start', 'end', 'bad', 'after'])
  assert.equal(await queue.read('same', async () => 43), 43)
})

test('quota conversion, null windows, buckets and actual automation triggers', () => {
  const data = quotasFrom({ rateLimits: {
    one: { status: 'ok', updatedAt: 7, session: null, weekly: { usedPercent: 77 } },
    two: { status: 'ok', session: { usedPercent: 108 }, buckets: [
      { id: 'gemini-weekly', group: 'Gemini Models', windowName: 'Weekly Limit Remaining', usedPercent: 82, windowMinutes: 10080, resetsAt: 99 },
      { id: 'gemini-5h', group: 'Gemini Models', windowName: 'Five Hour Limit Remaining', usedPercent: 6, windowMinutes: 300, resetsAt: 55 }
    ], usageMetadata: { account: { email: 'secret@example.com' } } },
    three: { status: 'unavailable' }
  } })
  assert.equal(data.length, 2)
  assert.equal(data[0].session, null)
  assert.equal(data[0].weekly?.remaining, 23)
  assert.equal(data[0].buckets, undefined)
  assert.equal(data[1].session?.remaining, 0)
  assert.deepEqual(data[1].buckets?.map(b => [b.id, b.group, b.label, b.remaining]), [
    ['gemini-weekly', 'Gemini Models', '周窗', 18],
    ['gemini-5h', 'Gemini Models', '短窗', 94]
  ])
  assert.doesNotMatch(JSON.stringify(data), /secret@example\.com/)
  assert.deepEqual(quotasFrom({ rateLimits: Object.fromEntries(
    ['zeta', 'claude', 'antigravity', 'alpha', 'codex'].map(name => [name, { status: 'ok' }])
  ) }).map(q => q.name), ['codex', 'antigravity', 'claude', 'alpha', 'zeta'])
  assert.equal(automationsFrom({ automations: [{ id: 'on', enabled: true, on: [{ source: 'item', event: 'done' }] }, { enabled: false }] })[0].mode, 'item / done')
})

test('top bar quota picks tightest bottleneck window across session, weekly and monthly', () => {
  const win = (remaining: number, minutes: number | null = null) => ({ remaining, minutes, resetsAt: null })
  const agyTightWeekly = tightestQuotaWindow({
    name: 'antigravity', updatedAt: 1, session: win(94, 300), weekly: win(18, 10080), monthly: null
  })
  assert.equal(agyTightWeekly?.key, 'weekly')
  assert.equal(agyTightWeekly?.label, '周窗')
  assert.equal(agyTightWeekly?.window.remaining, 18)
  assert.equal(agyTightWeekly?.level, 'low')

  const tightSession = tightestQuotaWindow({
    name: 'antigravity', updatedAt: 1, session: win(5, 300), weekly: win(60, 10080), monthly: null
  })
  assert.equal(tightSession?.key, 'session')
  assert.equal(tightSession?.label, '短窗')
  assert.equal(tightSession?.window.remaining, 5)
  assert.equal(tightSession?.level, 'low')

  const codexWeeklyOnly = tightestQuotaWindow({
    name: 'codex', updatedAt: 1, session: null, weekly: win(87, 10080), monthly: null
  })
  assert.equal(codexWeeklyOnly?.key, 'weekly')
  assert.equal(codexWeeklyOnly?.window.remaining, 87)
  assert.equal(codexWeeklyOnly?.level, 'ok')

  const tightMonthly = tightestQuotaWindow({
    name: 'opencode', updatedAt: 1, session: win(90, 300), weekly: win(55, 10080), monthly: win(30, 43200)
  })
  assert.equal(tightMonthly?.key, 'monthly')
  assert.equal(tightMonthly?.label, '月窗')
  assert.equal(tightMonthly?.window.remaining, 30)
  assert.equal(tightMonthly?.level, 'warn')

  assert.equal(tightestQuotaWindow({ name: 'empty', updatedAt: null, session: null, weekly: null, monthly: null }), null)
  assert.equal(quotaLevel(win(20)), 'low')
  assert.equal(quotaLevel(win(21)), 'warn')
  assert.equal(quotaLevel(win(40)), 'warn')
  assert.equal(quotaLevel(win(41)), 'ok')
  assert.equal(quotaLevel(null), 'none')
  assert.equal(worstQuotaLevel([
    { name: 'codex', updatedAt: 1, session: null, weekly: win(87), monthly: null },
    { name: 'antigravity', updatedAt: 1, session: win(94), weekly: win(18), monthly: null }
  ]), 'low')
  assert.equal(worstQuotaLevel([
    { name: 'codex', updatedAt: 1, session: null, weekly: win(87), monthly: null },
    { name: 'antigravity', updatedAt: 1, session: win(94), weekly: win(35), monthly: null }
  ]), 'warn')
})

test('session dedup uses actual chat identity and native unread', () => {
  const agent = { orcaSessionId: chat, mainAgent: { state: 'done', outcome: 'success' }, activity: { unread: true, sortAt: Date.now() } }
  const data = worktreesFrom({ worktrees: [
    { worktreeId: 'folder:x', bot: bot.name, botHome: true, agents: [agent] },
    { worktreeId: 'x', bot: bot.name, agents: [agent] },
    { worktreeId: 'folder:y', agents: [] }
  ], truncated: false }, new Map())
  assert.equal(data.grouped.get(bot.name)?.length, 1)
  assert.equal(data.grouped.get(bot.name)?.[0].light, 'unread')
  assert.equal(data.standalone[0].focus, undefined)
  assert.throws(() => targetArgs({ kind: 'chat', id: '--focus', bot: bot.name }))
  assert.throws(() => targetArgs({ kind: 'chat', id: chat, bot: '--on' }))
  assert.throws(() => targetArgs({ kind: 'terminal', id: 'term_abc;open' }))
})

test('home projection respects listed, 6h visibility, 90m error TTL, running/success recovery and preserves red dot in session list', () => {
  const now = 100 * 3_600_000
  const hour = 3_600_000
  const ttl = ERROR_ALERT_TTL_MS
  assert.equal(ttl, 90 * 60_000)
  const agent = (title: string, age: number, state: string, outcome?: string, listed?: boolean, unread = false) => ({
    terminalHandle: 'term_' + title, displayName: title, mainAgent: { state, outcome },
    updatedAt: now - age, activity: { listed, unread }
  })
  const sessionsOf = (agents: ReturnType<typeof agent>[]) => worktreesFrom({ worktrees: [
    { worktreeId: 'home', botHome: true, bot: bot.name, sidebarStatus: 'failed', unread: true, lastActivityAt: now, agents }
  ], truncated: false }, new Map(), now).grouped.get(bot.name) ?? []
  const view = (agents: ReturnType<typeof agent>[]) =>
    sessionsOf(agents).map(s => [s.title, s.light, s.unread, Boolean(s.historicalError)])
  const cardLight = (agents: ReturnType<typeof agent>[]) =>
    botLight({ id: bot.id, name: bot.name, slot: 0, sessions: sessionsOf(agents) }, [], undefined, now)

  const failed = agent('recent', ttl, 'done', 'failure')
  // Active running session covers old failure at card level while keeping failed session red dot in list
  assert.deepEqual(view([
    agent('hidden', hour, 'done', 'failure', false), agent('old', 6 * hour + 1, 'done', 'failure'),
    agent('pastCutoff', ttl + 1, 'done', 'failure'), agent('sixHours', 6 * hour, 'done'),
    failed, agent('working', 7 * hour, 'working', 'failure', false, true),
    agent('waiting', 7 * hour, 'waiting', undefined, false, true)
  ]), [
    ['working', 'running', true, false],
    ['recent', 'error', false, true],
    ['pastCutoff', 'error', false, true],
    ['waiting', 'waiting', true, false],
    ['sixHours', 'idle', false, false]
  ])
  assert.equal(cardLight([failed, agent('working', 7 * hour, 'working', undefined, false, true)]), 'running')
  assert.deepEqual(view([agent('hidden', 8 * hour, 'done', 'failure', false)]), [])

  // Stale (>90m) failure stays in 6h session list with red dot (historicalError=true) and does NOT turn card red
  assert.deepEqual(view([agent('pastCutoff', ttl + 1, 'done', 'failure')]), [['pastCutoff', 'error', true, true]])
  assert.equal(cardLight([agent('pastCutoff', ttl + 1, 'done', 'failure')]), 'idle')
  // Inclusive 90m boundary still alerts red
  assert.deepEqual(view([failed]), [['recent', 'error', true, false]])
  assert.equal(cardLight([failed]), 'error')

  // Older / equal / hidden / canceled sessions do NOT recover the failure
  assert.equal(cardLight([failed, agent('olderSuccess', ttl + 1, 'done', 'success')]), 'error')
  assert.equal(cardLight([failed, agent('equalSuccess', ttl, 'done', 'success')]), 'error')
  assert.equal(cardLight([failed, agent('hiddenSuccess', hour, 'done', 'success', false)]), 'error')
  assert.equal(cardLight([failed, agent('newerCanceled', hour, 'done', 'canceled')]), 'error')

  // Newer success, newer non-error activity, or running session recovers the card while keeping the failed session red dot
  const recoveredBySuccess = sessionsOf([failed, agent('newSuccess', ttl - 1, 'done', 'success')])
  assert.deepEqual(recoveredBySuccess.map(s => [s.title, s.light, Boolean(s.historicalError)]), [
    ['recent', 'error', true],
    ['newSuccess', 'idle', false]
  ])
  assert.equal(botLight({ id: bot.id, name: bot.name, slot: 0, sessions: recoveredBySuccess }, [], undefined, now), 'idle')
  assert.equal(cardLight([failed, agent('newActivity', hour, 'done')]), 'idle')
  assert.equal(cardLight([failed, agent('newRun', hour, 'working')]), 'running')
  assert.equal(cardLight([agent('currentError', hour, 'error'), agent('newSuccess', 0, 'done', 'success')]), 'idle')
  assert.equal(cardLight([agent('currentError', hour, 'error')]), 'error')
})

test('bot error acknowledgment clears red card and topbar count until a newer error arrives', () => {
  const now = 200 * 3_600_000
  const errAt1 = now - 15 * 60_000
  const errAt2 = now - 2 * 60_000
  const botWithErr = (sessions: { key: string; title: string; light: 'error' | 'idle' | 'waiting' | 'running'; at?: number; historicalError?: boolean }[]) => ({
    id: 'b-arch',
    name: '架构设计',
    slot: 1,
    sessions: sessions.map(s => ({ ...s, unread: false, revision: String(s.at ?? '') }))
  })

  const activeErrBot = botWithErr([
    { key: 's-err-1', title: '旧失败', light: 'error', at: errAt1 },
    { key: 's-idle', title: '普通会话', light: 'idle', at: errAt1 - 1000 }
  ])
  assert.equal(botAlertErrorAt(activeErrBot, now), errAt1)
  assert.equal(botLight(activeErrBot, [], {}, now), 'error')
  assert.equal(isBotErrorAcked(activeErrBot, {}, now), false)

  // Clicking bot card acknowledges up to errAt1 -> card clears red, error count drops from 1 to 0
  const acked = acknowledgeBotError({}, activeErrBot.id, activeErrBot.sessions, now)
  assert.equal(acked[activeErrBot.id], errAt1)
  assert.equal(isBotErrorAcked(activeErrBot, acked, now), true)
  assert.equal(botLight(activeErrBot, [], acked, now), 'idle')

  // Same bot with waiting session falls back to waiting after ack
  const waitingAndErr = botWithErr([
    { key: 's-err-1', title: '旧失败', light: 'error', at: errAt1 },
    { key: 's-wait', title: '等待外部', light: 'waiting', at: errAt1 - 500 }
  ])
  assert.equal(botLight(waitingAndErr, [], acked, now), 'waiting')

  // A newer failure (errAt2 > errAt1) immediately re-triggers red alert
  const newerErrBot = botWithErr([
    { key: 's-err-2', title: '新失败', light: 'error', at: errAt2 },
    { key: 's-err-1', title: '旧失败', light: 'error', at: errAt1 }
  ])
  assert.equal(isBotErrorAcked(newerErrBot, acked, now), false)
  assert.equal(botLight(newerErrBot, [], acked, now), 'error')

  // Failure older than 90m is ignored by alertability even without ack
  const staleErrBot = botWithErr([
    { key: 's-stale', title: '陈旧失败', light: 'error', at: now - ERROR_ALERT_TTL_MS - 1 }
  ])
  assert.equal(isAlertableErrorSession(staleErrBot.sessions[0], now), false)
  assert.equal(botLight(staleErrBot, [], {}, now), 'idle')
})

test('standalone sessions use the same status and activity ordering across worktrees', () => {
  const now = Date.now()
  const view = worktreesFrom({ worktrees: [
    { worktreeId: 'empty-row', displayName: '较早运行', sidebarStatus: 'working', lastActivityAt: now - 4 },
    { worktreeId: 'agents', agents: [
      { paneKey: 'new-wait', state: 'waiting', updatedAt: now, activity: { unread: true } },
      { paneKey: 'old-run', state: 'running', updatedAt: now - 8, activity: { sortAt: now - 2 } },
      { paneKey: 'new-run', state: 'running', updatedAt: now - 1 }
    ] }
  ], truncated: false }, new Map(), now)
  assert.deepEqual(view.standalone.map(s => [s.key, s.light]), [
    ['new-run', 'running'], ['old-run', 'running'], ['empty-row', 'running'], ['new-wait', 'waiting']
  ])
})

test('actual question schema, recommended, multi, legacy raw event and comment-only', () => {
  const detail = detailFrom({ item: item(), events: [] })
  assert.equal(detail.questionEvent, 'q3')
  assert.equal(detail.asks[0].options[0].recommended, true)
  assert.equal(detail.asks[0].options[0].detail, '细节甲')
  assert.match(makeBody(detail, decision.answers)!, /选哪些？/)
  assert.match(makeBody(detail, decision.answers)!, /--on nowhere\\n中文完整答复/)
  assert.equal(makeBody(detail, decision.answers.toReversed()), null)
  assert.equal(makeBody(detail, [{ index: 0, options: [1] }, { index: 1, options: [0, 0] }]), null)
  const legacy = item()
  const raw = { item: { ...legacy, question: { eventId: 'q3', text: '全文' } }, events: [
    { id: 'q3', data: { ask: { context: '背景', questions: [{ prompt: '原题？', options: [{ label: '甲' }], recommended: 0 }] } } }
  ] }
  assert.equal(detailFrom(raw).asks[0].options[0].recommended, true)
  const comment = detailFrom({ item: item(3, 'needs_you', false), events: [] })
  assert.equal(comment.asks.length, 0)
  assert.match(makeBody(comment, [{ index: 0, text: '已阅' }])!, /只有评论/)
})

test('edit clears all old picks immediately and offline staleness uses 30 seconds', () => {
  const multi = pickDraft(pickDraft(emptyDraft, 1, true), 0, true)
  assert.deepEqual(multi.picks, [0, 1])
  assert.deepEqual(editDraft('先补数据'), { text: '先补数据', custom: true, picks: [] })
  const detail = detailFrom({ item: item(), events: [] })
  const body = makeBody(detail, answers(detail, [editDraft('先补数据'), pickDraft(emptyDraft, 0, false)]))!
  assert.match(body, /先补数据/)
  assert.doesNotMatch(body, /细节甲/)
  assert.equal(isOffline(30_000, 1), false)
  assert.equal(isOffline(30_001, 1), true)
  assert.equal(tileTone('unread', false), 'unread')
  assert.equal(tileTone('unread', true), 'idle')
  assert.equal(tileTone('running', true), 'running')
  assert.equal(tileTone('error', true), 'error')
  assert.equal(tileTone('needs', true), 'needs')
  assert.deepEqual(Object.keys(deliveryText), ['sending', 'delivered', 'processed', 'failed', 'unknown'])
})

test('OLED pixel shift uses a bounded zero-mean smooth ring every 3 minutes', () => {
  assert.equal(PIXEL_SHIFT_INTERVAL_MS, 3 * 60_000)
  assert.equal(PIXEL_SHIFT_PATH.length, 9)
  assert.deepEqual(pixelShiftAt(0), [0, 0])
  assert.deepEqual(pixelShiftAt(PIXEL_SHIFT_PATH.length), [0, 0])
  assert.deepEqual(pixelShiftAt(-1), PIXEL_SHIFT_PATH.at(-1))
  let sumX = 0
  let sumY = 0
  for (let i = 0; i < PIXEL_SHIFT_PATH.length; i++) {
    const [x, y] = pixelShiftAt(i)
    const [nx, ny] = pixelShiftAt(i + 1)
    assert(Math.abs(x) <= 3 && Math.abs(y) <= 3)
    assert(Math.abs(nx - x) <= 3 && Math.abs(ny - y) <= 3)
    sumX += x
    sumY += y
  }
  assert.equal(sumX, 0)
  assert.equal(sumY, 0)
  assert.equal(new Set(PIXEL_SHIFT_PATH.map(([x, y]) => `${x},${y}`)).size, PIXEL_SHIFT_PATH.length)
})

test('CLI receipts fail closed with success, refusal or unknown', () => {
  assert.equal(receipt(result({ messageId: 'm' })).state, 'delivered')
  assert.equal(receipt(result({ message: { id: 'm' } })).state, 'delivered')
  assert.equal(receipt(result({ id: 'unrelated' })).state, 'unknown')
  assert.equal(receipt(result({ messageId: 'm', queuedFor: 'worker' })).state, 'unknown')
  assert.deepEqual(receipt({ code: 1, signal: null, stdout: JSON.stringify({
    ok: false, error: { message: 'There is no bot named draft', data: { orchestrationRequestId: 'r' } }
  }) }), { state: 'failed', requestId: 'r' })
  assert.equal(receipt({ code: null, signal: 'SIGTERM', stdout: '' }).state, 'unknown')
})

const emptySampler = () => new TelemetrySampler({ codexDirs: [], agyDirs: [], claudeDirs: [] })

function setup(avatars?: AvatarStore) {
  const dir = mkdtempSync(join(tmpdir(), 'deck-unit-'))
  const mocked = stub()
  const access = new Access(dir)
  let web: Web | undefined
  const deck = new Deck(
    mocked.cli,
    dir,
    () => web?.broadcast(),
    avatars ?? new AvatarStore(join(dir, 'no-bots'), join(dir, 'no-assets')),
    undefined,
    emptySampler()
  )
  web = new Web(deck, access, join(process.cwd(), 'dist'), join(dir, 'unused-ca.crt'))
  return { dir, mocked, access, deck, web }
}

test('pagination and truncated refresh retain the last trusted items', async () => {
  const { dir, deck, mocked } = setup()
  try {
    mocked.listing('paginate')
    await deck.tick()
    assert.equal(deck.snapshot.items.length, 2)
    const at = deck.snapshot.sources.items.at
    deck.clients(true)
    mocked.listing('truncated')
    await deck.tick()
    assert.equal(deck.snapshot.items.length, 2)
    assert.equal(deck.snapshot.sources.items.at, at)
    assert.equal(deck.snapshot.sources.items.failed, true)
  } finally { rmSync(dir, { recursive: true }) }
})

test('removing and re-adding a Bot invalidates old item reads, focus targets and failure cache', async () => {
  const { dir, deck } = setup()
  try {
    await deck.tick()
    const oldFocus = deck.snapshot.items[0].focus
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const internals = deck as unknown as {
      setBots(list: typeof bot[]): void
      publish(): void
      refreshItems(all: boolean): Promise<void>
      cli: { read(args: string[]): Promise<unknown> }
      botFailures: Set<string>
    }
    const nativeRead = internals.cli.read.bind(internals.cli)
    internals.cli.read = async args => {
      const value = await nativeRead(args)
      if (args[1] === 'item' && args[2] === 'list') await blocked
      return value
    }
    internals.botFailures.add(bot.id)
    const read = internals.refreshItems(true)
    internals.setBots([])
    internals.publish()
    assert.equal(deck.snapshot.items.length, 0)
    assert.equal(internals.botFailures.has(bot.id), false)
    await assert.rejects(deck.focus(oldFocus, () => true), { status: 404 })
    internals.setBots([bot])
    release()
    await read
    assert.equal(deck.snapshot.items.length, 0)
    await internals.refreshItems(true)
    assert.equal(deck.snapshot.items[0].focus, oldFocus)
  } finally { rmSync(dir, { recursive: true }) }
})

test('bot list strictly preserves orca bot list order, follows live changes, appends active worktree fallbacks and drops removed idle bots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-order-'))
  try {
    // Even if a legacy bot-slots.json file exists on disk, live orca bot list order must win.
    writeFileSync(join(dir, 'bot-slots.json'), JSON.stringify(['b-exec', 'b-ctrl', 'b-arch']))
    const initial = [
      { id: 'b-ctrl', name: '总控 Bot' },
      { id: 'b-arch', name: '架构设计' },
      { id: 'b-rev-a', name: '评审助手-A' },
      { id: 'b-dev', name: '代码开发' },
      { id: 'b-rel', name: '发布 Bot' },
      { id: 'b-pr', name: 'PR评审' },
      { id: 'b-data', name: '数据分析' },
      { id: 'b-rev-b', name: '评审助手-B' },
      { id: 'b-design', name: '设计助手' },
      { id: 'b-exec', name: '执行助手' }
    ]
    const mocked = stub(initial, [])
    const deck = new Deck(mocked.cli, dir, () => {}, new AvatarStore(join(dir, 'no-bots'), join(dir, 'no-assets')), undefined, emptySampler())
    deck.clients(true)
    await deck.tick()
    assert.deepEqual(deck.snapshot.bots.map(b => [b.name, b.slot]), initial.map((b, i) => [b.name, i]))

    // Subsequent bot list returns reordered, renamed, added and deleted bots -> immediately synced.
    const updated = [
      { id: 'b-pr', name: 'PR评审' },
      { id: 'b-new', name: '临时新 Bot' },
      { id: 'b-ctrl', name: '总控 Bot v2' },
      { id: 'b-arch', name: '架构设计' }
    ]
    mocked.setBots(updated)
    deck.requestRefresh(['bots'])
    await deck.tick()
    assert.deepEqual(deck.snapshot.bots.map(b => [b.name, b.slot]), updated.map((b, i) => [b.name, i]))
    // Deleted idle bots (e.g. 执行助手, 评审助手-A) must not linger.
    assert.equal(deck.snapshot.bots.some(b => b.id === 'b-exec' || b.id === 'b-rev-a'), false)

    // Worktree ps reports unknown fallback bots: active ones trigger bot list sync and append sorted by name;
    // idle/empty worktree bots must not linger.
    const beforeCalls = mocked.botListCalls()
    const now = Date.now()
    mocked.setWorktrees([
      {
        worktreeId: 'wt-z', bot: '兜底-Z', botHome: true,
        agents: [{ terminalHandle: 'term_z', displayName: 'z', state: 'working', updatedAt: now }]
      },
      {
        worktreeId: 'wt-a', bot: '兜底-A', botHome: true,
        agents: [{ terminalHandle: 'term_a', displayName: 'a', state: 'working', updatedAt: now }]
      },
      {
        worktreeId: 'wt-empty', bot: '已删无会话', botHome: true, agents: []
      }
    ], updated)
    deck.requestRefresh(['worktrees'])
    await deck.tick()
    assert.equal(mocked.botListCalls(), beforeCalls + 1)
    assert.deepEqual(deck.snapshot.bots.map(b => [b.name, b.slot]), [
      ['PR评审', 0],
      ['临时新 Bot', 1],
      ['总控 Bot v2', 2],
      ['架构设计', 3],
      ['兜底-A', 4],
      ['兜底-Z', 5]
    ])
    assert.equal(deck.snapshot.bots.some(b => b.name === '已删无会话'), false)

    // When fallback sessions end, fallback bots no longer linger.
    mocked.setWorktrees([], updated)
    deck.requestRefresh(['worktrees'])
    await deck.tick()
    assert.deepEqual(deck.snapshot.bots.map(b => b.name), updated.map(b => b.name))
  } finally { rmSync(dir, { recursive: true }) }
})

test('bot order prioritizes read-only profile-state.db sidebarOrder and safely falls back when missing or unreadable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-sidebar-order-'))
  const dbPath = join(dir, 'profile-state.db')
  const writeBotsDoc = (payload: unknown) => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('CREATE TABLE IF NOT EXISTS profile_state_documents (domain TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL)')
      db.prepare('INSERT OR REPLACE INTO profile_state_documents (domain, payload) VALUES (?, ?)').run('bots', JSON.stringify(payload))
    } finally { db.close() }
  }
  try {
    // Missing DB file falls back silently to empty order
    assert.equal(readBotSidebarOrder(join(dir, 'does-not-exist.db')).size, 0)
    assert.equal(defaultProfileStateDbPath({ ORCA_DECK_PROFILE_STATE_DB: dbPath }), dbPath)

    // Corrupted / non-SQLite file falls back silently
    const badPath = join(dir, 'corrupt.db')
    writeFileSync(badPath, 'not a sqlite file')
    assert.equal(readBotSidebarOrder(badPath).size, 0)

    // Pure mapping & sorting: sidebarOrder wins, ties and missing entries keep original bot list order
    const parsed = parseBotSidebarOrder([
      { id: 'b-data', sidebarOrder: 2 },
      { id: 'b-ctrl', sidebarOrder: 1 },
      { id: 'b-invalid', sidebarOrder: 'bad' },
      { id: 'b-nan', sidebarOrder: Number.NaN }
    ])
    assert.deepEqual([...parsed.entries()], [['b-data', 2], ['b-ctrl', 1]])
    assert.deepEqual(
      sortBotsBySidebarOrder(
        [{ id: 'b-arch' }, { id: 'b-ctrl' }, { id: 'b-extra' }, { id: 'b-data' }],
        parsed
      ).map(b => b.id),
      ['b-ctrl', 'b-data', 'b-arch', 'b-extra']
    )

    // End-to-end Deck refresh with temporary SQLite DB, including live sidebarOrder re-drag
    const cliOrder = [
      { id: 'b-ctrl', name: '总控 Bot' },
      { id: 'b-arch', name: '架构设计' },
      { id: 'b-rev-a', name: '评审助手-A' },
      { id: 'b-dev', name: '代码开发' },
      { id: 'b-rel', name: '发布 Bot' },
      { id: 'b-pr', name: 'PR评审' },
      { id: 'b-data', name: '数据分析' },
      { id: 'b-rev-b', name: '评审助手-B' }
    ]
    writeBotsDoc([
      { id: 'b-ctrl', name: '总控 Bot', sidebarOrder: 1 },
      { id: 'b-data', name: '数据分析', sidebarOrder: 2 },
      { id: 'b-arch', name: '架构设计', sidebarOrder: 3 },
      { id: 'b-dev', name: '代码开发', sidebarOrder: 4 },
      { id: 'b-pr', name: 'PR评审', sidebarOrder: 5 },
      { id: 'b-rel', name: '发布 Bot', sidebarOrder: 6 },
      { id: 'b-rev-b', name: '评审助手-B', sidebarOrder: 7 }
      // b-rev-a intentionally omits sidebarOrder -> appends after ordered bots in CLI order
    ])
    const mocked = stub(cliOrder, [])
    const deck = new Deck(
      mocked.cli,
      dir,
      () => {},
      new AvatarStore(join(dir, 'no-bots'), join(dir, 'no-assets')),
      () => readBotSidebarOrder(dbPath),
      emptySampler(),
    )
    deck.clients(true)
    await deck.tick()
    assert.deepEqual(deck.snapshot.bots.map(b => [b.name, b.slot]), [
      ['总控 Bot', 0],
      ['数据分析', 1],
      ['架构设计', 2],
      ['代码开发', 3],
      ['PR评审', 4],
      ['发布 Bot', 5],
      ['评审助手-B', 6],
      ['评审助手-A', 7]
    ])

    // Simulate user dragging 评审助手-A to slot #2 in Orca sidebar -> next bots refresh syncs live
    writeBotsDoc([
      { id: 'b-ctrl', name: '总控 Bot', sidebarOrder: 1 },
      { id: 'b-rev-a', name: '评审助手-A', sidebarOrder: 2 },
      { id: 'b-data', name: '数据分析', sidebarOrder: 3 },
      { id: 'b-arch', name: '架构设计', sidebarOrder: 4 },
      { id: 'b-dev', name: '代码开发', sidebarOrder: 5 },
      { id: 'b-pr', name: 'PR评审', sidebarOrder: 6 },
      { id: 'b-rel', name: '发布 Bot', sidebarOrder: 7 },
      { id: 'b-rev-b', name: '评审助手-B', sidebarOrder: 8 }
    ])
    deck.requestRefresh(['bots'])
    await deck.tick()
    assert.deepEqual(deck.snapshot.bots.slice(0, 3).map(b => [b.name, b.slot]), [
      ['总控 Bot', 0],
      ['评审助手-A', 1],
      ['数据分析', 2]
    ])
  } finally { rmSync(dir, { recursive: true }) }
})

test('concurrent submit is fenced; process outcome requires a subsequent complete CLI snapshot', async () => {
  const { dir, deck, mocked } = setup()
  try {
    await deck.tick()
    const results = await Promise.allSettled([deck.decide(1701, decision, () => true), deck.decide(1701, decision, () => true)])
    assert.equal(results.filter(x => x.status === 'fulfilled').length, 1)
    assert.equal(mocked.captured().calls, 1)
    assert.deepEqual(mocked.captured().argv?.slice(0, 10), [
      'orchestration', 'send', '--to', 'bot:' + bot.name, '--item', '1701', '--type', 'handoff', '--from', 'orca-deck'
    ])
    assert.match(mocked.captured().body!, /中文完整答复/)
    assert.equal(mocked.captured().argv?.some(arg => arg.includes('中文完整答复')), false)
    assert.equal(deck.snapshot.deliveries[0].state, 'delivered')
    assert.equal(deck.snapshot.items.length, 1)
    mocked.current(item(4, 'in_progress'))
    mocked.listing('truncated')
    deck.clients(true)
    await deck.tick()
    assert.equal(deck.snapshot.deliveries[0].state, 'delivered')
    mocked.listing('normal')
    deck.clients(false); deck.clients(true)
    await deck.tick()
    assert.equal(deck.snapshot.items.length, 0)
    assert.equal(deck.snapshot.deliveries[0].state, 'processed')
  } finally { rmSync(dir, { recursive: true }) }
})

test('unknown receipt survives restart and repeated calls never replay it', async () => {
  const { dir, deck, mocked } = setup()
  try {
    await deck.tick()
    mocked.response({ code: null, signal: 'SIGTERM', stdout: '' })
    await deck.decide(1701, decision, () => true)
    const restarted = new Deck(mocked.cli, dir, () => {}, undefined, undefined, emptySampler())
    await restarted.tick()
    await restarted.decide(1701, decision, () => true)
    assert.equal(mocked.captured().calls, 1)
    assert.equal(restarted.snapshot.deliveries[0].state, 'unknown')
    assert.doesNotMatch(readFileSync(join(dir, 'deliveries.json'), 'utf8'), /中文完整答复/)
  } finally { rmSync(dir, { recursive: true }) }
})

test('HTTP origin, CSRF, one use pair, authenticated routes, focus whitelist, 409, and active SSE revocation', async () => {
  const { dir, deck, mocked, access, web } = setup()
  let origin = ''
  const server = createServer((req, res) => void web.handle({ channel: 'usb', origin }, req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  let stream: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    await deck.tick()
    const read = (path: string, headers?: HeadersInit) => fetch(origin + '/api/' + path, { headers })
    const post = (path: string, value: object, headers: Record<string, string>) =>
      fetch(origin + '/api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(value) })
    assert.equal((await read('snapshot')).status, 401)
    assert.equal((await read('events')).status, 401)
    assert.equal((await fetch(origin + '/assets/missing-asset.js')).status, 404)
    const foreignHost = await new Promise<number | undefined>((resolve, reject) =>
      get(origin + '/api/bootstrap', { headers: { Host: 'other.test' } }, response => {
        response.resume(); resolve(response.statusCode)
      }).on('error', reject))
    assert.equal(foreignHost, 403)
    const boot = await read('bootstrap')
    const nonce = boot.headers.getSetCookie()[0].split(';')[0]
    const key = (await boot.json()).csrf
    const { code } = access.pairCode()
    assert.equal((await post('pair', { code }, { cookie: nonce, 'x-csrf-token': key })).status, 403)
    assert.equal((await post('pair', { code }, { cookie: nonce, origin, 'x-csrf-token': 'wrong' })).status, 403)
    const issued = await post('pair', { code }, { cookie: nonce, origin, 'x-csrf-token': key })
    assert.equal(issued.status, 200)
    assert.match(issued.headers.getSetCookie()[0], /HttpOnly; SameSite=Strict/)
    assert.equal((await post('pair', { code }, { cookie: nonce, origin, 'x-csrf-token': key })).status, 403)
    const credential = issued.headers.getSetCookie()[0].split(';')[0]
    const csrf = (await issued.json()).csrf
    const auth = { cookie: credential, origin, 'x-csrf-token': csrf }
    assert.equal((await read('snapshot', auth)).status, 200)
    const stateRes = await read('state', auth)
    assert.equal(stateRes.status, 200)
    assert.equal((await stateRes.json()).telemetry.phase, 'waiting')
    assert.equal((await post('focus', { target: 'term_x;open' }, auth)).status, 404)
    assert.equal((await post('focus', { target: deck.snapshot.standalone[0].focus, command: 'open' }, auth)).status, 422)
    assert.equal((await post('admin/revoke', {}, auth)).status, 404)
    mocked.current(item(4))
    const stale = await post('items/1701/decide', decision, auth)
    assert.equal(stale.status, 409)
    assert.equal((await stale.json()).latest.version, 4)
    assert.equal(mocked.captured().calls, 0)
    const sse = await read('events', auth)
    stream = sse.body!.getReader()
    const decoder = new TextDecoder()
    assert.match(decoder.decode((await stream.read()).value), /event: snapshot/)
    assert.equal(web.revoke(access.list()[0].id), true)
    assert.match(decoder.decode((await stream.read()).value), /event: revoked/)
    assert.equal((await stream.read()).done, true)
    assert.equal((await read('snapshot', auth)).status, 401)
  } finally {
    await stream?.cancel()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(dir, { recursive: true })
  }
})

test('bot avatars resolve uploads, official mascots, fallbacks, auth, ETag and reject traversal/symlinks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'deck-avatar-'))
  const botsDir = join(root, 'bots')
  const assetsDir = join(root, 'assets')
  const outsideFile = join(root, 'secret.png')
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const webp = Buffer.from('RIFF\x18\x00\x00\x00WEBPVP8 ', 'latin1')
  mkdirSync(join(botsDir, 'upload-bot'), { recursive: true })
  mkdirSync(join(botsDir, 'mascot-bot'), { recursive: true })
  mkdirSync(join(botsDir, 'symlink-bot'), { recursive: true })
  mkdirSync(join(botsDir, 'unregistered-bot'), { recursive: true })
  mkdirSync(join(botsDir, 'spoof-bot'), { recursive: true })
  mkdirSync(assetsDir, { recursive: true })
  writeFileSync(outsideFile, png)
  writeFileSync(join(assetsDir, 'J1-rim-SkipMe.webp'), webp)
  writeFileSync(join(assetsDir, 'J1-RealHash.webp'), webp)
  writeFileSync(join(assetsDir, 'J1-Vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  writeFileSync(join(botsDir, 'upload-bot', 'bot.json'), JSON.stringify({ id: bot.id, name: bot.name, avatar: 'upload:abc', avatarRevision: 2 }))
  writeFileSync(join(botsDir, 'upload-bot', 'avatar.png'), png)
  writeFileSync(join(botsDir, 'mascot-bot', 'bot.json'), JSON.stringify({ id: 'mascot-bot-id', name: '设计助手', avatar: 'mascot:J1' }))
  writeFileSync(join(botsDir, 'symlink-bot', 'bot.json'), JSON.stringify({ id: 'symlink-bot-id', name: 'Escape', avatar: 'upload:x' }))
  symlinkSync(outsideFile, join(botsDir, 'symlink-bot', 'avatar.png'))
  writeFileSync(join(botsDir, 'unregistered-bot', 'bot.json'), JSON.stringify({ id: 'unregistered-id', name: 'Ghost', avatar: 'upload:y' }))
  writeFileSync(join(botsDir, 'unregistered-bot', 'avatar.png'), png)
  writeFileSync(join(botsDir, 'spoof-bot', 'bot.json'), JSON.stringify({ id: 'spoof-bot-id', name: 'Spoof', avatar: 'upload:z' }))
  writeFileSync(join(botsDir, 'spoof-bot', 'avatar.png'), 'not a real png')

  assert.equal(botMonogram('总控 Bot'), '总')
  assert.equal(botMonogram('Code Review'), 'CR')
  assert.equal(botMonogram('orca'), 'OR')

  const avatars = new AvatarStore(botsDir, assetsDir)
  const dir = mkdtempSync(join(tmpdir(), 'deck-avatar-state-'))
  const mocked = stub([
    bot,
    { id: 'mascot-bot-id', name: '设计助手' },
    { id: 'symlink-bot-id', name: 'Escape' },
    { id: 'spoof-bot-id', name: 'Spoof' }
  ])
  const access = new Access(dir)
  const deck = new Deck(mocked.cli, dir, () => {}, avatars, undefined, emptySampler())
  const web = new Web(deck, access, join(process.cwd(), 'dist'), join(dir, 'unused-ca.crt'))
  let origin = ''
  const server = createServer((req, res) => void web.handle({ channel: 'usb', origin }, req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  try {
    await deck.tick()
    const byId = new Map(deck.snapshot.bots.map(entry => [entry.id, entry]))
    assert.equal(byId.get(bot.id)?.avatar?.kind, 'upload')
    assert.match(byId.get(bot.id)?.avatar?.url ?? '', new RegExp(`^/api/bots/${bot.id}/avatar\\?v=[\\da-f]{12}$`))
    assert.equal(byId.get('mascot-bot-id')?.avatar?.kind, 'mascot')
    assert.equal(byId.get('symlink-bot-id')?.avatar?.kind, 'fallback')
    assert.equal(byId.get('spoof-bot-id')?.avatar?.kind, 'fallback')

    const uploadUrl = byId.get(bot.id)!.avatar!.url!
    const mascotUrl = byId.get('mascot-bot-id')!.avatar!.url!
    assert.equal((await fetch(origin + uploadUrl)).status, 401)

    const boot = await fetch(origin + '/api/bootstrap')
    const nonce = boot.headers.getSetCookie()[0].split(';')[0]
    const csrf = (await boot.json()).csrf
    const { code } = access.pairCode()
    const paired = await fetch(origin + '/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: nonce, origin, 'x-csrf-token': csrf },
      body: JSON.stringify({ code })
    })
    const cookie = paired.headers.getSetCookie()[0].split(';')[0]
    const auth = { cookie }

    const imgRes = await fetch(origin + uploadUrl, { headers: auth })
    assert.equal(imgRes.status, 200)
    assert.equal(imgRes.headers.get('content-type'), 'image/png')
    assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff')
    assert.match(imgRes.headers.get('cache-control') ?? '', /private/)
    const etag = imgRes.headers.get('etag')!
    assert(etag.length > 4)
    assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), png)
    assert.equal((await fetch(origin + uploadUrl, { headers: { ...auth, 'if-none-match': etag } })).status, 304)

    const mascotRes = await fetch(origin + mascotUrl, { headers: auth })
    assert.equal(mascotRes.status, 200)
    assert.equal(mascotRes.headers.get('content-type'), 'image/webp')
    assert.deepEqual(Buffer.from(await mascotRes.arrayBuffer()), webp)

    assert.equal((await fetch(origin + '/api/bots/unregistered-id/avatar', { headers: auth })).status, 404)
    assert.equal((await fetch(origin + '/api/bots/symlink-bot-id/avatar', { headers: auth })).status, 404)
    assert.equal((await fetch(origin + '/api/bots/..%2F..%2Fsecret/avatar', { headers: auth })).status, 404)
    assert.equal((await fetch(origin + '/api/bots/../secret/avatar', { headers: auth })).status, 404)

    assert.equal(web.revoke(access.list()[0].id), true)
    assert.equal((await fetch(origin + uploadUrl, { headers: auth })).status, 401)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(dir, { recursive: true })
    rmSync(root, { recursive: true })
  }
})

test('UI redesign helpers handle needs clear/unverified, automation progress, drag dot progress and long shared-prefix session titles', () => {
  assert.equal(needsStatusKind(2, true, false), 'pending')
  assert.equal(needsStatusKind(0, true, false), 'clear')
  assert.equal(needsStatusKind(0, false, false), 'unverified')
  assert.equal(needsStatusKind(0, true, true), 'unverified')

  const now = 1_700_000_000_000
  assert.equal(automationProgress(now, null), null)
  const far = automationProgress(now, now + 6 * 3_600_000)!
  assert.equal(far.imminent, false)
  assert.equal(far.due, false)
  assert(far.ratio > 0.45 && far.ratio < 0.55)
  const soon = automationProgress(now, now + 5 * 60_000)!
  assert.equal(soon.imminent, true)
  assert.equal(soon.due, false)
  const due = automationProgress(now, now - 1000)!
  assert.equal(due.imminent, true)
  assert.equal(due.due, true)
  assert.equal(due.ratio, 1)

  assert.equal(dragDotProgress(0, 900), 0)
  assert(dragDotProgress(-200, 900) > 0.4 && dragDotProgress(-200, 900) < 0.6)
  assert.equal(dragDotProgress(-1000, 900), 1)
  assert.equal(dragDotProgress(1000, 900), -1)

  const peers = [
    'orca-deck / 移动端副屏美学重构任务 - 顶栏状态重构验收',
    'orca-deck / 移动端副屏美学重构任务 - 自动化底栏进度线',
    '短标题'
  ]
  const shortRes = compactSessionTitle('短标题', peers)
  assert.deepEqual(shortRes, { display: '短标题', compacted: false })
  const sharedRes = compactSessionTitle(peers[0], peers, 28)
  assert.equal(sharedRes.compacted, true)
  assert.match(sharedRes.display, /顶栏状态重构验收/)
  assert.match(sharedRes.display, /…/)
})

test('running motion durations monotonically accelerate with concurrency and safely cap at 4+', () => {
  const d1 = runningMotionDurations(1)
  const d2 = runningMotionDurations(2)
  const d3 = runningMotionDurations(3)
  const d4 = runningMotionDurations(4)
  const d8 = runningMotionDurations(8)

  assert.deepEqual(d1, { aurora: 5.4, sheen: 4.8, halo: 4.4, dot: 4.2 })
  assert.deepEqual(d2, { aurora: 4.3, sheen: 3.8, halo: 3.5, dot: 3.3 })
  assert.deepEqual(d3, { aurora: 3.5, sheen: 3.1, halo: 2.8, dot: 2.6 })
  assert.deepEqual(d4, { aurora: 2.8, sheen: 2.4, halo: 2.2, dot: 2.0 })
  assert.deepEqual(d8, d4)
  assert.deepEqual(runningMotionDurations(0), d1)
  assert.deepEqual(runningMotionDurations(-3), d1)
  assert.deepEqual(runningMotionDurations(Number.NaN), d1)

  for (const key of ['aurora', 'sheen', 'halo', 'dot'] as const) {
    assert(d1[key] > d2[key] && d2[key] > d3[key] && d3[key] > d4[key])
  }

  assert.equal(botRunningCount({
    sessions: [
      { key: '1', title: 'a', light: 'running', unread: false, revision: 'r1' },
      { key: '2', title: 'b', light: 'error', unread: false, revision: 'r2' },
      { key: '3', title: 'c', light: 'running', unread: true, revision: 'r3' },
      { key: '4', title: 'd', light: 'waiting', unread: false, revision: 'r4' }
    ]
  }), 2)

  assert.equal(tileStateLabel('running', 1), '运行中')
  assert.equal(tileStateLabel('running', 1, '4m'), '运行中 · 4m')
  assert.equal(tileStateLabel('running', 2, '9m'), '运行中 · 2')
  assert.equal(tileStateLabel('running', 4), '运行中 · 4')
  assert.equal(tileStateLabel('needs', 3), '待拍板')
  assert.equal(tileStateLabel('error', 2), '故障')
  assert.equal(tileStateLabel('waiting', 0), '等待外部')
  assert.equal(tileStateLabel('unread', 0), '空闲')
  assert.equal(tileStateLabel('idle', 0), '空闲')
})

test('stall watchdog computes elapsed/silent duration, prevents false positive when children are active and prioritizes stalled sessions', () => {
  const now = 1_800_000_000_000
  assert.equal(STALL_THRESHOLD_MS, 6 * 60_000)

  const view = worktreesFrom({
    worktrees: [{
      worktreeId: 'wt-home',
      bot: bot.name,
      botHome: true,
      agents: [
        // Stalled 8m (no active children)
        {
          terminalHandle: 'term_stalled',
          displayName: '疑似僵死任务',
          state: 'working',
          toolName: 'execute',
          stateStartedAt: now - 12 * 60_000,
          updatedAt: now - 8 * 60_000,
          children: [{ state: 'done', updatedAt: now - 5_000 }] // done child must NOT suppress stall
        },
        // Parent updatedAt is 9m ago, BUT an active working child updated 30s ago -> NOT stalled!
        {
          terminalHandle: 'term_parent_with_child',
          displayName: '等待子代理任务',
          state: 'working',
          toolName: 'invoke_subagent',
          stateStartedAt: now - 10 * 60_000,
          updatedAt: now - 9 * 60_000,
          children: [{ state: 'working', updatedAt: now - 30_000 }]
        },
        // Healthy fresh running session
        {
          terminalHandle: 'term_fresh',
          displayName: '正常搜索任务',
          state: 'working',
          toolName: 'grep_search',
          stateStartedAt: now - 3 * 60_000,
          updatedAt: now - 10_000
        }
      ]
    }],
    truncated: false
  }, new Map(), now)

  const sessions = view.grouped.get(bot.name)!
  assert.equal(sessions.length, 3)
  // Stalled session must automatically float to the front
  assert.equal(sessions[0].title, '疑似僵死任务')
  assert.equal(sessions[0].stalled, true)
  assert.equal(sessions[0].actionLabel, '正在执行终端命令')
  assert.equal(sessions[0].startedAt, now - 12 * 60_000)

  const parentWithChild = sessions.find(s => s.title === '等待子代理任务')!
  assert.equal(parentWithChild.stalled, undefined)
  assert.equal(parentWithChild.activityAt, now - 30_000)
  assert.equal(isSessionStalled(parentWithChild, now), false)

  // Advancing 6m makes the child-backed parent become stalled live on client
  assert.equal(isSessionStalled(parentWithChild, now + STALL_THRESHOLD_MS), true)
  assert.equal(botStalledSilentMs(sessions, now), 8 * 60_000)
  assert.equal(botMaxRunningElapsedMs(sessions, now), 12 * 60_000)

  // Card stays 'running', NEVER falsely escalates to red 'error'
  assert.equal(botLight({ id: bot.id, name: bot.name, slot: 0, sessions }, [], {}, now), 'running')

  // Duration formatting
  assert.equal(formatDuration(42_000), '42s')
  assert.equal(formatDuration(4 * 60_000), '4m')
  assert.equal(formatDuration(72 * 60_000), '1h 12m')
  assert.equal(formatDuration(60 * 60_000), '1h')
})

test('toolName maps to <=10-char Chinese micro-actions and summarizes single, parallel and stalled bots', () => {
  const cases: [string | undefined | null, string, string][] = [
    ['execute', '正在执行终端命令', '执行终端命令'],
    ['shell', '正在执行终端命令', '执行终端命令'],
    ['run_command', '正在执行终端命令', '执行终端命令'],
    ['read_file', '正在读取文件', '读取文件'],
    ['view_file', '正在读取文件', '读取文件'],
    ['edit_file', '正在修改代码', '修改代码'],
    ['write_file', '正在修改代码', '修改代码'],
    ['apply_patch', '正在修改代码', '修改代码'],
    ['search', '正在检索代码/资料', '检索代码/资料'],
    ['grep_search', '正在检索代码/资料', '检索代码/资料'],
    ['find_by_name', '正在检索代码/资料', '检索代码/资料'],
    ['search_web', '正在检索代码/资料', '检索代码/资料'],
    ['invoke_subagent', '正在协调子代理', '协调子代理'],
    ['orchestration', '正在协调子代理', '协调子代理'],
    ['mcp_github_get_pr', '正在调用工具', '调用工具'],
    ['chrome-devtools/list_network_requests', '正在调用工具', '调用工具'],
    ['', '模型思考生成中', '思考生成中'],
    [undefined, '模型思考生成中', '思考生成中']
  ]
  for (const [tool, expectedFull, expectedSession] of cases) {
    const label = toolActionLabel(tool)
    assert.equal(label, expectedFull, `tool=${String(tool)}`)
    assert(label.length <= 10, `label too long: ${label}`)
    assert.equal(toolActionSessionLabel(tool), expectedSession)
  }

  const now = 1_800_000_000_000
  // Single running session
  assert.equal(summarizeRunningBot([
    { key: 's1', title: 't1', light: 'running', unread: false, revision: '1', toolName: 'execute', startedAt: now - 3 * 60_000, activityAt: now - 5_000 }
  ], now).label, '正在执行终端命令 · 3m')

  // Multi-session parallel aggregation
  assert.equal(summarizeRunningBot([
    { key: 's1', title: 't1', light: 'running', unread: false, revision: '1', toolName: 'execute', startedAt: now - 4 * 60_000, activityAt: now - 2_000 },
    { key: 's2', title: 't2', light: 'running', unread: false, revision: '2', toolName: 'search', startedAt: now - 2 * 60_000, activityAt: now - 4_000 },
    { key: 's3', title: 't3', light: 'running', unread: false, revision: '3', toolName: 'execute', startedAt: now - 60_000, activityAt: now - 6_000 }
  ], now).label, '3 路并行 · 执行终端/检索 · 4m')

  // Stalled session takes priority in summary
  const stalledSummary = summarizeRunningBot([
    { key: 's1', title: 't1', light: 'running', unread: false, revision: '1', toolName: 'execute', startedAt: now - 10 * 60_000, activityAt: now - 8 * 60_000, stalled: true },
    { key: 's2', title: 't2', light: 'running', unread: false, revision: '2', toolName: 'read_file', startedAt: now - 60_000, activityAt: now - 2_000 }
  ], now)
  assert.equal(stalledSummary.stalled, true)
  assert.equal(stalledSummary.label, '疑似卡顿 · 8m 无进展')
})

test('telemetry display helpers classify iridescent speed tiers, constant deep-sea motion durations and format token counters cleanly', () => {
  const mk = (phase: 'active' | 'waiting' | 'idle' | 'unavailable', total: number | null) => ({
    ...emptyTelemetry(0, phase),
    totalTokPerSec: total
  })
  assert.deepEqual(speedDisplay(mk('idle', 0)), { text: '0', tier: 'idle', active: false, animated: false })
  assert.deepEqual(speedDisplay(mk('waiting', null)), { text: '···', tier: 'waiting', active: false, animated: true })
  assert.deepEqual(speedDisplay(mk('unavailable', null)), { text: '—', tier: 'unavailable', active: false, animated: false })
  assert.deepEqual(speedDisplay(mk('active', 42)), { text: '42', tier: 'cool', active: true, animated: true })
  assert.deepEqual(speedDisplay(mk('active', 120)), { text: '120', tier: 'steady', active: true, animated: true })
  assert.deepEqual(speedDisplay(mk('active', 240)), { text: '240', tier: 'warm', active: true, animated: true })
  assert.deepEqual(speedDisplay(mk('active', 420)), { text: '420', tier: 'hot', active: true, animated: true })

  const dIdle = speedMotionDurations('idle')
  const dUnavail = speedMotionDurations('unavailable')
  const dWait = speedMotionDurations('waiting')
  const dCool = speedMotionDurations('cool')
  const dSteady = speedMotionDurations('steady')
  const dWarm = speedMotionDurations('warm')
  const dHot = speedMotionDurations('hot')
  const deepSea = { aurora: 18, auroraCounter: 24, sheen: 16, orb: 12, orbSwirl: 16 }
  assert.deepEqual(dIdle, { aurora: 0, auroraCounter: 0, sheen: 0, orb: 0, orbSwirl: 0 })
  assert.deepEqual(dUnavail, dIdle)
  // All animated tiers share identical ultra-calm deep-sea durations to prevent CSS animation phase jumps on tier shifts
  assert.deepEqual(dWait, deepSea)
  assert.deepEqual(dCool, deepSea)
  assert.deepEqual(dSteady, deepSea)
  assert.deepEqual(dWarm, deepSea)
  assert.deepEqual(dHot, deepSea)

  assert.equal(formatTokens(850), '850')
  assert.equal(formatTokens(1_540), '1.54K')
  assert.equal(formatTokens(184_200), '184.2K')
  assert.equal(formatTokens(1_240_000), '1.24M')
  assert.equal(formatTokens(216_084_400), '216M')
  assert.equal(formatCacheHitRate(null), '—')
  assert.equal(formatCacheHitRate(94.9), '94.9%')
  assert.equal(formatCacheHitRate(80), '80%')

  // Empty telemetry detection & motion preference helpers
  assert.equal(isTelemetryEmpty(emptyTelemetry(0, 'idle')), true)
  const nonEmpty = emptyTelemetry(0, 'idle')
  nonEmpty.byProvider.claude.samples = 1
  assert.equal(isTelemetryEmpty(nonEmpty), false)
  assert.equal(normalizeMotionPref('force'), 'force')
  assert.equal(normalizeMotionPref('auto'), 'auto')
  assert.equal(normalizeMotionPref('anything-else'), 'auto')
  assert.equal(nextMotionPref('auto'), 'force')
  assert.equal(nextMotionPref('force'), 'auto')
})

test('resolveBotGridLayout keeps 3x2 paged on desktop/tablet and switches mobile (<=760px) to single-column full vertical feed', () => {
  // Wide desktop / Y900 / 1280x800 / iPlay 40 stay strictly 3x2 = 6 paged
  assert.deepEqual(resolveBotGridLayout(1536, 1024), { cols: 3, rows: 2, pageSize: 6, stacked: false })
  assert.deepEqual(resolveBotGridLayout(1280, 800), { cols: 3, rows: 2, pageSize: 6, stacked: false })
  assert.deepEqual(resolveBotGridLayout(1143, 686), { cols: 3, rows: 2, pageSize: 6, stacked: false })
  assert.deepEqual(resolveBotGridLayout(1000, 600), { cols: 3, rows: 2, pageSize: 6, stacked: false })
  // Narrow tablet portrait (761..920) stays 2-column paged
  assert.deepEqual(resolveBotGridLayout(820, 900, 796), { cols: 2, rows: 3, pageSize: 6, stacked: false })
  assert.deepEqual(resolveBotGridLayout(820, 580, 796), { cols: 2, rows: 2, pageSize: 4, stacked: false })
  // Mobile narrow screens (<= 760px: 760 / 430 / 390 / 360 / 320) use 1-column full vertical feed
  for (const [w, h, sw] of [[760, 844, 736], [430, 932, 406], [390, 844, 366], [360, 800, 336], [390, 580, 366], [320, 844, 296]] as const) {
    assert.deepEqual(resolveBotGridLayout(w, h, sw), { cols: 1, rows: 0, pageSize: Number.POSITIVE_INFINITY, stacked: true })
    assert.equal(isMobileViewport(w), true)
  }
  assert.equal(isMobileViewport(761), false)
  assert.equal(isMobileViewport(1000), false)
  assert.equal(isMobileViewport(1536), false)
  // Ultra-narrow stage container (< 312px) also falls back to stacked single column
  assert.deepEqual(resolveBotGridLayout(800, 800, 300), { cols: 1, rows: 0, pageSize: Number.POSITIVE_INFINITY, stacked: true })
})

test('formatChannelTag omits trailing separator dot when detail text is empty', () => {
  assert.equal(formatChannelTag('RELAY', 'E2EE'), 'RELAY · E2EE')
  assert.equal(formatChannelTag('RELAY', '重连中'), 'RELAY · 重连中')
  assert.equal(formatChannelTag('RELAY', ''), 'RELAY')
  assert.equal(formatChannelTag('RELAY', '   '), 'RELAY')
  assert.equal(formatChannelTag('RELAY', null), 'RELAY')
})
