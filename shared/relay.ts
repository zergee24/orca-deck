// WebCrypto on both ends. Only the endpoints import this module.
const utf8 = new TextEncoder()
export function encode(bytes: Uint8Array) {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
export function decode(value: string) {
  if (typeof value !== 'string' || !/^[\w-]+$/.test(value)) throw new Error('Invalid encoding')
  const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0))
  if (encode(bytes) !== value) throw new Error('Noncanonical encoding')
  return bytes
}
export const nonce = () => encode(crypto.getRandomValues(new Uint8Array(24)))
export type Pair = { d: string; c: string; p: string }
export type Keys = { c2h: CryptoKey; h2c: CryptoKey; auth: CryptoKey }
export type Device = { deckId: string; deviceId: string; keys: Keys }

const ecdh = { name: 'ECDH', namedCurve: 'P-256' }
const mac = { name: 'HMAC', hash: 'SHA-256' }
export async function ephemeral() {
  const pair = await crypto.subtle.generateKey(ecdh, false, ['deriveBits'])
  return { privateKey: pair.privateKey, pub: encode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))) }
}
export const clientProof = (pair: Pair, pub: string, n: string) => ['c2h', pair.d, pair.p, pub, n].join('|')
export const hostProof = (pair: Pair, pub: string, n: string, id: string, h: string) =>
  ['h2c', pair.d, pair.p, pub, n, id, h].join('|')
export const hello = (dir: string, deckId: string, deviceId: string, sid: string, n: string, at: number) =>
  [dir, deckId, deviceId, sid, n, at].join('|')

export async function sign(secret: CryptoKey | string, text: string) {
  const key = typeof secret === 'string' ? await crypto.subtle.importKey('raw', utf8.encode(secret), mac, false, ['sign']) : secret
  return encode(new Uint8Array(await crypto.subtle.sign(mac, key, utf8.encode(text))))
}
export async function derive(privateKey: CryptoKey, pub: string, deckId: string, deviceId: string, nonceC: string, nonceH: string) {
  const other = await crypto.subtle.importKey('raw', decode(pub), ecdh, false, [])
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: other }, privateKey, 256)
  const key = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits'])
  const salt = new Uint8Array([...decode(nonceC), ...decode(nonceH)])
  const info = utf8.encode('orca-deck-e2ee-v1|' + deckId + '|' + deviceId)
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, 256))
}
export async function importKeys(root: Uint8Array<ArrayBuffer>): Promise<Keys> {
  const key = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveKey'])
  root.fill(0)
  const expand = (dir: string, algorithm: AesKeyGenParams | HmacImportParams, usage: KeyUsage[]) =>
    crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8.encode('orca-deck-v1|' + dir) },
      key, algorithm, false, usage)
  const aes = { name: 'AES-GCM', length: 256 }
  return {
    c2h: await expand('c2h', aes, ['encrypt', 'decrypt']),
    h2c: await expand('h2c', aes, ['encrypt', 'decrypt']),
    auth: await expand('auth', { ...mac, length: 256 }, ['sign', 'verify'])
  }
}

export type Frame = { t: 'enc'; deckId: string; deviceId: string; sid: string; seq: number; iv: string; ct: string }
type Direction = 'h2c' | 'c2h'
const CHUNK = 320 * 1024
const MAX_MESSAGE = 16 * 1024 * 1024

// Serialize sends including chunk boundaries. Receive is called from a per-connection serial queue.
export function channel(device: Device, sid: string, out: Direction, write: (frame: Frame) => void, fail: () => void) {
  const { deckId, deviceId, keys } = device
  let sent = 0, received = 0, pending = 0
  let tail = Promise.resolve()
  const chunks: Uint8Array[] = []
  let size = 0
  const aad = (dir: Direction, seq: number) => utf8.encode(['orca-deck-v1', deckId, deviceId, sid, dir, seq].join('|'))
  return {
    get pending() { return pending },
    send(value: object) {
      const data = utf8.encode(JSON.stringify(value))
      if (data.length > MAX_MESSAGE || pending > MAX_MESSAGE) return fail()
      pending += data.length
      tail = tail.then(async () => {
        for (let i = 0; i < data.length; i += CHUNK) {
          const seq = ++sent
          const iv = crypto.getRandomValues(new Uint8Array(12))
          const part = data.subarray(i, i + CHUNK)
          const block = new Uint8Array(1 + part.length)
          block[0] = i + CHUNK < data.length ? 1 : 0
          block.set(part, 1)
          const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(out, seq) }, keys[out], block)
          write({ t: 'enc', deckId, deviceId, sid, seq, iv: encode(iv), ct: encode(new Uint8Array(ct)) })
        }
      }).catch(fail).finally(() => { pending -= data.length })
    },
    async receive(frame: Frame) {
      const dir = out === 'h2c' ? 'c2h' : 'h2c'
      if (frame.t !== 'enc' || frame.deckId !== deckId || frame.deviceId !== deviceId ||
          frame.sid !== sid || frame.seq !== received + 1) throw new Error('Out of sequence')
      const iv = decode(frame.iv)
      if (iv.length !== 12) throw new Error('Invalid IV')
      const plain = new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad(dir, frame.seq) }, keys[dir], decode(frame.ct)))
      received++
      size += plain.length - 1
      if (plain.length < 2 || plain[0] > 1 || size > MAX_MESSAGE) throw new Error('Invalid message')
      chunks.push(plain.subarray(1))
      if (plain[0]) return
      const data = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length }
      chunks.length = size = 0
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
    }
  }
}
