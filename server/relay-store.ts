import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { configFilePath } from './config.ts'
import { readJson, saveJson } from './files.ts'
import { equal, token, type Access } from './access.ts'

type Config = { enabled: boolean; url: string; deckId: string }
type ConfigFile = { relay?: Config }
type Sealed = { iv: string; ct: string; tag: string }

function origin(raw: string) {
  const url = new URL(raw)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
    throw new Error('Relay requires HTTPS')
  }
  return url.origin
}

function keychain(deck: string, name: string, value?: string) {
  if (!/^[a-f0-9-]{36}$/.test(deck)) throw new Error('Invalid deck')
  const service = 'orca-deck.relay.' + deck
  // Never put the password in argv or propagate security's stderr.
  const result = value
    ? spawnSync('/usr/bin/security', ['-i'], {
      input: 'add-generic-password -U -s ' + service + ' -a ' + name + ' -w "' + value + '"\n', encoding: 'utf8'
    })
    : spawnSync('/usr/bin/security', ['find-generic-password', '-s', service, '-a', name, '-w'], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error('Keychain unavailable')
  return result.stdout.trim()
}

export function relayStore(dir: string, env: NodeJS.ProcessEnv, access: Access) {
  const config = configFilePath(dir)
  const file = join(dir, 'relay-keys.json')
  const read = () => readJson<ConfigFile>(config, {})
  const sealed = () => readJson<Record<string, Sealed>>(file, {})
  let master: Buffer | undefined

  function load() {
    const info = read().relay
    if (!info?.enabled) return
    const secret = env.ORCA_RELAY_HOST_SECRET || keychain(info.deckId, 'host')
    const key = env.ORCA_RELAY_MASTER_KEY || keychain(info.deckId, 'master')
    if (!secret || !/^[\w-]{43}$/.test(key)) throw new Error('Missing Relay credentials')
    master = Buffer.from(key, 'base64url')
    return { ...info, url: origin(info.url), secret }
  }

  function setup(url: string, password?: string) {
    const current = read()
    const deckId = current.relay?.deckId ?? randomUUID()
    const relay = { deckId, url: origin(url), enabled: true }
    if (!env.ORCA_RELAY_HOST_SECRET && password) {
      if (!/^[\w+/=-]{32,128}$/.test(password)) throw new Error('Invalid secret')
      keychain(deckId, 'host', password)
      if (!equal(keychain(deckId, 'host'), password)) throw new Error('Keychain write failed')
    }
    if (!env.ORCA_RELAY_MASTER_KEY && !current.relay) {
      const key = token()
      keychain(deckId, 'master', key)
      if (!equal(keychain(deckId, 'master'), key)) throw new Error('Keychain write failed')
    }
    if (!env.ORCA_RELAY_HOST_SECRET && !keychain(deckId, 'host')) throw new Error('Missing host secret')
    saveJson(config, { ...current, relay })
  }

  function register(id: string, root: Uint8Array) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', master!, iv)
    cipher.setAAD(Buffer.from(id))
    const ct = Buffer.concat([cipher.update(root), cipher.final()])
    const entry = { iv: iv.toString('base64url'), ct: ct.toString('base64url'), tag: cipher.getAuthTag().toString('base64url') }
    saveJson(file, { ...sealed(), [id]: entry })
    access.registerRelay(id, entry.ct)
  }
  function lookup(id: string) {
    const entry = sealed()[id]
    if (!entry || !access.hasRelay(id, entry.ct)) return
    const cipher = createDecipheriv('aes-256-gcm', master!, Buffer.from(entry.iv, 'base64url'))
    cipher.setAAD(Buffer.from(id))
    cipher.setAuthTag(Buffer.from(entry.tag, 'base64url'))
    return new Uint8Array(Buffer.concat([cipher.update(Buffer.from(entry.ct, 'base64url')), cipher.final()]))
  }
  function revoke(id: string) {
    const keys = sealed()
    delete keys[id]
    saveJson(file, keys)
    access.revoke(id)
  }
  function off() {
    const current = read()
    if (current.relay) saveJson(config, { ...current, relay: { ...current.relay, enabled: false } })
    master?.fill(0)
    master = undefined
    saveJson(file, {})
    for (const device of access.list()) if (device.channel === 'relay') access.revoke(device.id)
  }
  return { setup, load, register, lookup, revoke, off, config: () => read().relay }
}
