import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const ORCA = process.env.ORCA_BIN?.trim() || '/Applications/Orca.app/Contents/Resources/bin/orca'
const home = homedir()
const env = {
  HOME: home,
  PATH: [...new Set([
    dirname(ORCA),
    '/Applications/Orca.app/Contents/Resources/bin',
    join(home, '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin'
  ])].join(':')
}
export type Run = { stdout: string; code: number | string | null; signal: string | null }
export function execute(file: string, args: string[], input?: string): Promise<Run> {
  return new Promise(resolve => {
    const child = execFile(file, args, { shell: false, env, timeout: 20_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      resolve({ stdout, code: error ? error.code ?? null : 0, signal: error?.signal ?? null })
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

export class Serial {
  private tail = Promise.resolve()
  private reads = new Map<string, Promise<unknown>>()

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task)
    this.tail = next.then(() => {}, () => {})
    return next
  }

  read<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.reads.get(key)
    if (existing) return existing as Promise<T>
    const next = this.run(task).finally(() => this.reads.delete(key))
    this.reads.set(key, next)
    return next
  }
}

export function envelope(run: Run) {
  try { return JSON.parse(run.stdout) } catch { return null }
}

export class Orca {
  readonly queue = new Serial()
  private launch: typeof execute

  constructor(launch = execute) { this.launch = launch }

  raw(args: string[], input?: string) { return this.launch(ORCA, [...args, '--json'], input) }

  async result(args: string[]) {
    const run = await this.raw(args)
    const json = envelope(run)
    if (run.code !== 0 || json?.ok !== true || !json.result) throw new Error('Orca CLI 读取失败')
    return json.result
  }

  read(args: string[]) { return this.queue.read(JSON.stringify(args), () => this.result(args)) }

  system(file: string, args: string[]) { return this.launch(file, args) }
}
