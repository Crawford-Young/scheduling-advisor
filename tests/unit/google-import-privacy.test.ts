import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import {
  ROOT,
  SOURCE_FILE,
  SRC,
  TEST_FILE,
  allFiles,
  descendants,
  dynamicSpecifier,
  parse,
  resolveSpecifier,
  staticSpecifier,
} from './support/source-scan'

// The Google import tables are OWNER-ONLY (docs/agents/google-import.md): no
// friend, profile, search, Cy or MCP shape reads `google_event_links` or
// `google_import_calendars`. Cy's context block asks `links.ts` for the
// person's own row ids, only to leave those rows out (#429). This file holds
// that with an ALLOW-LIST OF READERS over every source file under src, on the
// model of gear-privacy.test.ts: only the files in TABLE_READERS may name
// either table in code (a drizzle identifier, a schema property, or raw SQL in a string).
// A comment is not a read. A later slice that gives the tables another reader
// edits the list on purpose, in the change that adds it. It also holds that
// src/server/google-import stays plain server-only: no 'use server' directive,
// and no 'use client' module reaching it through value imports (#401).

/** The files whose code may name either import table. */
const TABLE_READERS = [
  // Defines both tables.
  'src/db/schema.ts',
  // The schema's own shape test (its subject is schema.ts, not a sibling file).
  'src/db/schema-google-import.test.ts',
  // Whether a series is linked, and the original start of its sessions, for
  // the sharing its owner chooses for one.
  'src/server/core/sharing-choices.ts',
  // The original start of a series' sessions, for a run that applies those choices.
  'src/server/sharing-choice-rows.ts',
  // The sync engine: the slots generation skips, and the run. Its plan (plan.ts)
  // is pure and names neither table.
  'src/server/google-import/released-starts.ts',
  'src/server/google-import/skip-slots.ts',
  'src/server/google-import/sync.ts',
  // The picker (refresh, select, list), disconnect (keep or remove) and Restore,
  // owner-scoped by their userId argument.
  'src/server/google-import/manage.ts',
  // Takes a series a merge takes in off the import, and puts it back on Undo
  // (cybond-specs#90): owner-scoped by its userId argument, ids only.
  'src/server/google-import/merge-links.ts',
  // Links the sessions a deleted merged series listed to their days, so Restore
  // makes no second copy: one write, owner-scoped by its userId argument.
  'src/server/google-import/listed-days.ts',
  // The statements that stop an import and keep its rows: writes only, each
  // owner-scoped by its userId argument. The picker and `connections` run them.
  'src/server/google-import/stop.ts',
  // The rounds: one person's "Sync now" and the on-demand sync's staleness read,
  // both owner-scoped by their userId argument. No cross-person read remains.
  'src/server/google-import/runs.ts',
  // Which of the person's own rows the import still writes (#444): ids only,
  // owner-scoped by its userId argument, for the edit dialog's overwrite note.
  // Also their calendar colours (#674), and every linked row id, for the rows
  // Cy's context block leaves out (#429), and the linked series a merge refuses.
  'src/server/google-import/links.ts',
  // The collapse of stored duplicates (#377): one person's links that share a
  // uid key across calendars, owner-scoped by its userId argument; it logs ids
  // and counts only. Its planner (collapse-plan.ts) is pure and names neither table.
  'src/server/google-import/collapse.ts',
]

/** The readers the scan must find reading, so it cannot quietly go empty. */
const KNOWN_READERS = [
  'src/db/schema.ts',
  'src/server/core/sharing-choices.ts',
  'src/server/google-import/released-starts.ts',
  'src/server/google-import/skip-slots.ts',
  'src/server/google-import/sync.ts',
  'src/server/google-import/manage.ts',
  'src/server/google-import/stop.ts',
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

// #401: the engine takes the caller's userId and holds the import's writes, so
// no client bundle may carry it. The walk follows value imports (type-only
// imports are erased) from every 'use client' module, and stops at a
// 'use server' module, which Next replaces with server references in a client
// bundle: that is how the Settings section calls the import's actions.

const IMPORT_ROOT = path.join(ROOT, IMPORT_DIRECTORY)
const USE_CLIENT = 'use client'

const isImportModule = (file: string): boolean => file.startsWith(IMPORT_ROOT + path.sep)

/** The string directives that open a source (its prologue). */
function prologue(source: string): string[] {
  const directives: string[] = []
  for (const statement of parse('module.ts', source).statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break
    directives.push(statement.expression.text)
  }
  return directives
}

/** Each file is read and parsed once, however many client modules reach it. */
const scanCache = new Map<string, { readonly directives: string[]; readonly imports: string[] }>()
function scanOf(file: string): { readonly directives: string[]; readonly imports: string[] } {
  const cached = scanCache.get(file)
  if (cached !== undefined) return cached
  const source = readFileSync(file, 'utf8')
  const imports = descendants(parse(file, source)).flatMap((node) => {
    const specifier = staticSpecifier(node) ?? dynamicSpecifier(node)
    return specifier === null ? [] : [specifier]
  })
  const scan = { directives: prologue(source), imports }
  scanCache.set(file, scan)
  return scan
}

interface ClientWalk {
  /** Every module the client bundle pulls in, by value import, from the start file. */
  readonly bundled: ReadonlySet<string>
  /** The 'use server' modules where the walk stopped. */
  readonly serverReferences: ReadonlySet<string>
}

function clientWalk(start: string): ClientWalk {
  const bundled = new Set<string>()
  const serverReferences = new Set<string>()
  const queue = [start]
  while (queue.length > 0) {
    const file = queue.pop() as string
    if (bundled.has(file) || serverReferences.has(file)) continue
    const { directives, imports } = scanOf(file)
    if (file !== start && directives.includes(USE_SERVER)) {
      serverReferences.add(file)
      continue
    }
    bundled.add(file)
    for (const specifier of imports) queue.push(...resolveSpecifier(file, specifier))
  }
  return { bundled, serverReferences }
}

/** `client -> engine file` for each import module a client file's bundle reaches. */
function clientReach(file: string): string[] {
  const name = (reached: string): string => path.relative(ROOT, reached)
  return [...clientWalk(file).bundled]
    .filter(isImportModule)
    .map((reached) => `${name(file)} -> ${name(reached)}`)
}

const clientFiles = allFiles.filter((file) => scanOf(file).directives.includes(USE_CLIENT))

describe('Google import privacy: no client bundle reaches the engine', () => {
  it('the walk has client modules to start from, and crosses to the import actions', () => {
    expect(clientFiles.map((file) => path.relative(ROOT, file))).toContain(
      'src/app/(app)/settings/google-import-section.tsx',
    )
    const stops = new Set(clientFiles.flatMap((file) => [...clientWalk(file).serverReferences]))
    expect([...stops].map((file) => path.relative(ROOT, file))).toContain(
      'src/server/actions/google-import.ts',
    )
  })

  it(
    'no use client module value-imports src/server/google-import, however far down',
    () => {
      expect(clientFiles.flatMap(clientReach)).toEqual([])
    },
    WHOLE_TREE_SCAN_TIMEOUT_MS,
  )

  /** Writes the fixture files to a fresh directory and returns the reach from `client.tsx`. */
  function reachFrom(files: Readonly<Record<string, string>>): string[] {
    const dir = mkdtempSync(path.join(tmpdir(), 'import-client-scan-'))
    try {
      for (const [name, source] of Object.entries(files)) {
        writeFileSync(path.join(dir, name), source)
      }
      const arrow = ' -> '
      return clientReach(path.join(dir, 'client.tsx')).map((line) =>
        line.slice(line.indexOf(arrow) + arrow.length),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const ENGINE = "from '@/server/google-import/plan'"

  it.each([
    ['a direct value import', { 'client.tsx': `'use client'\nimport { planSync } ${ENGINE}` }],
    [
      'a value import two files down',
      {
        'client.tsx': `'use client'\nimport { helper } from './helper'`,
        'helper.ts': `export { planSync } ${ENGINE}`,
      },
    ],
    [
      'a dynamic import',
      { 'client.tsx': `'use client'\nconst load = () => import('@/server/google-import/plan')` },
    ],
  ])('finds %s', (_name, files) => {
    expect(reachFrom(files)).toContain(`${IMPORT_DIRECTORY}/plan.ts`)
  })

  it.each([
    ['a type-only import', { 'client.tsx': `'use client'\nimport type { SyncPlan } ${ENGINE}` }],
    [
      'an import through a server action',
      {
        'client.tsx': `'use client'\nimport { act } from './action'`,
        'action.ts': `'use server'\nimport { planSync } ${ENGINE}\nexport async function act() {}`,
      },
    ],
    ['a comment', { 'client.tsx': `'use client'\n// import { planSync } ${ENGINE}` }],
  ])('does not count %s', (_name, files) => {
    expect(reachFrom(files)).toEqual([])
  })
})
