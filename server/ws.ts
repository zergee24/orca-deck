import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export const WS_OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa
} as const

export const DEFAULT_MAX_PAYLOAD_BYTES = 256 * 1024

export type WsDecodedEvent =
  | { type: 'text'; data: string }
  | { type: 'binary'; data: Buffer }
  | { type: 'ping'; data: Buffer }
  | { type: 'pong'; data: Buffer }
  | { type: 'close'; code: number; reason: string }

export class WsProtocolError extends Error {
  code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

export function computeWebSocketAccept(key: string): string {
  return createHash('sha1').update(key + WS_GUID).digest('base64')
}

export function encodeServerFrame(opcode: number, payload: Buffer = Buffer.alloc(0), fin = true): Buffer {
  const len = payload.length
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = firstByte
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = firstByte
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = firstByte
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return len === 0 ? header : Buffer.concat([header, payload])
}

export function encodeClosePayload(code = 1000, reason = ''): Buffer {
  const reasonBuf = reason ? Buffer.from(reason, 'utf8').subarray(0, 123) : Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(2 + reasonBuf.length)
  buf.writeUInt16BE(code, 0)
  if (reasonBuf.length > 0) reasonBuf.copy(buf, 2)
  return buf
}

export class WsFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)
  private fragmentOpcode: number | null = null
  private fragmentChunks: Buffer[] = []
  private fragmentBytes = 0
  private readonly maxPayloadBytes: number
  private readonly requireMask: boolean
  private readonly utf8 = new TextDecoder('utf-8', { fatal: true })

  constructor(options: { maxPayloadBytes?: number; requireMask?: boolean } = {}) {
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES
    this.requireMask = options.requireMask ?? true
  }

  push(chunk: Buffer): WsDecodedEvent[] {
    if (chunk.length === 0) return []
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk])
    const events: WsDecodedEvent[] = []

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]
      const b1 = this.buffer[1]
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (rsv !== 0) throw new WsProtocolError(1002, 'Unsupported WebSocket RSV bits')
      if (this.requireMask && !masked) throw new WsProtocolError(1002, 'Client WebSocket frame must be masked')

      const isControl = (opcode & 0x08) !== 0
      if (isControl && (!fin || payloadLen > 125)) {
        throw new WsProtocolError(1002, 'Invalid WebSocket control frame')
      }

      if (payloadLen === 126) {
        if (this.buffer.length < offset + 2) break
        payloadLen = this.buffer.readUInt16BE(offset)
        offset += 2
      } else if (payloadLen === 127) {
        if (this.buffer.length < offset + 8) break
        const bigLen = this.buffer.readBigUInt64BE(offset)
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          throw new WsProtocolError(1009, 'WebSocket frame exceeds max payload size')
        }
        payloadLen = Number(bigLen)
        offset += 8
      }

      if (payloadLen > this.maxPayloadBytes) {
        throw new WsProtocolError(1009, 'WebSocket frame exceeds max payload size')
      }

      const maskLen = masked ? 4 : 0
      const frameTotal = offset + maskLen + payloadLen
      if (this.buffer.length < frameTotal) break

      let payload: Buffer
      if (masked) {
        const mask0 = this.buffer[offset]
        const mask1 = this.buffer[offset + 1]
        const mask2 = this.buffer[offset + 2]
        const mask3 = this.buffer[offset + 3]
        const start = offset + 4
        payload = Buffer.allocUnsafe(payloadLen)
        for (let i = 0; i < payloadLen; i++) {
          const m = (i & 3) === 0 ? mask0 : (i & 3) === 1 ? mask1 : (i & 3) === 2 ? mask2 : mask3
          payload[i] = this.buffer[start + i] ^ m
        }
      } else {
        payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen))
      }

      this.buffer = frameTotal === this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(frameTotal)

      if (isControl) {
        if (opcode === WS_OPCODE.PING) {
          events.push({ type: 'ping', data: payload })
        } else if (opcode === WS_OPCODE.PONG) {
          events.push({ type: 'pong', data: payload })
        } else if (opcode === WS_OPCODE.CLOSE) {
          if (payload.length === 1) throw new WsProtocolError(1002, 'Invalid close payload')
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
          let reason = ''
          if (payload.length > 2) {
            try {
              reason = this.utf8.decode(payload.subarray(2))
            } catch {
              throw new WsProtocolError(1007, 'Invalid UTF-8 in close reason')
            }
          }
          events.push({ type: 'close', code, reason })
        } else {
          throw new WsProtocolError(1002, `Unknown control opcode ${opcode}`)
        }
        continue
      }

      if (opcode === WS_OPCODE.TEXT || opcode === WS_OPCODE.BINARY) {
        if (this.fragmentOpcode !== null) {
          throw new WsProtocolError(1002, 'New data frame received before fragmented message completed')
        }
        if (fin) {
          events.push(this.finalizeData(opcode, payload))
        } else {
          this.fragmentOpcode = opcode
          this.fragmentChunks = [payload]
          this.fragmentBytes = payload.length
        }
      } else if (opcode === WS_OPCODE.CONTINUATION) {
        if (this.fragmentOpcode === null) {
          throw new WsProtocolError(1002, 'Unexpected continuation frame')
        }
        this.fragmentBytes += payload.length
        if (this.fragmentBytes > this.maxPayloadBytes) {
          throw new WsProtocolError(1009, 'Fragmented WebSocket message exceeds max payload size')
        }
        this.fragmentChunks.push(payload)
        if (fin) {
          const full = Buffer.concat(this.fragmentChunks, this.fragmentBytes)
          const op = this.fragmentOpcode
          this.fragmentOpcode = null
          this.fragmentChunks = []
          this.fragmentBytes = 0
          events.push(this.finalizeData(op, full))
        }
      } else {
        throw new WsProtocolError(1002, `Unsupported data opcode ${opcode}`)
      }
    }

    return events
  }

  private finalizeData(opcode: number, payload: Buffer): WsDecodedEvent {
    if (opcode === WS_OPCODE.TEXT) {
      try {
        return { type: 'text', data: this.utf8.decode(payload) }
      } catch {
        throw new WsProtocolError(1007, 'Invalid UTF-8 in text frame')
      }
    }
    return { type: 'binary', data: payload }
  }
}

export type WebSocketHandlers = {
  onText?: (data: string) => void
  onBinary?: (data: Buffer) => void
  onPing?: (data: Buffer) => void
  onPong?: (data: Buffer) => void
  onClose?: (code: number, reason: string) => void
  onError?: (error: Error) => void
}

export class WebSocketConnection {
  private readonly socket: Duplex
  private readonly decoder: WsFrameDecoder
  private handlers: WebSocketHandlers = {}
  private closeSent = false
  private closedState = false
  private closeCode = 1006
  private closeReason = ''
  private queuedHead: Buffer

  constructor(socket: Duplex, head: Buffer, options: { maxPayloadBytes?: number } = {}) {
    this.socket = socket
    this.queuedHead = head
    this.decoder = new WsFrameDecoder({ maxPayloadBytes: options.maxPayloadBytes, requireMask: true })

    this.socket.on('data', (chunk: Buffer) => this.handleChunk(chunk))
    this.socket.on('error', (err: Error) => {
      this.handlers.onError?.(err)
      this.finish(1006, '')
    })
    this.socket.on('close', () => {
      this.finish(this.closeCode, this.closeReason)
    })
  }

  get closed(): boolean {
    return this.closedState
  }

  get bufferedAmount(): number {
    return this.socket.writableLength
  }

  setHandlers(handlers: WebSocketHandlers) {
    this.handlers = handlers
    if (this.queuedHead.length > 0 && !this.closedState) {
      const head = this.queuedHead
      this.queuedHead = Buffer.alloc(0)
      this.handleChunk(head)
    }
  }

  sendText(text: string): boolean {
    if (this.closedState || this.closeSent || this.socket.destroyed) return false
    return this.socket.write(encodeServerFrame(WS_OPCODE.TEXT, Buffer.from(text, 'utf8')))
  }

  sendJson(value: unknown): boolean {
    return this.sendText(JSON.stringify(value))
  }

  sendBinary(data: Buffer): boolean {
    if (this.closedState || this.closeSent || this.socket.destroyed) return false
    return this.socket.write(encodeServerFrame(WS_OPCODE.BINARY, data))
  }

  ping(payload: Buffer = Buffer.alloc(0)): boolean {
    if (this.closedState || this.closeSent || this.socket.destroyed) return false
    return this.socket.write(encodeServerFrame(WS_OPCODE.PING, payload.subarray(0, 125)))
  }

  close(code = 1000, reason = '') {
    if (this.closedState) return
    this.closeCode = code
    this.closeReason = reason
    if (!this.closeSent && !this.socket.destroyed) {
      this.closeSent = true
      try {
        this.socket.end(encodeServerFrame(WS_OPCODE.CLOSE, encodeClosePayload(code, reason)))
      } catch {
        this.socket.destroy()
      }
    }
    this.finish(code, reason)
  }

  destroy() {
    if (!this.socket.destroyed) this.socket.destroy()
    this.finish(this.closeCode, this.closeReason)
  }

  private handleChunk(chunk: Buffer) {
    if (this.closedState) return
    try {
      const events = this.decoder.push(chunk)
      for (const event of events) {
        if (this.closedState) break
        if (event.type === 'text') {
          this.handlers.onText?.(event.data)
        } else if (event.type === 'binary') {
          this.handlers.onBinary?.(event.data)
        } else if (event.type === 'ping') {
          if (!this.closeSent && !this.socket.destroyed) {
            this.socket.write(encodeServerFrame(WS_OPCODE.PONG, event.data))
          }
          this.handlers.onPing?.(event.data)
        } else if (event.type === 'pong') {
          this.handlers.onPong?.(event.data)
        } else if (event.type === 'close') {
          this.closeCode = event.code
          this.closeReason = event.reason
          if (!this.closeSent && !this.socket.destroyed) {
            this.closeSent = true
            const replyCode = event.code === 1005 ? 1000 : event.code
            try {
              this.socket.end(encodeServerFrame(WS_OPCODE.CLOSE, encodeClosePayload(replyCode, event.reason)))
            } catch {
              this.socket.destroy()
            }
          }
          this.finish(event.code, event.reason)
          break
        }
      }
    } catch (error) {
      const code = error instanceof WsProtocolError ? error.code : 1002
      const reason = error instanceof Error ? error.message.slice(0, 80) : 'Protocol error'
      this.close(code, reason)
    }
  }

  private finish(code: number, reason: string) {
    if (this.closedState) return
    this.closedState = true
    this.handlers.onClose?.(code, reason)
  }
}

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  426: 'Upgrade Required',
  503: 'Service Unavailable'
}

export function rejectWebSocketUpgrade(socket: Duplex, status: number, message: string) {
  if (socket.destroyed) return
  const body = JSON.stringify({ error: message })
  const reason = STATUS_TEXT[status] ?? 'Error'
  const response = [
    `HTTP/1.1 ${status} ${reason}`,
    'Content-Type: application/json; charset=utf-8',
    'Cache-Control: no-store',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    '',
    body
  ].join('\r\n')
  try {
    socket.end(response)
  } catch {
    socket.destroy()
  }
}

export function acceptWebSocketUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: { maxPayloadBytes?: number } = {}
): WebSocketConnection | null {
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase()
  const connection = String(req.headers.connection ?? '').toLowerCase()
  const version = String(req.headers['sec-websocket-version'] ?? '')
  const key = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : ''

  if (
    req.method !== 'GET'
    || !upgrade.split(',').some(v => v.trim() === 'websocket')
    || !connection.split(',').some(v => v.trim() === 'upgrade')
    || version !== '13'
    || !key
    || Buffer.from(key, 'base64').length !== 16
  ) {
    rejectWebSocketUpgrade(socket, 400, '无效的 WebSocket 握手请求')
    return null
  }

  const accept = computeWebSocketAccept(key)
  const response = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    ''
  ].join('\r\n')

  if ('setNoDelay' in socket && typeof (socket as { setNoDelay?: (v: boolean) => void }).setNoDelay === 'function') {
    (socket as { setNoDelay: (v: boolean) => void }).setNoDelay(true)
  }
  socket.write(response)
  return new WebSocketConnection(socket, head, options)
}
