// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'

const ROOT = path.resolve(__dirname, '../../../..')
const FIXTURES = path.join(ROOT, 'evals/cy/fixtures')
const CHAT_DIR = path.join(ROOT, 'src/lib/chat')

/** `system-prompt.ts:27` or `tool-definitions.ts:57-60`: drifts on every edit. */
const LINE_CITATION = /\b[\w-]+\.ts:\d+/
/** `system-prompt.ts §'## Tone'`: a file plus literal text that file contains. */
const SECTION_CITATION = /([\w-]+\.ts) §'([^']+)'/g

interface NoteEntry {
  readonly file: string
  readonly notes: string
}

function readNotes(): readonly NoteEntry[] {
  return readdirSync(FIXTURES)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({
      file: f,
      notes: String(
        (JSON.parse(readFileSync(path.join(FIXTURES, f), 'utf8')) as { notes?: unknown }).notes ??
          '',
      ),
    }))
}

describe('cy eval fixture notes', () => {
  const entries = readNotes()

  it('cite a section name, never a line number', () => {
    const offenders = entries.filter((e) => LINE_CITATION.test(e.notes)).map((e) => e.file)
    expect(offenders).toEqual([])
  })

  it('cite a section anchor that still appears in the named file', () => {
    const missing: string[] = []
    let cited = 0
    for (const { file, notes } of entries) {
      for (const match of notes.matchAll(SECTION_CITATION)) {
        const source = match[1] as string
        const anchor = match[2] as string
        cited += 1
        const text = readFileSync(path.join(CHAT_DIR, source), 'utf8')
        if (!text.includes(anchor)) missing.push(`${file}: ${source} §'${anchor}'`)
      }
    }
    expect(cited).toBeGreaterThan(0)
    expect(missing).toEqual([])
  })
})
