import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ROOT, SOURCE_FILE, SRC, TEST_FILE, descendants, parse } from './support/source-scan'

// What stays of a deleted account's deals is read and written by the server's own
// deal, deletion and clean-up code only: no page, action, search, Cy or MCP shape
// reads `deleted_account_grants`. Modelled on site-blocking-privacy.test.ts: an
// ALLOW-LIST over every source file under src. Only the files in TABLE_READERS may
// name the table in code (a comment is not a read). A change that gives it another
// reader edits the list on purpose.

/** The files whose code may name the table. */
const TABLE_READERS = [
  // Defines it.
  'src/db/schema.ts',
  // The table's own shape test (its subject is schema.ts, not a sibling file).
  'src/db/schema-deleted-grants.test.ts',
  // Writes a row for each deal of the account it deletes.
  'src/server/account-delete/rows.ts',
  // Deletes the rows that are old enough.
  'src/server/cron/kept-grants.ts',
  // Counts them, and looks for the hash of the email a deal is claimed with.
  'src/server/promotion-store.ts',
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

const TABLE_NAMES = /\b(?:deletedAccountGrants|deleted_account_grants)\b/
const TEST_SUFFIX = /\.test(?=\.[cm]?[jt]sx?$)/

/** The text a node carries into the program: an identifier or a string or template part. */
function codeText(node: ts.Node): string | null {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text
  if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) return node.text
  return null
}

function namesTable(file: string, source: string): boolean {
  return descendants(parse(file, source)).some((node) => {
    const text = codeText(node)
    return text !== null && TABLE_NAMES.test(text)
  })
}

/** A test may name the table when its subject may. */
function mayRead(file: string): boolean {
  if (TABLE_READERS.includes(file)) return true
  return TEST_FILE.test(file) && TABLE_READERS.includes(file.replace(TEST_SUFFIX, ''))
}

function violations(file: string, source: string): string[] {
  return namesTable(file, source) && !mayRead(file) ? [`${file} names the kept grants table`] : []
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
const CHAT_FIXTURE = 'src/lib/chat/fixture.ts'

describe('deleted account grants boundary', () => {
  it.each(MUST_BE_SCANNED_WHOLE)('reads every source file under %s', (directory) => {
    const listed = sourcesUnder(path.join(ROOT, directory))
    expect(listed.length).toBeGreaterThan(0)
    expect(scanned).toEqual(expect.arrayContaining(listed))
  })

  it.each(TABLE_READERS)('%s names the table, so no entry allows more than is used', (file) => {
    expect(namesTable(file, read(file))).toBe(true)
  })

  it(
    'no file under src names the table beyond the allow-list',
    () => {
      expect(scanned.flatMap((file) => violations(file, read(file)))).toEqual([])
    },
    WHOLE_TREE_SCAN_TIMEOUT_MS,
  )

  it.each([
    ['an import', CHAT_FIXTURE, "import { deletedAccountGrants } from '@/db/schema'"],
    ['the schema object', CHAT_FIXTURE, 'const table = schema.deletedAccountGrants'],
    ['raw SQL', 'src/server/mcp/fixture.ts', 'sql`select 1 from deleted_account_grants`'],
    ['a relation key', 'src/server/queries/profile.ts', "db.query['deletedAccountGrants']"],
    ['a test of an unlisted file', 'src/lib/chat/fixture.test.ts', 'deletedAccountGrants'],
  ])('refuses %s', (_name, file, source) => {
    expect(violations(file, source)).toEqual([`${file} names the kept grants table`])
  })

  it.each([
    ['a comment', CHAT_FIXTURE, '// deleted_account_grants is server-only'],
    ['a name that only starts the same', CHAT_FIXTURE, 'const deletedAccountGrantsCount = 0'],
    ['a test of a listed file', 'src/db/schema.test.ts', 'deletedAccountGrants'],
  ])('allows %s', (_name, file, source) => {
    expect(violations(file, source)).toEqual([])
  })
})
