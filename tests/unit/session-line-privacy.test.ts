import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ROOT, allFiles, descendants, parse } from './support/source-scan'

// A planned session's line on its chip (its exercise names) is OWNER-ONLY
// (cybond-specs#2): it is built for the person's own calendar page and nowhere
// else. An ALLOW-LIST over every source file under src, like
// session-sharing-privacy.test.ts: only these files may name the builder or the
// prop that carries the line. Another reader edits the list on purpose.
const LINE_READERS = [
  // The owner's page, which reads the session user's own events.
  'src/app/(app)/calendar/page.tsx',
  // The client it hands the lines to.
  'src/components/calendar/calendar-client.tsx',
  // Builds them.
  'src/lib/session-plan-format.ts',
]

/** Areas that draw someone's events for another person, or for Cy: no chip there gets a line. */
const NO_LINE_AREAS = [
  'src/app/(app)/friends',
  'src/app/(app)/u/[username]',
  'src/components/chat',
  'src/components/profile',
  'src/lib/chat',
  'src/server',
]

const LINE_NAMES = /^(?:buildSessionSummaries|sessionSummaries)$/

/** The other one-line summary of a plan names its exercises too: the same rule, its own list. */
const PLAN_SUMMARY = 'summarizeSessionPlan'
const PLAN_SUMMARY_READERS = [
  // The owner's own editor.
  'src/components/forms/details-editor.tsx',
  // The owner's own events, as their chat request describes them.
  'src/lib/chat/detail-summary.ts',
  // Defines it.
  'src/lib/session-plan-format.ts',
]

function names(file: string): string[] {
  const nodes = descendants(parse(file, readFileSync(path.join(ROOT, file), 'utf8')))
  return nodes
    .filter((node) => ts.isIdentifier(node) || ts.isStringLiteralLike(node))
    .map((node) => node.text)
}

const FILES = allFiles.map((file) => path.relative(ROOT, file).split(path.sep).join('/'))

describe('a session line reaches only its owner', () => {
  it('is built and passed on by the calendar page alone', () => {
    const readers = FILES.filter((file) => names(file).some((name) => LINE_NAMES.test(name)))
    expect(readers.sort()).toEqual([...LINE_READERS].sort())
  })

  it('has its longer form read by the owner’s editor and chat request alone', () => {
    const readers = FILES.filter((file) => names(file).includes(PLAN_SUMMARY))
    expect(readers.sort()).toEqual([...PLAN_SUMMARY_READERS].sort())
  })

  it.each(NO_LINE_AREAS)('%s gives no event a subtitle', (area) => {
    const files = FILES.filter((file) => file.startsWith(`${area}/`))
    expect(files.length).toBeGreaterThan(0)
    expect(files.filter((file) => names(file).includes('subtitle'))).toEqual([])
  })
})
