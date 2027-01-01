import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/db', () => ({ db: { select: vi.fn() } }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/queries/friends', () => ({ getFriendshipBetween: vi.fn() }))

import { db } from '@/db'
import type { EventRowDb } from '@/server/queries/events'
import { toMcpEvent } from '@/server/core/reads'
import { getFriendshipBetween } from '@/server/queries/friends'
import { getProfileWeekEvents } from '@/server/queries/profile'
import { ROOT, SOURCE_FILE, SRC, TEST_FILE, descendants, parse } from './support/source-scan'

// The two marks on a session (`events.sharing_by_hand`, `events.made_beside_moved`)
// serve the writes that rebuild, share or merge a series. No friend, profile,
// search, API, Cy or MCP shape names them. Modelled on
// session-sharing-privacy.test.ts: an ALLOW-LIST over every source file under
// src, and the shapes built from a whole row, run on one that has both.

/** The files whose code may name a mark. */
const MARK_READERS = [
  // Defines them.
  'src/db/schema.ts',
  // Their own shape test (its subject is schema.ts, not a sibling file).
  'src/db/schema-session-sharing.test.ts',
  // Which sessions an Undo opens again, and what they share.
  'src/lib/series-merge-late.ts',
  'src/lib/sharing-strictness.ts',
  // Marks a session a stored choice holds.
  'src/lib/session-sharing.ts',
  // The one place that says when a save marks a session, and when a row counts as marked.
  'src/server/core/sharing-by-hand.ts',
  // Hand the marks on to the rows a save, a merge, a fill or an import writes.
  'src/server/core/series-keep.ts',
  'src/server/core/series-merge.ts',
  // Marks a session a merge takes off the import.
  'src/server/core/series-merge-sharing.ts',
  'src/server/core/series.ts',
  'src/server/generation.ts',
  'src/server/google-import/plan.ts',
]
/** Tests of the readers above that sit under another name. */
const READER_TESTS = [
  'src/server/core/series-opened-count.test.ts',
  'src/server/core/series-sharing.sql.test.ts',
  'src/server/core/series.sql.test.ts',
]

/** Areas that answer someone, which the scan must be seen to cover. */
const MUST_BE_SCANNED_WHOLE = [
  'src/app',
  'src/components',
  'src/lib/chat',
  'src/server/actions',
  'src/server/api-v1',
  'src/server/core',
  'src/server/mcp',
  'src/server/queries',
]

const MARK_NAMES = /\b(?:sharingByHand|sharing_by_hand|madeBesideMoved|made_beside_moved)\b/
const TEST_SUFFIX = /\.test(?=\.[cm]?[jt]sx?$)/

/** The text a node carries into the program: an identifier or a string or template part. */
function codeText(node: ts.Node): string | null {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text
  if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) return node.text
  return null
}

function namesMark(file: string, source: string): boolean {
  return descendants(parse(file, source)).some((node) => {
    const text = codeText(node)
    return text !== null && MARK_NAMES.test(text)
  })
}

/** A test may name a mark when its subject may. */
function mayRead(file: string): boolean {
  if (MARK_READERS.includes(file) || READER_TESTS.includes(file)) return true
  return TEST_FILE.test(file) && MARK_READERS.includes(file.replace(TEST_SUFFIX, ''))
}

function violations(file: string, source: string): string[] {
  return namesMark(file, source) && !mayRead(file) ? [`${file} names a mark`] : []
}

const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8')

function sourcesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && SOURCE_FILE.test(entry.name))
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)))
    .sort()
}

const scanned = sourcesUnder(SRC)
/** The whole-tree scan parses every source file; a loaded CI runner needs more than the default 5 s. */
const WHOLE_TREE_SCAN_TIMEOUT_MS = 60_000

describe('which code names the marks', () => {
  it.each(MUST_BE_SCANNED_WHOLE)('reads every source file under %s', (directory) => {
    const listed = sourcesUnder(path.join(ROOT, directory))
    expect(listed.length).toBeGreaterThan(0)
    expect(scanned).toEqual(expect.arrayContaining(listed))
  })

  it.each([...MARK_READERS, ...READER_TESTS])('%s names one, so no entry is unused', (file) => {
    expect(namesMark(file, read(file))).toBe(true)
  })

  it(
    'no other file under src does',
    () => {
      expect(scanned.flatMap((file) => violations(file, read(file)))).toEqual([])
    },
    WHOLE_TREE_SCAN_TIMEOUT_MS,
  )

  it.each([
    ['a selected column', 'src/server/queries/profile.ts', 'const c = { a: events.sharingByHand }'],
    ['raw SQL', 'src/server/mcp/read-tools.ts', 'sql`select made_beside_moved from events`'],
    ['a string key', 'src/lib/chat/tools.ts', "row['madeBesideMoved']"],
  ])('refuses %s', (_name, file, source) => {
    expect(violations(file, source)).toEqual([`${file} names a mark`])
  })

  it('allows a comment', () => {
    expect(violations('src/lib/chat/tools.ts', '// sharing_by_hand is not read here')).toEqual([])
  })
})

describe('the shapes built from a whole row', () => {
  const OWNER = 'owner-1'
  const VIEWER = 'viewer-1'
  const AT = new Date('2027-01-06T12:00:00Z')
  // Cast: the type refuses the import's marks, which only a read of the bare table has.
  const MARKED = {
    id: 'e1',
    userId: OWNER,
    seriesId: 's1',
    seriesSlot: 0,
    title: 'Gym',
    description: null,
    startAt: AT,
    endAt: new Date('2027-01-06T13:00:00Z'),
    allDay: false,
    location: null,
    color: null,
    status: 'pending',
    fixed: false,
    visibility: 'public',
    locationVisible: true,
    descriptionVisible: true,
    sharingByHand: true,
    madeBesideMoved: true,
    importKeys: ['google-series-1'],
    importDay: '2027-01-04',
    movedFromAt: null,
    tracked: false,
    weeklyTarget: null,
    details: [],
    remindMinutesBefore: null,
    reminderSentAt: null,
    createdAt: AT,
    updatedAt: AT,
  } as unknown as EventRowDb
  // Where the session came from (migration 0072) is as private as the two marks.
  const PRIVATE_NAMES = new RegExp(`${MARK_NAMES.source}|importKeys|importDay|google-series-1`, 'g')
  const marksIn = (value: unknown): readonly string[] =>
    JSON.stringify(value).match(PRIVATE_NAMES) ?? []

  beforeEach(() => {
    const where = vi.fn().mockResolvedValue([MARKED, { ...MARKED, visibility: 'busy' }])
    vi.mocked(db.select).mockReturnValue({ from: () => ({ where }) } as never)
  })

  it('reads them from the row itself, so the check below sees a leak', () => {
    expect(marksIn(MARKED)).toHaveLength(5)
  })

  it.each([
    ['the owner', OWNER, null],
    ['a friend', VIEWER, { status: 'accepted' }],
    ['anyone else', VIEWER, null],
  ])('a profile week answers %s without them', async (_who, viewer, friendship) => {
    vi.mocked(getFriendshipBetween).mockResolvedValue(friendship as never)

    const week = await getProfileWeekEvents(viewer, OWNER, '2027-01-06', 'UTC')

    expect(week).toHaveLength(2)
    expect(marksIn(week)).toEqual([])
  })

  it('a connected app is answered without them', () => {
    expect(marksIn(toMcpEvent(MARKED, null))).toEqual([])
  })
})
