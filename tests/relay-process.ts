import { createRelay } from '../relay/index.ts'
import { WebSocketConnection } from '../server/ws.ts'

// Test process only. Observe every outgoing text frame, including forwarded client and host messages.
const write = WebSocketConnection.prototype.sendText
WebSocketConnection.prototype.sendText = function (text) {
  process.send!({ frame: text })
  return write.call(this, text)
}
const { server, stop } = createRelay(process.env.ORCA_RELAY_HOST_SECRET!)
server.listen(0, '127.0.0.1', () => process.send!({ port: (server.address() as { port: number }).port }))
process.once('disconnect', stop)
