import { startDeckServer } from './runtime.ts'

process.umask(0o077)

const server = await startDeckServer()
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void server.stop()
  })
}
