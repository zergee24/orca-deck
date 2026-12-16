import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

export function readJson<T>(file: string, initial: T): T {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return initial
    throw error
  }
}

export function saveJson(file: string, data: unknown) {
  const next = file + '.next'
  writeFileSync(next, JSON.stringify(data), { mode: 0o600, flush: true })
  chmodSync(next, 0o600)
  renameSync(next, file)
}
