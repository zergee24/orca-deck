import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { readJson, saveJson } from './files.ts'

type Device = { id: string; label: string; hash: string; channel: string; at: number }
type LaunchEntry = { hash: string; label: string; until: number }
export const LAUNCH_TOKEN_TTL_MS = 60_000
const MAX_LAUNCH_TOKENS = 8
export const token = () => randomBytes(32).toString('base64url')
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
function sanitizeLabel(label: unknown, fallback: string) {
  return typeof label === 'string' && label.trim()
    ? label.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/g, '').trim().slice(0, 48)
    : fallback
}
export function equal(a: unknown, b: string) {
  if (typeof a !== 'string') return false
  const first = Buffer.from(a), second = Buffer.from(b)
  return first.length === second.length && timingSafeEqual(first, second)
}

export class Access {
  private secret = randomBytes(32)
  private devices: Device[]
  private file: string
  private code?: { value: string; until: number }
  private launches: LaunchEntry[] = []
  private limits = new Map<string, { start: number; count: number }>()

  constructor(dir: string) {
    this.file = join(dir, 'devices.json')
    this.devices = readJson(this.file, [])
  }

  private pruneLaunches(now: number) {
    if (this.launches.length === 0) return
    this.launches = this.launches.filter(entry => entry.until > now)
  }

  csrf(cookie: string, origin: string) {
    return createHmac('sha256', this.secret).update(JSON.stringify([cookie, origin])).digest('base64url')
  }

  device(cookie: string, channel: string) {
    if (!/^[\w-]{43}$/.test(cookie)) return undefined
    const digest = hash(cookie)
    return this.devices.find(device => device.channel === channel && equal(device.hash, digest))
  }

  pairCode() {
    const value = randomBytes(6).toString('hex').toUpperCase()
    const until = Date.now() + 300_000
    this.code = { value, until }
    return { code: value, expiresAt: until }
  }

  pair(code: unknown, label: unknown, channel: string) {
    const active = this.code
    if (!active || active.until <= Date.now() || typeof code !== 'string' || !equal(code.trim().toUpperCase(), active.value)) return null
    const cookie = token()
    const device = {
      id: randomUUID(), hash: hash(cookie), channel, at: Date.now(),
      label: sanitizeLabel(label, 'ORCA DECK')
    }
    const next = [...this.devices, device]
    saveJson(this.file, next)
    this.devices = next
    this.code = undefined
    return cookie
  }

  launchToken(label?: unknown, ttlMs = LAUNCH_TOKEN_TTL_MS, now = Date.now()) {
    this.pruneLaunches(now)
    const boundedTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.min(ttlMs, 300_000) : LAUNCH_TOKEN_TTL_MS
    const value = token()
    const until = now + boundedTtl
    if (this.launches.length >= MAX_LAUNCH_TOKENS) this.launches.shift()
    this.launches.push({ hash: hash(value), label: sanitizeLabel(label, '本机浏览器'), until })
    return { token: value, expiresAt: until }
  }

  consumeLaunchToken(raw: unknown, channel: string, reuseExisting = false, now = Date.now()): { ok: boolean; cookie?: string } {
    this.pruneLaunches(now)
    if (typeof raw !== 'string' || !/^[\w-]{43}$/.test(raw)) return { ok: false }
    const digest = hash(raw)
    let matchedIndex = -1
    for (let i = 0; i < this.launches.length; i++) {
      if (equal(this.launches[i].hash, digest)) matchedIndex = i
    }
    if (matchedIndex === -1) return { ok: false }
    const [matched] = this.launches.splice(matchedIndex, 1)
    if (matched.until <= now) return { ok: false }
    if (reuseExisting) return { ok: true }
    const cookie = token()
    const device: Device = {
      id: randomUUID(),
      hash: hash(cookie),
      channel,
      at: now,
      label: matched.label
    }
    const next = [...this.devices, device]
    saveJson(this.file, next)
    this.devices = next
    return { ok: true, cookie }
  }

  registerRelay(id: string, ciphertext: string) {
    const device = { id, label: 'Remote', hash: hash(ciphertext), channel: 'relay', at: Date.now() }
    const next = [...this.devices, device]
    saveJson(this.file, next)
    this.devices = next
  }

  hasRelay(id: string, ciphertext?: string) {
    return this.devices.some(d => d.channel === 'relay' && d.id === id && (!ciphertext || equal(d.hash, hash(ciphertext))))
  }

  list() { return this.devices.map(({ id, label, channel, at }) => ({ id, label, channel, at })) }

  revoke(id: string) {
    const next = this.devices.filter(device => device.id !== id)
    if (next.length === this.devices.length) return false
    saveJson(this.file, next)
    this.devices = next
    return true
  }

  allow(key: string, limit: number, duration: number) {
    const now = Date.now()
    const old = this.limits.get(key)
    if (old && now - old.start < duration) return ++old.count <= limit
    if (this.limits.size >= 512) {
      for (const [id, entry] of this.limits) if (now - entry.start >= 60_000) this.limits.delete(id)
      if (this.limits.size >= 512) return false
    }
    this.limits.set(key, { start: now, count: 1 })
    return true
  }
}
