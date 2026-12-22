import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'

const SRC = path.resolve(__dirname, '../../../src')
// Only a confirm counts itself on the limiter first (cybond-specs#52), so only it
// may tell the shared write to skip the limiter.
const ALLOWED = new Set(['server/chat-action-writes.ts', 'server/chat-event-writes.ts'])

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) return sourceFiles(full)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : []
  })
}

describe("the 'counted' write that skips the chat limiter", () => {
  it('is passed only by the action-card confirm', () => {
    const users = sourceFiles(SRC)
      .filter((file) => readFileSync(file, 'utf8').includes("'counted'"))
      .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
    expect(users.filter((file) => !ALLOWED.has(file))).toEqual([])
    expect(users).toContain('server/chat-action-writes.ts')
  })
})
