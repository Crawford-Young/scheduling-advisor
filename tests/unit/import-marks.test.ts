import { readFileSync } from 'node:fs'
import path from 'node:path'
import { getTableColumns } from 'drizzle-orm'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { events, eventSeries } from '@/db/schema'
import { EVENT_ROW_COLUMNS, SERIES_ROW_COLUMNS } from '@/server/row-columns'
import { ROOT, allFiles, descendants, parse, sourceFiles } from './support/source-scan'

// The marks of an imported session and series (cybond-specs#91) serve the import,
// the deletes and the filter of Cy's own lists. They leave the server nowhere: no
// page, action answer, API, MCP or Cy shape names them, and no input takes them.
// Three lists hold that: the files whose code may name a mark, the reads that may
// take a whole row of the bare table, and the shared columns every other read uses
// (src/server/row-columns.ts). The shapes built from a row are run in
// session-marks-privacy.test.ts.

const EVENT_MARKS = ['importKeys', 'importDay'] as const
const SERIES_MARKS = ['importFrom', 'importSkips'] as const
const MARK_NAMES =
  /\b(?:importKeys|importDay|importFrom|importSkips|import_keys|import_day|import_from|import_skips)\b/

/** The files whose code may name a mark: none of them answers anyone. */
const MARK_FILES = [
  'src/db/schema.ts',
  // What a mark is, and which days are left out.
  'src/lib/import-origin.ts',
  // Whether a merge has a series from Google run on: one yes or no.
  'src/lib/series-merge.ts',
  // Leaves them out of every row that may leave the server.
  'src/server/row-columns.ts',
  // Write them, or hand them on to the rows a rebuild or a merge makes.
  'src/server/delete-sessions.ts',
  'src/server/generation.ts',
  'src/server/guarded-generation.ts',
  'src/server/google-import/plan.ts',
  'src/server/google-import/sync.ts',
  'src/server/google-import/merge-links.ts',
  'src/server/core/series.ts',
  'src/server/core/series-edit.ts',
  'src/server/core/series-merge.ts',
  // Which rows Cy and a Retry leave out.
  'src/server/google-import/skip-slots.ts',
]

/** Each read of a whole row of the bare table, and where the row goes: nowhere outside. */
const WHOLE_ROWS: Readonly<Record<string, string>> = {
  'src/server/row-columns.ts <module> events': 'the shared columns themselves',
  'src/server/row-columns.ts <module> eventSeries': 'the shared columns themselves',
  'src/server/guarded-generation.ts insertedRows events': 'names the columns of an insert',
  'src/server/guarded-generation.ts seedValues events': 'names the columns of an insert',
  'src/server/generation.ts restoreDeletedDays eventSeries': 'planned from; answers nothing',
  'src/server/generation.ts generateEvents eventSeries': 'planned from; answers nothing',
  'src/server/google-import/sync.ts readState eventSeries': 'planned from',
  'src/server/google-import/sync.ts readDonors eventSeries': 'planned from',
  'src/server/core/series.ts mergedSources eventSeries': 'planned from',
  'src/server/core/series.ts updateSeriesFor eventSeries':
    'compared with the save; the answer is the shared columns',
  'src/server/core/series-edit.ts updateSeriesDayFor eventSeries':
    'compared with the save; answers a weekday',
  'src/server/core/series-merge.ts readSources eventSeries': 'merged; answers ids and counts',
  'src/server/core/series-merge.ts undoSeriesMergeFor eventSeries': 'planned from; answers ids',
  'src/server/core/series-merge.ts undoableMergesFor eventSeries': 'answers merge ids',
  'src/server/core/series-opened-count.ts countOpenedSessionsFor eventSeries': 'answers a count',
  'src/server/core/sharing-choices.ts recordableSeries eventSeries': 'choices are recorded from it',
}

const TABLES = ['events', 'eventSeries']
const JOINS = new Set(['from', 'innerJoin', 'leftJoin', 'rightJoin', 'fullJoin'])
const WRITES = new Set(['insert', 'update', 'delete'])

function codeText(node: ts.Node): string | null {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text
  if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) return node.text
  return null
}

const namesMark = (file: string, source: string): boolean =>
  descendants(parse(file, source)).some((node) => MARK_NAMES.test(codeText(node) ?? ''))

/** Each name a file knows one of the two tables by: its import, renamed too, or an `alias` of it. */
function tableNames(nodes: readonly ts.Node[]): ReadonlyMap<string, string> {
  const names = new Map(TABLES.map((table) => [table, table]))
  for (const node of nodes) {
    if (ts.isImportSpecifier(node)) {
      const table = names.get((node.propertyName ?? node.name).text)
      if (table !== undefined) names.set(node.name.text, table)
    }
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) continue
    const made = node.initializer
    if (made === undefined || !ts.isCallExpression(made)) continue
    if (made.expression.getText() !== 'alias') continue
    const table = names.get(made.arguments[0]!.getText())
    if (table !== undefined) names.set(node.name.text, table)
  }
  return names
}

/** The function a node stands in. */
function functionOf(node: ts.Node): string {
  for (let at = node.parent; at !== undefined; at = at.parent) {
    if (ts.isFunctionDeclaration(at)) return at.name!.text
    if (ts.isArrowFunction(at) && ts.isVariableDeclaration(at.parent))
      return at.parent.name.getText()
  }
  return '<module>'
}

/** Every call of the chain a call stands in, by its method: those before it and those after. */
function chainOf(call: ts.CallExpression): ts.CallExpression[] {
  let top = call
  while (ts.isPropertyAccessExpression(top.parent) && ts.isCallExpression(top.parent.parent)) {
    top = top.parent.parent
  }
  const calls: ts.CallExpression[] = []
  let at: ts.Expression = top
  while (ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression)) {
    calls.push(at)
    at = at.expression.expression
  }
  return calls
}

const methodOf = (call: ts.CallExpression): string | null =>
  ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : null

/** Each read of a whole row: `file function table`. */
function wholeRows(file: string, source: string): string[] {
  const nodes = descendants(parse(file, source))
  const names = tableNames(nodes)
  const tableOf = (node: ts.Node | undefined): string | undefined =>
    node && names.get(node.getText())
  const found = new Set<string>()
  const add = (node: ts.Node, table: string | undefined): void => {
    if (table !== undefined) found.add(`${file} ${functionOf(node)} ${table}`)
  }
  for (const node of nodes) {
    // `db.query.events.findFirst()`
    if (ts.isPropertyAccessExpression(node) && node.expression.getText().endsWith('.query')) {
      add(node, tableOf(node.name))
    }
    if (!ts.isCallExpression(node)) continue
    if (node.expression.getText() === 'getTableColumns') add(node, tableOf(node.arguments[0]))
    const method = methodOf(node)
    if (method === null || !/^(?:select|selectDistinct|selectDistinctOn|returning)$/.test(method)) {
      continue
    }
    const columns = node.arguments.at(-1)
    // Every column of every table it reads or writes.
    if (node.arguments.length === 0) {
      const of = method === 'returning' ? WRITES : JOINS
      for (const call of chainOf(node)) {
        if (of.has(methodOf(call)!)) add(node, tableOf(call.arguments[0]))
      }
    }
    // A whole table as one selected value.
    if (columns === undefined || !ts.isObjectLiteralExpression(columns)) continue
    for (const property of columns.properties) {
      if (ts.isPropertyAssignment(property)) add(node, tableOf(property.initializer))
      if (ts.isShorthandPropertyAssignment(property)) add(node, tableOf(property.name))
    }
  }
  return [...found]
}

const SCANNED = [...allFiles, ...sourceFiles(path.join(ROOT, 'scripts'))].map((file) => ({
  file: path.relative(ROOT, file),
  source: readFileSync(file, 'utf8'),
}))
/** The whole-tree scan parses every source file; a loaded CI runner needs more than the default 5 s. */
const WHOLE_TREE_SCAN_TIMEOUT_MS = 60_000

describe('which code names the marks of an imported session', () => {
  it(
    'only these files do, and each of them does',
    () => {
      const naming = SCANNED.filter(({ file, source }) => namesMark(file, source))
      expect(naming.map(({ file }) => file).sort()).toEqual([...MARK_FILES].sort())
    },
    WHOLE_TREE_SCAN_TIMEOUT_MS,
  )

  // So no input schema, client component, route or log line can take or show one.
  it('none of them is a page, a component, an action, an API, MCP or Cy file, or a schema of input', () => {
    const outside =
      /^src\/(?:app|components|hooks|lib\/(?:chat|schemas|api-v1|mcp)|server\/(?:actions|api-v1|mcp|queries))\//
    expect(MARK_FILES.filter((file) => outside.test(file))).toEqual([])
  })

  it.each([
    ['a column', 'const c = { a: events.importKeys }'],
    ['raw SQL', 'sql`select import_day from events`'],
    ['a string key', "row['importSkips']"],
    ['a field of an input', 'z.object({ importFrom: z.array(z.string()) })'],
  ])('sees %s', (_what, source) => {
    expect(namesMark('fixture.ts', source)).toBe(true)
  })

  it('leaves out a comment', () => {
    expect(namesMark('fixture.ts', '// importKeys stays here')).toBe(false)
  })
})

describe('which reads take a whole row of the bare table', () => {
  it(
    'only these do, and none of their rows leaves the server',
    () => {
      const found = SCANNED.flatMap(({ file, source }) => wholeRows(file, source))
      expect(found.sort()).toEqual(Object.keys(WHOLE_ROWS).sort())
    },
    WHOLE_TREE_SCAN_TIMEOUT_MS,
  )

  it.each([
    ['a bare select', 'db.select().from(events).where(x)', 'events'],
    ['a joined one', 'db.select().from(users).leftJoin(eventSeries, x)', 'eventSeries'],
    ['a distinct one', 'db.selectDistinct().from(events)', 'events'],
    ['a bare returning', 'db.update(eventSeries).set(a).returning()', 'eventSeries'],
    ['a table as a value', 'db.select({ row: events }).from(events)', 'events'],
    ['a table by its own name', 'db.select({ events }).from(events)', 'events'],
    ['its columns', 'db.select({ ...getTableColumns(events) }).from(events)', 'events'],
    ['a relational read', 'db.query.eventSeries.findFirst()', 'eventSeries'],
    ['an alias', "const e = alias(events, 'e'); db.select().from(e)", 'events'],
  ])('sees %s', (_what, statement, table) => {
    expect(wholeRows('fixture.ts', `function read() { ${statement} }`)).toEqual([
      `fixture.ts read ${table}`,
    ])
  })

  it('sees a renamed import, and one in an arrow function', () => {
    const source = `import { events as rows } from '@/db/schema'
      const read = () => db.select().from(rows)`
    expect(wholeRows('fixture.ts', source)).toEqual(['fixture.ts read events'])
  })

  it('leaves out named columns, the shared list and other tables', () => {
    const source = `function read() {
      db.select({ id: events.id }).from(events)
      db.select(EVENT_ROW_COLUMNS).from(events)
      db.delete(events).returning({ id: events.id })
      db.select().from(checkIns)
    }`
    expect(wholeRows('fixture.ts', source)).toEqual([])
  })
})

describe('the columns every other read uses', () => {
  it.each([
    ['an event', getTableColumns(events), EVENT_ROW_COLUMNS, EVENT_MARKS],
    ['a series', getTableColumns(eventSeries), SERIES_ROW_COLUMNS, SERIES_MARKS],
  ] as const)('are all of %s but the marks', (_row, all, shared, marks) => {
    const left = Object.keys(all).filter((key) => !(marks as readonly string[]).includes(key))
    expect(Object.keys(shared)).toEqual(left)
    expect(Object.keys(all)).toEqual(expect.arrayContaining([...marks]))
  })
})
