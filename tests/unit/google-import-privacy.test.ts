import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ROOT, SOURCE_FILE, SRC, TEST_FILE, descendants, parse } from './support/source-scan'

// The Google import tables are OWNER-ONLY (docs/agents/google-import.md): no
// friend, profile, search, Cy or MCP shape reads `google_event_links` or
// `google_import_calendars`. This file holds that with an ALLOW-LIST OF
// READERS over every source file under src, on the model of
// gear-privacy.test.ts: only the files in TABLE_READERS may name either table
// in code (a drizzle identifier, a schema property, or raw SQL in a string).
// A comment is not a read. A later slice that gives the tables another reader
// edits the list on purpose, in the change that adds it. It also holds that
// src/server/google-import stays plain server-only: no 'use server' directive.

/** The files whose code may name either import table. */
const TABLE_READERS = [
  // Defines both tables.
  'src/db/schema.ts',
  // The schema's own shape test (its subject is schema.ts, not a sibling file).
  'src/db/schema-google-import.test.ts',
  // The sync engine: the slots generation skips, and the run. Its plan (plan.ts)
  // is pure and names neither table.
  'src/server/google-import/skip-slots.ts',
  'src/server/google-import/sync.ts',
  // The picker (refresh, select, list), disconnect (keep or remove) and Restore,
  // owner-scoped by their userId argument.
  'src/server/google-import/manage.ts',
  // The rounds: one person's "Sync now" and the on-demand sync's staleness read,
  // both owner-scoped by their userId argument. No cross-person read remains.
  'src/server/google-import/runs.ts',
  // Which of the person's own rows the import still writes (#444): ids only,
  // owner-scoped by its userId argument, for the edit dialog's overwrite note.
  'src/server/google-import/links.ts',
  // The collapse of stored duplicates (#377): one person's links that share a
  // uid key across calendars, owner-scoped by its userId argument; it logs ids
  // and counts only. Its planner (collapse-plan.ts) is pure and names neither table.
  'src/server/google-import/collapse.ts',
]

/** The readers the scan must find reading, so it cannot quietly go empty. */
const KNOWN_READERS = [
  'src/db/schema.ts',
  'src/server/google-import/skip-slots.ts',
  'src/server/google-import/sync.ts',
  'src/server/google-import/manage.ts',
  'src/server/google-import/runs.ts',
  'src/server/google-import/links.ts',
  'src/server/google-import/collapse.ts',
]

/** Cross-user, Cy and MCP areas the scan must be seen to cover. */
const MUST_BE_SCANNED_WHOLE = [
  'src/app/(app)/friends',
  'src/app/(app)/u/[username]',
  'src/app/api/chat',
  'src/lib/chat',
  'src/server/actions',
  'src/server/core',
  'src/server/mcp',
  'src/server/queries',
]

const IMPORT_DIRECTORY = 'src/server/google-import'
const TABLE_NAMES =
  /\b(?:googleEventLinks|googleImportCalendars|google_event_links|google_import_calendars)\b/
const TEST_SUFFIX = /\.test(?=\.[cm]?[jt]sx?$)/
const USE_SERVER = 'use server'

/** The text a node carries into the program: an identifier or a string or template part. */
function codeText(node: ts.Node): string | null {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text
  if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) return node.text
  return null
}

/** Whether a source names either table outside its comments. */
function namesTable(file: string, source: string): boolean {
  return descendants(parse(file, source)).some((node) => {
    const text = codeText(node)
    return text !== null && TABLE_NAMES.test(text)
  })
}

/** A test may read the tables when its subject may. */
function mayRead(file: string): boolean {
  if (TABLE_READERS.includes(file)) return true
  return TEST_FILE.test(file) && TABLE_READERS.includes(file.replace(TEST_SUFFIX, ''))
}

function readerViolations(file: string, source: string): string[] {
  return namesTable(file, source) && !mayRead(file) ? [`${file} names a Google import table`] : []
}

/** Every 'use server' directive in a source: the module's or a function's own. */
function useServerDirectives(file: string, source: string): string[] {
  return descendants(parse(file, source))
    .filter(
      (node) =>
        ts.isExpressionStatement(node) &&
        ts.isStringLiteral(node.expression) &&
        node.expression.text === USE_SERVER,
    )
    .map((node) => `${file}: ${node.getText()}`)
}

const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8')

/** Every source file under `directory` (relative to the repo root), tests included, sorted. */
function sourcesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && SOURCE_FILE.test(entry.name))
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)))
    .sort()
}

const scanned = sourcesUnder(SRC)

/** The whole-tree scan parses every source file; a loaded CI runner needs more than the default 5 s. */
const WHOLE_TREE_SCAN_TIMEOUT_MS = 60_000

const CHAT_FIXTURE = 'src/lib/chat/fixture.ts'
const MCP_FIXTURE = 'src/server/mcp/fixture.ts'

describe('Google import privacy: the scan', () => {
  it.each(MUST_BE_SCANNED_WHOLE)('reads every source file under %s', (directory) => {
    const listed = sourcesUnder(path.join(ROOT, directory))
    expect(listed.length).toBeGreaterThan(0)
    expect(scanned).toEqual(expect.arrayContaining(listed))
  })

  it('reads every listed reader, and finds the known ones reading', () => {
    expect(scanned).toEqual(expect.arrayContaining(TABLE_READERS))
    for (const file of KNOWN_READERS) expect(namesTable(file, read(file))).toBe(true)
  })

  it(
    'no file under src names an import table beyond the allow-list',
    () => {
      expect(scanned.flatMap((file) => readerViolations(file, read(file)))).toEqual([])
    },
    WHOLE_TREE_SCAN_TIMEOUT_MS,
  )
})

describe('Google import privacy: a reader that is not listed is refused', () => {
  it.each([
    ['an imported table', CHAT_FIXTURE, "import { googleEventLinks } from '@/db/schema'"],
    ['the other table', MCP_FIXTURE, "import { googleImportCalendars } from '@/db/schema'"],
    ['the table through the schema', CHAT_FIXTURE, 'const table = schema.googleEventLinks'],
    ['a computed property', CHAT_FIXTURE, "const table = schema['googleImportCalendars']"],
    ['raw SQL', MCP_FIXTURE, 'const q = sql`select etag from google_event_links`'],
    ['raw SQL in a string', MCP_FIXTURE, "const q = 'select * from google_import_calendars'"],
    [
      'raw SQL after a substitution',
      MCP_FIXTURE,
      'const q = sql`select ${col} from google_event_links`',
    ],
    [
      'a test of an unlisted file',
      'src/lib/chat/tools.test.ts',
      'db.select().from(googleEventLinks)',
    ],
    ['a profile query', 'src/server/queries/profile.ts', 'db.select().from(googleEventLinks)'],
  ])('%s', (_name, file, source) => {
    expect(readerViolations(file, source)).toEqual([`${file} names a Google import table`])
  })

  it.each([
    ['a comment', CHAT_FIXTURE, '// never reads google_event_links\n/** googleImportCalendars */'],
    ['a name that only starts the same', CHAT_FIXTURE, 'const googleEventLinksCount = 0'],
    ['a listed reader', 'src/server/google-import/sync.ts', 'db.select().from(googleEventLinks)'],
    ['a test of a listed reader', 'src/server/google-import/sync.test.ts', 'googleEventLinks'],
  ])('allows %s', (_name, file, source) => {
    expect(readerViolations(file, source)).toEqual([])
  })
})

describe('Google import privacy: plain server-only modules', () => {
  it('no file under src/server/google-import has a use server directive', () => {
    const files = sourcesUnder(path.join(ROOT, IMPORT_DIRECTORY))
    expect(files).toEqual(
      expect.arrayContaining([`${IMPORT_DIRECTORY}/plan.ts`, `${IMPORT_DIRECTORY}/sync.ts`]),
    )
    expect(files.flatMap((file) => useServerDirectives(file, read(file)))).toEqual([])
  })

  it.each([
    ['a module directive', "'use server'\nexport async function f() {}"],
    ['a double-quoted directive', '"use server"\nexport async function f() {}'],
    ['a function directive', "export async function f() {\n  'use server'\n}"],
  ])('refuses %s', (_name, source) => {
    expect(useServerDirectives(`${IMPORT_DIRECTORY}/fixture.ts`, source)).not.toEqual([])
  })

  it.each([
    ['a comment', "// never 'use server'\nexport async function f() {}"],
    ['a string that is not a statement', "const note = 'use server'"],
  ])('allows %s', (_name, source) => {
    expect(useServerDirectives(`${IMPORT_DIRECTORY}/fixture.ts`, source)).toEqual([])
  })
})
