import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function defaultProfileStateDbPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const override = env.ORCA_DECK_PROFILE_STATE_DB?.trim()
  if (override) return override
  return join(home, 'Library/Application Support/orca/profiles/local-default/profile-state.db')
}

export function parseBotSidebarOrder(payload: unknown): Map<string, number> {
  const order = new Map<string, number>()
  let parsed: unknown = payload
  if (typeof payload === 'string') {
    try { parsed = JSON.parse(payload) } catch { return order }
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { bots?: unknown }).bots))
      ? (parsed as { bots: unknown[] }).bots
      : null
  if (!entries) return order
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const id = (entry as { id?: unknown }).id
    const sidebarOrder = (entry as { sidebarOrder?: unknown }).sidebarOrder
    if (typeof id === 'string' && id && typeof sidebarOrder === 'number' && Number.isFinite(sidebarOrder)) {
      order.set(id, sidebarOrder)
    }
  }
  return order
}

export function readBotSidebarOrder(dbPath = defaultProfileStateDbPath()): Map<string, number> {
  if (!dbPath || !existsSync(dbPath)) return new Map()
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 500 })
    const row = db.prepare('SELECT payload FROM profile_state_documents WHERE domain = ?').get('bots') as { payload?: unknown } | undefined
    if (!row || row.payload === undefined) return new Map()
    return parseBotSidebarOrder(row.payload)
  } catch {
    return new Map()
  } finally {
    try { db?.close() } catch { /* Ignore close errors on read-only fallback. */ }
  }
}

export function sortBotsBySidebarOrder<T extends { id: string }>(
  bots: readonly T[],
  order: ReadonlyMap<string, number>,
): T[] {
  if (!order.size) return [...bots]
  return bots
    .map((bot, index) => ({ bot, index, rank: order.get(bot.id) ?? Infinity }))
    .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
    .map(entry => entry.bot)
}
