import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  defaultAgyDirs,
  defaultCodexDirs,
  TELEMETRY_MAX_DURATION_MS,
  TELEMETRY_MIN_DURATION_MS,
  TelemetrySampler
} from '../server/telemetry.ts'

function iso(ms: number) {
  return new Date(ms).toISOString()
}

function setMtime(path: string, ms: number) {
  const sec = ms / 1000
  utimesSync(path, sec, sec)
}

test('Codex token_usage_record computes throughput, avoids double-counting reasoning/paired token_count, dedupes response_id and normalizes cache hit rate', () => {
  const root = mkdtempSync(join(tmpdir(), 'deck-tel-codex-'))
  try {
    const now = Date.now()
    const file = join(root, 'rollout-modern.jsonl')
    const lines = [
      // Boundary at now - 10s, usage at now - 6s => 4s duration, 400 output tokens => 100 tok/s
      JSON.stringify({ timestamp: iso(now - 10_000), type: 'response_item', payload: { type: 'message', role: 'user' } }),
      JSON.stringify({
        timestamp: iso(now - 6_000),
        type: 'token_usage_record',
        payload: {
          response_id: 'resp_001',
          usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 400, reasoning_output_tokens: 150 }
        }
      }),
      // Duplicate response_id must be ignored
      JSON.stringify({
        timestamp: iso(now - 5_500),
        type: 'token_usage_record',
        payload: {
          response_id: 'resp_001',
          usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 400, reasoning_output_tokens: 150 }
        }
      }),
      // Paired legacy token_count in modern file must NOT be double counted
      JSON.stringify({
        timestamp: iso(now - 5_400),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 400, reasoning_output_tokens: 150 },
            last_token_usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 400, reasoning_output_tokens: 150 }
          }
        }
      })
    ]
    writeFileSync(file, lines.join('\n') + '\n')
    setMtime(file, now - 5_000)

    const sampler = new TelemetrySampler({ codexDirs: [root], agyDirs: [] })
    const snap = sampler.sample(now, true)
    assert.equal(snap.phase, 'active')
    assert.equal(snap.totalTokPerSec, 100)
    assert.equal(snap.byProvider.codex.tokPerSec, 100)
    assert.equal(snap.byProvider.codex.todayOutput, 400) // reasoning NOT added on top
    assert.equal(snap.byProvider.codex.todayInput, 2_000) // uncached input = 10000 - 8000
    assert.equal(snap.byProvider.codex.todayCacheRead, 8_000)
    assert.equal(snap.byProvider.codex.samples, 1)
    assert.equal(snap.today.outputTokens, 400)
    assert.equal(snap.today.inputTokens, 2_000)
    assert.equal(snap.today.cacheReadTokens, 8_000)
    assert.equal(snap.today.cacheHitRate, 80) // 8000 / (2000 + 8000) = 80%
    assert.equal(snap.today.history.length, 15)

    // After active 20s window expires: waiting when running bots exist, idle (0) when none run
    const later = now + 25_000
    const waitingSnap = sampler.sample(later, true)
    assert.equal(waitingSnap.phase, 'waiting')
    assert.equal(waitingSnap.totalTokPerSec, null)
    const idleSnap = sampler.sample(later, false)
    assert.equal(idleSnap.phase, 'idle')
    assert.equal(idleSnap.totalTokPerSec, 0)
  } finally {
    rmSync(root, { recursive: true })
  }
})

test('Codex legacy event_msg/token_count handles deltas, duplicate snapshots, counter reset and duration bounds', () => {
  const root = mkdtempSync(join(tmpdir(), 'deck-tel-legacy-'))
  try {
    const now = Date.now()
    const file = join(root, 'rollout-legacy.jsonl')
    const lines = [
      // Call 1: 2s duration, 200 out => 100 tok/s
      JSON.stringify({ timestamp: iso(now - 14_000), type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({
        timestamp: iso(now - 12_000),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 5_000, cached_input_tokens: 3_000, output_tokens: 200, reasoning_output_tokens: 50 },
            last_token_usage: { input_tokens: 5_000, cached_input_tokens: 3_000, output_tokens: 200, reasoning_output_tokens: 50 }
          }
        }
      }),
      // Duplicate identical total_token_usage snapshot must be skipped
      JSON.stringify({
        timestamp: iso(now - 11_000),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 5_000, cached_input_tokens: 3_000, output_tokens: 200, reasoning_output_tokens: 50 }
          }
        }
      }),
      // Call 2: < 0.5s abnormal duration (300ms) -> tokens counted in today, speed sample rejected
      JSON.stringify({ timestamp: iso(now - 10_300), type: 'response_item', payload: { type: 'custom_tool_call_output' } }),
      JSON.stringify({
        timestamp: iso(now - 10_000),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 6_000, cached_input_tokens: 3_500, output_tokens: 350, reasoning_output_tokens: 60 }
          }
        }
      }),
      // Call 3: counter reset + 2s duration, 100 out => 50 tok/s
      JSON.stringify({ timestamp: iso(now - 6_000), type: 'response_item', payload: { type: 'function_call_output' } }),
      JSON.stringify({
        timestamp: iso(now - 4_000),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1_000, cached_input_tokens: 500, output_tokens: 100 },
            last_token_usage: { input_tokens: 1_000, cached_input_tokens: 500, output_tokens: 100 }
          }
        }
      })
    ]
    writeFileSync(file, lines.join('\n') + '\n')
    setMtime(file, now - 3_000)

    const sampler = new TelemetrySampler({ codexDirs: [root], agyDirs: [] })
    const snap = sampler.sample(now, true)
    assert.equal(snap.phase, 'active')
    // Sequential calls 1 (200 tok / 2s) + 3 (100 tok / 2s) in same file => 300 / 4s = 75 tok/s (not 150!)
    assert.equal(snap.byProvider.codex.tokPerSec, 75)
    assert.equal(snap.byProvider.codex.todayOutput, 200 + 150 + 100)
    assert.equal(snap.byProvider.codex.samples, 3)
  } finally {
    rmSync(root, { recursive: true })
  }
})

test('AGY transcript.jsonl measures planner throughput via next step & EOF mtime, ignores USER_INPUT wait and filters duration anomalies', () => {
  const root = mkdtempSync(join(tmpdir(), 'deck-tel-agy-'))
  try {
    const now = Date.now()
    const logsDir = join(root, 'sess-1', 'brain', 'conv-1', '.system_generated', 'logs')
    mkdirSync(logsDir, { recursive: true })
    const file = join(logsDir, 'transcript.jsonl')
    const lines = [
      // Turn 1: planner starts at now - 16s, GENERIC tool starts at now - 12s => 4s, 400 tok => 100 tok/s
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: iso(now - 17_000) }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(now - 16_000), model: 'demo-planner-model', input_tokens: 1_000, cache_read_tokens: 9_000, output_tokens: 400 }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: iso(now - 12_000) }),
      // Turn 2: > 15m gap before USER_INPUT must NOT distort speed
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: iso(now - 11_800), model: 'demo-planner-model', input_tokens: 500, cache_read_tokens: 9_500, output_tokens: 200 }),
      // Turn 3 (EOF pending): created at now - 6s, file mtime at now - 2s => 4s, 600 tok => 150 tok/s
      JSON.stringify({ step_index: 4, type: 'USER_INPUT', created_at: iso(now - 7_000) }),
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', created_at: iso(now - 6_000), model: 'demo-planner-model', input_tokens: 200, cache_read_tokens: 9_800, output_tokens: 600 })
    ]
    writeFileSync(file, lines.join('\n') + '\n')
    setMtime(file, now - 2_000)

    const sampler = new TelemetrySampler({ codexDirs: [], agyDirs: [root] })
    const snap = sampler.sample(now, true)
    assert.equal(snap.phase, 'active')
    // Turn 1 (400 / 4s) + Turn 3 (600 / 4s) in same file => 1000 / 8s = 125 tok/s
    assert.equal(snap.byProvider.agy.tokPerSec, 125)
    assert.equal(snap.byProvider.agy.todayOutput, 1_200)
    assert.equal(snap.byProvider.agy.todayInput, 1_700)
    assert.equal(snap.byProvider.agy.todayCacheRead, 28_300)
    assert.equal(snap.today.cacheHitRate, 94.3)
    assert.equal(snap.byProvider.agy.samples, 3)

    // Appending a > 15m anomalous interval step produces 0 speed sample
    const past = now - TELEMETRY_MAX_DURATION_MS - 10_000
    const badFile = join(root, 'sess-2', 'brain', 'conv-2', '.system_generated', 'logs', 'transcript.jsonl')
    mkdirSync(join(root, 'sess-2', 'brain', 'conv-2', '.system_generated', 'logs'), { recursive: true })
    writeFileSync(badFile, [
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', created_at: iso(past), output_tokens: 999, input_tokens: 10, cache_read_tokens: 0 }),
      JSON.stringify({ step_index: 1, type: 'GENERIC', created_at: iso(now - 1_000) })
    ].join('\n') + '\n')
    setMtime(badFile, now - 1_000)
    const snap2 = sampler.sample(now, true, true)
    assert.equal(snap2.byProvider.agy.tokPerSec, 125) // anomalous >15m call excluded from speed
    assert.equal(TELEMETRY_MIN_DURATION_MS, 500)
    assert.equal(TELEMETRY_MAX_DURATION_MS, 15 * 60_000)
  } finally {
    rmSync(root, { recursive: true })
  }
})

test('incremental byteOffset tailing handles appended lines, partial lines, parallel files, symlinks, compressed files and env overrides', () => {
  const root = mkdtempSync(join(tmpdir(), 'deck-tel-incr-'))
  try {
    const codexDir = join(root, 'codex')
    const agyDir = join(root, 'agy')
    const outside = join(root, 'outside.jsonl')
    mkdirSync(codexDir, { recursive: true })
    mkdirSync(agyDir, { recursive: true })
    const now = Date.now()

    // Symlink & compressed files must be skipped
    writeFileSync(outside, JSON.stringify({ timestamp: iso(now - 2_000), type: 'token_usage_record', payload: { response_id: 'evil', usage: { output_tokens: 9999 } } }) + '\n')
    symlinkSync(outside, join(codexDir, 'symlink.jsonl'))
    writeFileSync(join(codexDir, 'compressed.jsonl.zst'), 'not-plain-jsonl\n')
    writeFileSync(join(codexDir, 'compressed.jsonl.gz'), 'not-plain-jsonl\n')

    const f1 = join(codexDir, 'session-a.jsonl')
    const f2 = join(codexDir, 'session-b.jsonl')
    // Prefix filler larger than custom initialTailBytes (256 bytes) to verify tail-only initial read
    const oldFiller = JSON.stringify({ timestamp: iso(now - 60_000), type: 'token_usage_record', payload: { response_id: 'old_skipped', usage: { output_tokens: 5000 } } }) + '\n'
    writeFileSync(f1, oldFiller.repeat(4) + JSON.stringify({ timestamp: iso(now - 8_000), type: 'event_msg', payload: { type: 'task_started' } }) + '\n')
    writeFileSync(f2, JSON.stringify({ timestamp: iso(now - 8_000), type: 'event_msg', payload: { type: 'task_started' } }) + '\n')
    setMtime(f1, now - 7_000)
    setMtime(f2, now - 7_000)

    const env = { ORCA_DECK_CODEX_DIRS: codexDir, ORCA_DECK_AGY_DIRS: agyDir }
    assert.deepEqual(defaultCodexDirs(env), [codexDir])
    assert.deepEqual(defaultAgyDirs(env), [agyDir])

    const sampler = new TelemetrySampler({ env, initialTailBytes: 220 })
    const first = sampler.sample(now, true)
    assert.equal(sampler.trackedCount, 2) // symlink + compressed skipped
    assert.equal(first.byProvider.codex.todayOutput, 0) // old filler skipped by tail read

    // Append incomplete line without newline -> must wait until newline arrives
    const line1 = JSON.stringify({ timestamp: iso(now - 4_000), type: 'token_usage_record', payload: { response_id: 'r-a1', usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 200 } } })
    appendFileSync(f1, line1.slice(0, 40))
    const mid = sampler.sample(now, true)
    assert.equal(mid.byProvider.codex.todayOutput, 0)

    // Finish line1 on f1 (200 / 4s = 50 tok/s) AND append parallel call on f2 (400 / 4s = 100 tok/s)
    appendFileSync(f1, line1.slice(40) + '\n')
    appendFileSync(f2, JSON.stringify({ timestamp: iso(now - 4_000), type: 'token_usage_record', payload: { response_id: 'r-b1', usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 400 } } }) + '\n')
    const after = sampler.sample(now, true)
    assert.equal(after.phase, 'active')
    // Parallel sessions aggregate: 50 + 100 = 150 tok/s
    assert.equal(after.totalTokPerSec, 150)
    assert.equal(after.byProvider.codex.todayOutput, 600)
    assert.equal(after.byProvider.codex.samples, 2)
  } finally {
    rmSync(root, { recursive: true })
  }
})

test('missing telemetry directories degrade silently to idle', () => {
  const sampler = new TelemetrySampler({
    codexDirs: ['/tmp/definitely-missing-orca-deck-codex-dir'],
    agyDirs: ['/tmp/definitely-missing-orca-deck-agy-dir']
  })
  const snap = sampler.sample(Date.now(), false)
  assert.equal(snap.phase, 'idle')
  assert.equal(snap.totalTokPerSec, 0)
  assert.equal(snap.today.outputTokens, 0)
  assert.equal(snap.today.cacheHitRate, null)
})
