import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ROOT, SOURCE_FILE, SRC, TEST_FILE, descendants, parse } from './support/source-scan'

// The sites a person blocks are OWNER-ONLY (#841): no friend, profile, search,
// Cy or MCP shape reads `site_block_rules`. Modelled on
// session-sharing-privacy.test.ts: an ALLOW-LIST over every source file under
// src. Only the files in TABLE_READERS may name the table in code (a comment is
// not a read), and only those in STORE_LOADERS may load the store that reads it.
// A change that gives it another reader edits a list on purpose.

/** The files whose code may name the table. */
const TABLE_READERS = [
  // Defines it.
  'src/db/schema.ts',
  // The table's own shape test (its subject is schema.ts, not a sibling file).
  'src/db/schema-site-blocking.test.ts',
  // The one reader and writer: every function binds the caller's id in SQL.
  'src/server/site-blocking/store.ts',
]

/** The files that may load that store, each with the caller's id from where it is proven. */
const STORE_LOADERS = [
  // The session's, from auth().
  'src/app/(app)/settings/page.tsx',
  'src/server/actions/site-blocking.ts',
  // The verified token's.
  'src/server/site-blocking/endpoint.ts',
]
const STORE_FOLDER = 'src/server/site-blocking/'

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

const TABLE_NAMES = /\b(?:siteBlockRules|site_block_rules)\b/
/**
 * Every file that could break a rule: a parsed name or string is its source
 * text unless an escape spells it, so one with a backslash is always parsed.
 */
const WORTH_PARSING = /siteBlockRules|site_block_rules|\/store|\\/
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

/** Any module path to the store: an import, a re-export, a dynamic import or a mock. */
function loadsStore(file: string, source: string): boolean {
  return descendants(parse(file, source)).some((node) => {
    if (!ts.isStringLiteralLike(node)) return false
    const specifier = node.text.replace(/\.[cm]?[jt]s$/, '')
    return (
      specifier.endsWith('site-blocking/store') ||
      (file.startsWith(STORE_FOLDER) && specifier === './store')
    )
  })
}

/** A test may do what its subject may. */
function listed(list: readonly string[], file: string): boolean {
  return (
    list.includes(file) || (TEST_FILE.test(file) && list.includes(file.replace(TEST_SUFFIX, '')))
  )
}

function violations(file: string, source: string): string[] {
  if (!WORTH_PARSING.test(source)) return []
  const mayLoad = listed([...STORE_LOADERS, ...TABLE_READERS], file)
  return [
    ...(namesTable(file, source) && !listed(TABLE_READERS, file)
      ? [`${file} names the site rules table`]
      : []),
    ...(loadsStore(file, source) && !mayLoad ? [`${file} loads the site rules store`] : []),
  ]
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

describe('site blocking privacy', () => {
  it.each(MUST_BE_SCANNED_WHOLE)('reads every source file under %s', (directory) => {
    const files = sourcesUnder(path.join(ROOT, directory))
    expect(files.length).toBeGreaterThan(0)
    expect(scanned).toEqual(expect.arrayContaining(files))
  })

  it.each(TABLE_READERS)('%s names the table, so no entry allows more than is used', (file) => {
    expect(namesTable(file, read(file))).toBe(true)
  })

  it.each(STORE_LOADERS)('%s loads the store, so no entry allows more than is used', (file) => {
    expect(loadsStore(file, read(file))).toBe(true)
  })

  it(
    'no file under src names the table or loads its store beyond the allow-lists',
    () => {
      expect(scanned.flatMap((file) => violations(file, read(file)))).toEqual([])
    },
    WHOLE_TREE_SCAN_TIMEOUT_MS,
  )

  it.each([
    ['an import', CHAT_FIXTURE, "import { siteBlockRules } from '@/db/schema'"],
    ['the schema object', CHAT_FIXTURE, 'const table = schema.siteBlockRules'],
    ['raw SQL', 'src/server/mcp/fixture.ts', 'sql`select 1 from site_block_rules`'],
    ['an escaped name', CHAT_FIXTURE, "schema['\\u0073iteBlockRules']"],
    ['a relation key', 'src/server/queries/profile.ts', "db.query['siteBlockRules']"],
    ['a test of an unlisted file', 'src/lib/chat/fixture.test.ts', 'siteBlockRules'],
  ])('refuses %s', (_name, file, source) => {
    expect(violations(file, source)).toEqual([`${file} names the site rules table`])
  })

  it.each([
    ['an import', CHAT_FIXTURE, "import { listSiteRules } from '@/server/site-blocking/store'"],
    ['a dynamic import', CHAT_FIXTURE, "await import('../../server/site-blocking/store.js')"],
    ['a re-export', 'src/server/site-blocking/index.ts', "export * from './store'"],
  ])('refuses the store through %s', (_name, file, source) => {
    expect(violations(file, source)).toEqual([`${file} loads the site rules store`])
  })

  it.each([
    ['another store', CHAT_FIXTURE, "import { x } from '@/server/oauth/store'"],
    ['a comment', CHAT_FIXTURE, '// site_block_rules is owner-only'],
    ['a name that only starts the same', CHAT_FIXTURE, 'const siteBlockRulesCount = 0'],
    ['a test of a listed file', 'src/db/schema.test.ts', 'siteBlockRules'],
  ])('allows %s', (_name, file, source) => {
    expect(violations(file, source)).toEqual([])
  })
})
