import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  ContextLensEngine,
  ContextLensStateMachine,
  ENTER_DEBOUNCE_MS,
  EXIT_GRACE_MS,
  MIN_DWELL_MS,
  parseWatcherEventLine
} from '../server/context-lens.ts'
import {
  MATCH_SCORE_THRESHOLD,
  matchContext,
  normalizeUrl,
  readOrcaChromeStore,
  type ContextMatchCorpus,
  type RawContextSignal
} from '../server/context-matcher.ts'
import { resolveRightRailArbitration } from '../src/state.ts'
import type { ContextLensSnapshot, Item } from '../shared/types.ts'

type CorpusSample = {
  id: string
  expectMatch: boolean
  expectedIds?: string[]
  signal: RawContextSignal
  forbiddenLeaks?: string[]
}

const corpusFixture = JSON.parse(
  readFileSync(new URL('./context-lens-corpus.json', import.meta.url), 'utf8')
) as {
  corpus: ContextMatchCorpus
  samples: CorpusSample[]
}

test('offline 30-sample corpus meets recall >= 85%, false-positive rate <= 5%, and zero raw title/URL leakage', () => {
  const positives = corpusFixture.samples.filter(s => s.expectMatch)
  const negatives = corpusFixture.samples.filter(s => !s.expectMatch)
  assert.ok(positives.length >= 14, `expected >= 14 positive samples, got ${positives.length}`)
  assert.ok(negatives.length >= 14, `expected >= 14 negative samples, got ${negatives.length}`)

  let truePositives = 0
  let falsePositives = 0
  const missedPositives: string[] = []
  const trippedNegatives: string[] = []

  for (const sample of positives) {
    const res = matchContext(sample.signal, corpusFixture.corpus)
    const ids = res.matches.map(m => m.id)
    const expectedAny = (sample.expectedIds ?? []).every(id => ids.includes(id))
    assert.ok(res.matches.every(m => m.score >= MATCH_SCORE_THRESHOLD), `${sample.id} score below threshold`)
    assert.ok(res.matches.length <= 5, `${sample.id} exceeded Top 5`)
    if (res.matches.length > 0 && expectedAny) {
      truePositives++
    } else {
      missedPositives.push(`${sample.id} (got: ${ids.join(',')})`)
    }

    // Hard privacy assertion: serialized payload must NEVER contain raw windowTitle, raw url, query or fragment
    const snapshot: ContextLensSnapshot = {
      enabled: true,
      active: res.matches.length > 0,
      sourceApp: res.sourceApp,
      sourceKind: res.sourceKind,
      matchedAt: 1760009000000,
      reason: res.reason,
      matches: res.matches,
      permissionMissing: false
    }
    const serialized = JSON.stringify(snapshot)
    if (sample.signal.windowTitle && sample.signal.windowTitle.length >= 4) {
      assert.equal(serialized.includes(sample.signal.windowTitle), false, `${sample.id} leaked raw windowTitle`)
    }
    if (sample.signal.url) {
      assert.equal(serialized.includes(sample.signal.url), false, `${sample.id} leaked raw url`)
      const norm = normalizeUrl(sample.signal.url)
      if (norm) {
        assert.equal(serialized.includes(norm), false, `${sample.id} leaked normalized url`)
      }
    }
    for (const leak of sample.forbiddenLeaks ?? []) {
      assert.equal(serialized.includes(leak), false, `${sample.id} leaked forbidden token: ${leak}`)
    }
  }

  for (const sample of negatives) {
    const res = matchContext(sample.signal, corpusFixture.corpus)
    if (res.matches.length > 0) {
      falsePositives++
      trippedNegatives.push(`${sample.id} -> ${res.matches.map(m => `${m.id}(${m.score}:${m.reason})`).join(',')}`)
    }
  }

  const recall = truePositives / positives.length
  const fpRate = falsePositives / negatives.length

  assert.ok(
    fpRate <= 0.05,
    `false positive rate ${(fpRate * 100).toFixed(1)}% exceeded 5%: ${trippedNegatives.join('; ')}`
  )
  assert.ok(
    recall >= 0.85,
    `positive recall ${(recall * 100).toFixed(1)}% below 85%: ${missedPositives.join('; ')}`
  )
})

test('normalizeUrl strips query, fragment, credentials, default ports, and rejects non-http schemes', () => {
  assert.equal(
    normalizeUrl('https://user:pass@GitHub.com:443/acme/deck-core/pull/42/?token=secret#comment-1'),
    'https://github.com/acme/deck-core/pull/42'
  )
  assert.equal(normalizeUrl('http://localhost:3722/items/?q=1#top'), 'http://localhost:3722/items')
  assert.equal(normalizeUrl('chrome://newtab'), null)
  assert.equal(normalizeUrl('file:///etc/passwd'), null)
  assert.equal(normalizeUrl('about:blank'), null)
})

test('ContextLensStateMachine enforces 3s debounce, same-entity hysteresis, 20s min dwell, 10s exit grace, and immediate lock clear', () => {
  let clock = 100_000
  const emissions: ContextLensSnapshot[] = []
  const machine = new ContextLensStateMachine({
    now: () => clock,
    getCorpus: () => corpusFixture.corpus,
    readOrcaChrome: () => ({ knowledge: [], activeContext: null }),
    onChange: snap => emissions.push(snap)
  })

  // 1. Permission event updates permissionMissing without activating Lens
  machine.handleEvent({ type: 'permission', accessibility: false }, clock)
  assert.equal(machine.current().permissionMissing, true)
  assert.equal(machine.current().active, false)

  // 2. 3s enter debounce (switching at +1.5s resets timer)
  machine.handleEvent({
    type: 'context',
    sourceKind: 'chrome',
    windowTitle: 'Fix reconnect loop · Pull Request #42 · acme-lab/deck-core - Google Chrome',
    url: 'https://github.com/acme-lab/deck-core/pull/42?token=secret_1'
  }, clock)
  clock += 1_500
  machine.evaluate(clock)
  assert.equal(machine.current().active, false)

  // Rapid tab switch before 3s completes -> resets debounce
  machine.handleEvent({
    type: 'context',
    sourceKind: 'lark-doc',
    windowTitle: '灰度发布自动回滚演练清单评审版 - 飞书云文档',
    url: null
  }, clock)
  clock += ENTER_DEBOUNCE_MS - 1
  machine.evaluate(clock)
  assert.equal(machine.current().active, false)

  clock += 1
  machine.evaluate(clock)
  const firstShown = machine.current()
  assert.equal(firstShown.active, true)
  assert.equal(firstShown.sourceApp, '飞书文档')
  assert.equal(firstShown.sourceKind, 'lark-doc')
  assert.equal(firstShown.matches[0]?.id, 'item:431')
  const firstShownAt = firstShown.matchedAt!
  const emissionsAfterFirst = emissions.length

  // Hard privacy check on state machine output
  assert.equal(JSON.stringify(firstShown).includes('评审版'), false)

  // 3. Same-entity hysteresis: different title hitting the same entity (#431) does NOT re-flash
  clock += 4_000
  machine.handleEvent({
    type: 'context',
    sourceKind: 'lark-doc',
    windowTitle: '灰度发布自动回滚演练清单 V2 - 飞书云文档',
    url: null
  }, clock)
  clock += ENTER_DEBOUNCE_MS
  machine.evaluate(clock)
  assert.equal(machine.current().matchedAt, firstShownAt)
  assert.equal(emissions.length, emissionsAfterFirst)

  // 4. 20s minimum dwell: switching to different entity (#402) before 20s defers replacement
  clock += 2_000 // elapsed since firstShownAt = 9s
  machine.handleEvent({
    type: 'context',
    sourceKind: 'chrome',
    windowTitle: 'Fix reconnect loop · Pull Request #42 · acme-lab/deck-core - Google Chrome',
    url: 'https://github.com/acme-lab/deck-core/pull/42?token=secret_2#frag'
  }, clock)
  clock += ENTER_DEBOUNCE_MS // elapsed = 12s < 20s
  machine.evaluate(clock)
  assert.equal(machine.current().matches[0]?.id, 'item:431', 'must hold current lens during 20s dwell')

  clock = firstShownAt + MIN_DWELL_MS - 1
  machine.evaluate(clock)
  assert.equal(machine.current().matches[0]?.id, 'item:431', 'still 1ms before 20s dwell expiry')

  clock = firstShownAt + MIN_DWELL_MS
  machine.evaluate(clock)
  assert.equal(machine.current().matches[0]?.id, 'item:402', 'must switch once 20s dwell expires')
  assert.equal(machine.current().sourceApp, 'Google Chrome')
  assert.equal(JSON.stringify(machine.current()).includes('secret_2'), false)

  // 5. 10s exit grace when switching away to non-whitelisted app
  clock += 2_000
  machine.handleEvent({ type: 'inactive', reason: 'other-app' }, clock)
  clock += EXIT_GRACE_MS - 1
  machine.evaluate(clock)
  assert.equal(machine.current().active, true, 'must retain lens during 10s exit grace')
  clock += 1
  machine.evaluate(clock)
  assert.equal(machine.current().active, false)
  assert.deepEqual(machine.current().matches, [])

  // 6. Immediate clear on screen lock (does not wait for 10s grace or 20s dwell)
  clock += 1_000
  machine.handleEvent({
    type: 'context',
    sourceKind: 'lark-doc',
    windowTitle: '支付网关熔断降级压测报告 - 飞书文档',
    url: null
  }, clock)
  clock += ENTER_DEBOUNCE_MS
  machine.evaluate(clock)
  assert.equal(machine.current().active, true)

  clock += 500
  machine.handleEvent({ type: 'locked' }, clock)
  assert.equal(machine.current().active, false)
  assert.deepEqual(machine.current().matches, [])

  // Events while locked are ignored until unlocked
  clock += 5_000
  machine.handleEvent({
    type: 'context',
    sourceKind: 'lark-doc',
    windowTitle: '支付网关熔断降级压测报告 - 飞书文档',
    url: null
  }, clock)
  clock += ENTER_DEBOUNCE_MS + 1_000
  machine.evaluate(clock)
  assert.equal(machine.current().active, false)
})

test('readOrcaChromeStore opens exploration.sqlite read-only, parses tables & active-context.json, and degrades safely on missing/corrupt DB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-orca-chrome-'))
  try {
    // Missing files degrade cleanly
    const missing = readOrcaChromeStore({ dir })
    assert.deepEqual(missing.knowledge, [])
    assert.equal(missing.activeContext, null)

    // Create synthetic exploration.sqlite matching real orca-chrome tables
    const dbPath = join(dir, 'exploration.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE topics(id INTEGER PRIMARY KEY, title TEXT UNIQUE, intent TEXT, keywords TEXT, updated_at INTEGER);
      CREATE TABLE nodes(id INTEGER PRIMARY KEY, kind TEXT, title TEXT, note TEXT, url TEXT, summary TEXT, created INTEGER);
      CREATE TABLE trail_steps(id INTEGER PRIMARY KEY, title TEXT, url TEXT, summary TEXT);
    `)
    db.prepare('INSERT INTO topics(id, title, intent, keywords, updated_at) VALUES (1, ?, ?, ?, ?)').run(
      '向量检索重排', '提升混合检索精度', JSON.stringify(['向量检索', '重排', 'bm25']), Date.now()
    )
    db.prepare('INSERT INTO nodes(id, kind, title, note, url, summary, created) VALUES (9, ?, ?, ?, ?, ?, ?)').run(
      'page', 'WebAudio RingBuffer 低延迟实践', '实测笔记', 'https://engineering.example.invalid/webaudio?token=stripme', '零抖动音频摘要', Date.now()
    )
    db.prepare('INSERT INTO trail_steps(id, title, url, summary) VALUES (3, ?, ?, ?)').run(
      '边缘音频桥接采样率抖动排查', 'https://notes.example.invalid/audio/step3?a=1', '最近探索步骤'
    )
    db.close()

    // Without active-context.json -> falls back to latest trail_steps
    const loaded1 = readOrcaChromeStore({ dir })
    assert.ok(loaded1.knowledge.some(k => k.id === 'topic:1' && k.title === '向量检索重排'))
    assert.ok(loaded1.knowledge.some(k => k.id === 'node:9' && k.url === 'https://engineering.example.invalid/webaudio'))
    assert.equal(loaded1.activeContext?.title, '边缘音频桥接采样率抖动排查')

    // With fresh active-context.json -> prefers active-context.json
    writeFileSync(join(dir, 'active-context.json'), JSON.stringify({
      title: 'ClickHouse Cold Storage Partition Compaction',
      url: 'https://wiki.example.invalid/ch?secret=xyz',
      updatedAt: Date.now()
    }))
    const loaded2 = readOrcaChromeStore({ dir })
    assert.equal(loaded2.activeContext?.title, 'ClickHouse Cold Storage Partition Compaction')

    // Corrupt sqlite degrades without crashing
    writeFileSync(dbPath, 'NOT A VALID SQLITE FILE')
    const corrupt = readOrcaChromeStore({ dir })
    assert.deepEqual(corrupt.knowledge, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ContextLensEngine manages zero-resident watcher process lifecycle and strips raw context from snapshots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-lens-engine-'))
  try {
    const mockWatcher = join(dir, 'mock-context-watcher.mjs')
    writeFileSync(mockWatcher, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ type: 'permission', accessibility: true }) + '\\n');
setTimeout(() => {
  process.stdout.write(JSON.stringify({
    type: 'context',
    sourceKind: 'chrome',
    bundleId: 'com.google.Chrome',
    windowTitle: 'Secret PR Review · Pull Request #42 · acme-lab/deck-core - Google Chrome',
    url: 'https://github.com/acme-lab/deck-core/pull/42?auth=SUPER_SECRET_TOKEN#diff-1'
  }) + '\\n');
}, 20);
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`, 'utf8')
    chmodSync(mockWatcher, 0o700)

    const snapshots: ContextLensSnapshot[] = []
    const engine = new ContextLensEngine({
      configDir: dir,
      platform: 'darwin',
      env: { ...process.env, ORCA_DECK_CONTEXT_WATCHER_BIN: mockWatcher },
      enterDebounceMs: 60,
      minDwellMs: 200,
      exitGraceMs: 100,
      getCorpus: () => corpusFixture.corpus,
      readOrcaChrome: () => ({ knowledge: [], activeContext: null }),
      onChange: snap => snapshots.push(snap)
    })

    try {
      // Before any SSE client connects -> 0 resident process
      engine.start()
      await new Promise(r => setTimeout(r, 50))
      assert.equal(engine.isRunning, false, 'must not spawn watcher when 0 SSE clients')

      // First SSE client connects -> spawns watcher and publishes sanitized snapshot
      engine.setClientsActive(true)
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 2_000
        const check = () => {
          if (engine.current().active) return resolve()
          if (Date.now() > deadline) return reject(new Error('timed out waiting for ContextLens activation'))
          setTimeout(check, 20)
        }
        check()
      })

      assert.equal(engine.isRunning, true)
      const snap = engine.current()
      assert.equal(snap.active, true)
      assert.equal(snap.sourceApp, 'Google Chrome')
      assert.equal(snap.matches[0]?.id, 'item:402')
      const json = JSON.stringify(snap)
      assert.equal(json.includes('SUPER_SECRET_TOKEN'), false)
      assert.equal(json.includes('Secret PR Review'), false)
      assert.equal(json.includes('https://github.com/acme-lab/deck-core/pull/42'), false)

      // Last SSE client disconnects -> watcher exits cleanly (0 resident)
      engine.setClientsActive(false)
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 1_500
        const check = () => {
          if (!engine.isRunning) return resolve()
          if (Date.now() > deadline) return reject(new Error('watcher did not exit when clients disconnected'))
          setTimeout(check, 20)
        }
        check()
      })
      assert.equal(engine.current().active, false)
    } finally {
      await engine.stop()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseWatcherEventLine validates NDJSON and ignores malformed or unknown event types', () => {
  assert.deepEqual(parseWatcherEventLine('{"type":"locked"}'), { type: 'locked' })
  assert.deepEqual(parseWatcherEventLine('{"type":"permission","accessibility":false}'), { type: 'permission', accessibility: false })
  assert.equal(parseWatcherEventLine('{"type":"context","sourceKind":"wecom","windowTitle":"企业微信"}'), null)
  assert.equal(parseWatcherEventLine('not-json'), null)
})

test('resolveRightRailArbitration strictly enforces Privacy > P1 > P2 > P3 > P4 priority', () => {
  const pendingItem: Item = {
    uid: 'i-1', number: 1701, botId: 'b1', owner: 'Bot', title: '待拍板事项',
    status: 'needs_you', version: 1, lastEventId: 'e1', chatId: 'c1', updatedAt: Date.now()
  }
  const activeLens: ContextLensSnapshot = {
    enabled: true,
    active: true,
    sourceApp: 'Google Chrome',
    sourceKind: 'chrome',
    matchedAt: 1000,
    reason: '关联事项 · PR/MR 双重命中',
    matches: [{ id: 'item:402', kind: 'item', title: '#402 重构心跳', reason: 'PR/MR 双重命中', score: 105, itemNumber: 402 }],
    permissionMissing: false
  }

  // Privacy hides Context Lens completely
  const priv = resolveRightRailArbitration({
    privacy: true, selection: undefined, items: [], liveLens: activeLens, pinnedLens: null, lensPaused: false
  })
  assert.equal(priv.priority, 'privacy')
  assert.equal(priv.effectiveSelection.type, 'needs')
  assert.equal(priv.showLensCue, false)

  // P1 holds user selection and shows cue inside fixed slot
  const p1 = resolveRightRailArbitration({
    privacy: false, selection: { type: 'bot', id: 'b1' }, items: [], liveLens: activeLens, pinnedLens: null, lensPaused: false
  })
  assert.equal(p1.priority, 'P1')
  assert.equal(p1.effectiveSelection.type, 'bot')
  assert.equal(p1.showLensSlot, true)
  assert.equal(p1.showLensCue, true)

  // P2 protects Needs You item and reserves fixed slot with cue
  const p2 = resolveRightRailArbitration({
    privacy: false, selection: undefined, items: [pendingItem], liveLens: activeLens, pinnedLens: null, lensPaused: false
  })
  assert.equal(p2.priority, 'P2')
  assert.equal(p2.effectiveSelection.type, 'item')
  assert.equal(p2.showLensSlot, true)
  assert.equal(p2.showLensCue, true)

  // P3 takes over when standby & unpaused & active
  const p3 = resolveRightRailArbitration({
    privacy: false, selection: undefined, items: [], liveLens: activeLens, pinnedLens: null, lensPaused: false
  })
  assert.equal(p3.priority, 'P3')
  assert.equal(p3.effectiveSelection.type, 'lens')
  assert.equal(p3.activeLens?.sourceApp, 'Google Chrome')

  // Paused falls back to P4
  const paused = resolveRightRailArbitration({
    privacy: false, selection: undefined, items: [], liveLens: activeLens, pinnedLens: null, lensPaused: true
  })
  assert.equal(paused.priority, 'P4')
  assert.equal(paused.effectiveSelection.type, 'needs')

  // Pinned lens remains displayed in P3 even when live lens goes inactive
  const pinned = resolveRightRailArbitration({
    privacy: false,
    selection: undefined,
    items: [],
    liveLens: { ...activeLens, active: false, matches: [] },
    pinnedLens: activeLens,
    lensPaused: false
  })
  assert.equal(pinned.priority, 'P3')
  assert.equal(pinned.effectiveSelection.type, 'lens')
  assert.equal(pinned.activeLens?.sourceApp, 'Google Chrome')
})
