import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ROOT, allFiles, descendants, parse, sourceFiles } from './support/source-scan'

// Every statement under src and scripts that inserts, updates or deletes `events`
// rows, by file, top-level function and operation, each with the rows it reaches
// (cybond-specs#46). The deletes of `event_series` and `users` are here too, since
// their foreign keys unlink or remove events, and so are the calls that hand an
// UPDATE to `withChoices` or `saveSessionsFor`. A new site, or one that is gone,
// fails here until the list says which rows it reaches. SQL migrations are not
// read. What each writer stores is held by session-sharing-writers.test.ts.
//
// Each insert of an event or a series, each update of a series and each delete
// also says what it does with the marks of an imported session (`ORIGIN`,
// cybond-specs#91): a new row says whether it is imported, and a delete whether
// the day stays empty at the next import.

/** The tables whose rows are events, or whose deletes reach events by a foreign key. */
const OPERATIONS: Readonly<Record<string, readonly string[]>> = {
  events: ['insert', 'update', 'delete'],
  eventSeries: ['insert', 'update', 'delete'],
  users: ['delete'],
}
const SQL_NAMES: Readonly<Record<string, string>> = {
  events: 'events',
  event_series: 'eventSeries',
  users: 'users',
}
/** The functions that run an UPDATE of `events` on the rows a caller names. */
const RUNNERS = ['withChoices', 'saveSessionsFor']
/** A table the scan cannot name: always a failure. */
const UNKNOWN = 'unknown'

const VERBS = String.raw`\b(insert\s+into|merge\s+into|update|delete\s+from|truncate(?:\s+table)?)\s+(?:only\s+)?`
const RAW_NAMED = new RegExp(`${VERBS}(?:"?public"?\\.)?"?(events|event_series|users)\\b`, 'gi')
const RAW_FILLED = new RegExp(`${VERBS}$`, 'i')

function topLevelName(node: ts.Node): string {
  let at = node
  while (!ts.isSourceFile(at.parent)) at = at.parent
  if ((ts.isFunctionDeclaration(at) || ts.isClassDeclaration(at)) && at.name) return at.name.text
  if (ts.isVariableStatement(at)) return at.declarationList.declarations[0]!.name.getText()
  return 'module'
}

/** What `expression` names in the schema, through imports, aliases and local constants. */
function tableOf(expression: ts.Expression, seen: readonly string[] = []): string {
  if (
    ts.isAsExpression(expression) ||
    ts.isParenthesizedExpression(expression) ||
    ts.isNonNullExpression(expression)
  ) {
    return tableOf(expression.expression, seen)
  }
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  if (ts.isElementAccessExpression(expression)) {
    const key = expression.argumentExpression
    return ts.isStringLiteralLike(key) ? key.text : UNKNOWN
  }
  if (ts.isCallExpression(expression)) {
    const called = expression.expression.getText()
    const [first] = expression.arguments
    if (first === undefined) return UNKNOWN
    if (called === 'alias') return tableOf(first, seen)
    const names = called === 'sql.identifier' || called === 'sql.raw'
    return names && ts.isStringLiteralLike(first) ? sqlTable(first.text) : UNKNOWN
  }
  if (!ts.isIdentifier(expression) || seen.includes(expression.text)) return UNKNOWN
  const { text } = expression
  for (const node of descendants(expression.getSourceFile())) {
    if (ts.isImportSpecifier(node) && node.name.text === text) {
      return (node.propertyName ?? node.name).text
    }
    if (ts.isVariableDeclaration(node) && node.name.getText() === text && node.initializer) {
      return tableOf(node.initializer, [...seen, text])
    }
  }
  return UNKNOWN
}

const sqlTable = (name: string): string => SQL_NAMES[name.toLowerCase()] ?? name

function operationOf(verb: string): string {
  const [first] = verb.toLowerCase().split(/\s/)
  return first === 'truncate' ? 'delete' : first === 'merge' ? 'update' : first!
}

/** Whether a call's receiver is the database: `db`, `tx`, or a chain that starts with one. */
function onDatabase(receiver: ts.Expression): boolean {
  if (ts.isCallExpression(receiver)) return onDatabase(receiver.expression)
  if (ts.isPropertyAccessExpression(receiver)) {
    return /^(?:db|tx)$/.test(receiver.name.text) || onDatabase(receiver.expression)
  }
  return ts.isIdentifier(receiver) && /^(?:db|tx)$/i.test(receiver.text)
}

/** The writes `node` itself makes, as `operation table`. */
function writesAt(node: ts.Node): string[] {
  if (ts.isStringLiteralLike(node)) return rawIn(node.text)
  if (ts.isTemplateExpression(node)) {
    const chunks = [node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)]
    const filled = node.templateSpans.flatMap(({ expression }, at) => {
      const verb = RAW_FILLED.exec(chunks[at]!)?.[1]
      return verb === undefined ? [] : [`${operationOf(verb)} ${tableOf(expression)}`]
    })
    return [...chunks.flatMap(rawIn), ...filled]
  }
  if (!ts.isCallExpression(node)) return []
  const callee = node.expression
  if (ts.isIdentifier(callee) && RUNNERS.includes(callee.text)) return [`${callee.text} events`]
  if (!ts.isPropertyAccessExpression(callee)) return []
  const operation = callee.name.text
  const [first] = node.arguments
  if (!/^(?:insert|update|delete)$/.test(operation) || first === undefined) return []
  const table = tableOf(first)
  // `delete` and `update` are also a Map's, a Set's and a hash's.
  if (table === UNKNOWN && !onDatabase(callee.expression)) return []
  return [`${operation} ${table}`]
}

function rawIn(text: string): string[] {
  return [...text.matchAll(RAW_NAMED)].map(
    ([, verb, table]) => `${operationOf(verb!)} ${sqlTable(table!)}`,
  )
}

/** How many sites of `source` write events, by `file function operation table`. */
function sitesIn(file: string, source: string): Record<string, number> {
  const sites: Record<string, number> = {}
  for (const node of descendants(parse(file, source))) {
    for (const write of writesAt(node)) {
      const [operation, table] = write.split(' ') as [string, string]
      const counts =
        table === UNKNOWN || RUNNERS.includes(operation) || OPERATIONS[table]?.includes(operation)
      if (!counts) continue
      const key = `${file} ${topLevelName(node)} ${write}`
      sites[key] = (sites[key] ?? 0) + 1
    }
  }
  return sites
}

/** Reaches a series' rows by the series, so it must spare the events a person added to it. */
const SPARES = 'series-wide: must spare added events'
/** Reaches a series' rows by the series, and may reach added events: it only makes them stricter. */
const STRICTER = 'series-wide: only makes sharing stricter'
const SINGLE = 'single-event'
const BY_IDS = 'by ids the caller names'
const NEW_ROWS = 'new rows'
const IMPORT = 'import only: linked series refused'
const MERGE = 'merge or its Undo: the rows its record names'
const STAMP = 'reminder stamp only'
const SERIES = 'the series row alone: no event'

/** One line for each site of a function's operation, in the order they stand. */
const SITES: Readonly<Record<string, readonly string[]>> = {
  // One event, or events by id.
  'src/server/core/events.ts createEventFor insert events': [NEW_ROWS],
  'src/server/core/events.ts updateEventFor saveSessionsFor events': [SINGLE],
  'src/server/core/events.ts deleteEventFor delete events': [SINGLE],
  'src/server/core/check-ins.ts updateStatus update events': [BY_IDS, SINGLE],
  'src/server/actions/check-ins.ts saveOnce update events': [SINGLE],
  'src/server/core/app-check-in.ts writeCheckIn update events': [SINGLE],
  'src/server/core/create-events.ts createEventsFor insert events': [NEW_ROWS],
  'src/server/actions/event-bulk.ts editEvents saveSessionsFor events': [BY_IDS],
  'src/server/delete-sessions.ts deleteSessions delete events': [BY_IDS],
  'src/server/event-moves.ts moveEventRows update events': [BY_IDS],
  'src/server/core/sharing-choices.ts withChoices update events': [
    "the caller's rows: each caller is listed",
  ],
  'src/server/core/sharing-choices.ts saveSessionsFor update events': [BY_IDS],
  'src/server/core/sharing-choices.ts saveSessionsFor withChoices events': [BY_IDS],

  // By age or by reminder, whatever the series.
  'src/server/actions/event-ttl.ts deleteExpiredEvents delete events': [
    'expiry: past, pending, untracked events, in a series or not',
  ],
  'src/server/cron/reminder-claims.ts claimDueReminders update events': [STAMP],
  'src/server/cron/reminder-claims.ts clearStamp update events': [STAMP],

  // Generation.
  'src/server/guarded-generation.ts insertedRows insert events': [NEW_ROWS],
  'src/server/core/series.ts createAndGenerate insert events': [NEW_ROWS],

  // A save of a series, a change of its days or times, and its delete.
  'src/server/core/series.ts trackedCarry update events': [SPARES],
  'src/server/core/series.ts openingCarry update events': [SPARES],
  'src/server/core/series.ts openingCarry withChoices events': [SPARES],
  // Its one statement runs three times in a save: the series' own sessions, those left on a
  // series merged into it, and the events added to either. The one save that reaches those.
  'src/server/core/series.ts sharingCarry update events': [STRICTER],
  'src/server/core/series.ts fillWrites update events': [SPARES, SPARES],
  'src/server/core/series.ts carryToOccurrences update events': [SPARES],
  'src/server/core/series.ts editRule delete events': [
    SPARES,
    'single-event: the edited row, moved past the end',
  ],
  'src/server/core/series.ts editRule update events': [
    `${SPARES} (rows past the end leave the series)`,
    `${SPARES} (rows written over in place, read by start)`,
    `${SPARES} (fixed)`,
    `${SPARES} (reminder)`,
    'single-event: the edited row takes its new time',
    'single-event: the edited row leaves the series past its end',
    `${SPARES} (rows numbered for another time)`,
  ],
  'src/server/core/series.ts editRule insert events': [NEW_ROWS],
  'src/server/core/series.ts deleteSeriesFor delete events': [SPARES],
  'src/server/core/series.ts deleteSeriesFor delete eventSeries': [
    'the series row: its events stay, unlinked by the foreign key',
  ],
  'src/server/core/series-edit.ts updateSeriesOccurrencesFor update events': [SPARES],
  'src/server/core/series-edit.ts updateSeriesOccurrencesFor withChoices events': [SPARES],
  'src/server/core/series-edit.ts updateSeriesDayFor update events': [SPARES],
  'src/server/core/title-sharing.ts titleSharing update events': [STRICTER],
  'src/server/session-progression.ts progressOnce update events': [SPARES],

  // A merge and its Undo.
  'src/server/core/series-merge.ts mergeSeriesFor insert events': [NEW_ROWS],
  'src/server/core/series-merge.ts undoSeriesMergeFor update events': [MERGE],
  'src/server/core/series-merge.ts undoSeriesMergeFor delete events': [SPARES],
  'src/server/core/series-merge.ts keptBack update events': [MERGE],
  'src/server/google-import/merge-links.ts takeOffImport update events': [MERGE],
  'src/server/google-import/merge-links.ts backOnImport update events': [MERGE],
  'src/server/core/series-merge.ts undoSeriesMergeFor insert events': [NEW_ROWS],
  'src/server/core/series-merge.ts undoSeriesMergeFor delete eventSeries': [
    'the merged series row: what is still on it stays, unlinked by the foreign key',
  ],
  'src/server/core/series-merge-sharing.ts moveWithSharing update events': [MERGE],
  'src/server/core/series-merge-sharing.ts eventSharingBack update events': [MERGE],
  'src/server/core/series-merge-sharing.ts sourceSharingKept update events': [STRICTER],
  'src/server/core/series-merge-sharing.ts madeEventsHeld update events': [MERGE],

  // Events added to a series (cybond-specs#46): they are on no series themselves.
  'src/server/core/series-added.ts addToSeriesFor update events': [BY_IDS],
  'src/server/core/series-merge-sharing.ts addedEventsHeld update events': [
    'the added events of a merged source: only makes sharing stricter',
  ],
  'src/server/core/series-added-delete.ts deleteWithAdded delete events': [
    SPARES,
    'the added events, only when the person says to delete them too',
  ],
  'src/server/core/series-added-delete.ts deleteWithAdded delete eventSeries': [
    'the series row: its events stay, unlinked by the foreign key',
  ],

  // The import: rows and series linked to a Google event, never the person's own.
  'src/server/google-import/sync.ts batchOf delete events': [IMPORT, IMPORT, IMPORT],
  'src/server/google-import/sync.ts batchOf update events': [
    IMPORT,
    IMPORT,
    IMPORT,
    IMPORT,
    IMPORT,
  ],
  'src/server/google-import/sync.ts batchOf insert events': [NEW_ROWS],
  'src/server/google-import/manage.ts deleteRemovableRows delete events': [IMPORT],
  'src/server/google-import/manage.ts detachCheckedIn update events': [IMPORT],

  'src/server/account-delete/rows.ts deleteAccountRows delete users': ['whole account'],

  // The series rows themselves.
  'src/server/delete-sessions.ts noting update eventSeries': [SERIES],
  'src/server/guarded-generation.ts insertStatement update eventSeries': [SERIES],
  'src/server/guarded-generation.ts markOnlyStatement update eventSeries': [SERIES],
  'src/server/session-progression.ts progressOnce update eventSeries': [SERIES],
  'src/server/core/series-edit.ts updateSeriesDayFor update eventSeries': [SERIES],
  'src/server/core/series-edit.ts updateSeriesOccurrencesFor update eventSeries': [SERIES],
  'src/server/core/series.ts editRule update eventSeries': [SERIES],
  'src/server/core/series.ts updateSeriesFor update eventSeries': [SERIES],
  'src/server/core/series.ts carryToOccurrences update eventSeries': [SERIES],
  'src/server/core/sharing-choices.ts choiceStatements update eventSeries': [SERIES],
  'src/server/core/sharing-choices.ts stampChosenSeries update eventSeries': [SERIES],
  'src/server/core/series-merge.ts mergeSeriesFor insert eventSeries': [SERIES],
  'src/server/core/series-merge.ts mergeSeriesFor update eventSeries': [SERIES],
  'src/server/core/series-merge.ts undoSeriesMergeFor update eventSeries': [SERIES],
  'src/server/core/series-merge-sharing.ts sourceSharingKept update eventSeries': [SERIES],
  'src/server/google-import/sync.ts batchOf insert eventSeries': [SERIES],
  'src/server/google-import/sync.ts batchOf update eventSeries': [SERIES],
  'src/server/google-import/manage.ts removeRows update eventSeries': [SERIES],
  'src/server/google-import/stop.ts markImported update eventSeries': [SERIES],
  'src/server/google-import/merge-links.ts ownDaysOnly update eventSeries': [SERIES],
  'src/server/core/series.ts createAndGenerate insert eventSeries': [SERIES],
}

const IMPORTED = 'marks: the import\u2019s own rows, always'
const PLANNED =
  'marks: `planFromRows` gives each row its series\u2019 (null when the person\u2019s own)'
const OWN = 'no mark: the person\u2019s own, a copy or a template too'
const KEPT = 'leaves the marks and the deleted days as they are'
const RECORDED = 'records the day: the person deletes the session itself'
const NOT_RECORDED = 'does not record the day: '
const REBUILT = `${NOT_RECORDED}a rebuild, which makes the session again`
const IMPORTS = `${NOT_RECORDED}the import\u2019s own delete, or Remove`
const SERIES_GONE = `${NOT_RECORDED}the series goes, and its list with it`

/** What each site does with the marks of an imported session, in the order they stand. */
const ORIGIN: Readonly<Record<string, readonly string[]>> = {
  // New rows.
  'src/server/core/events.ts createEventFor insert events': [OWN],
  'src/server/core/create-events.ts createEventsFor insert events': [OWN],
  'src/server/core/series.ts createAndGenerate insert events': [PLANNED],
  'src/server/core/series.ts createAndGenerate insert eventSeries': [OWN],
  'src/server/core/series.ts editRule insert events': [PLANNED],
  'src/server/guarded-generation.ts insertedRows insert events': [PLANNED],
  'src/server/core/series-merge.ts mergeSeriesFor insert events': [PLANNED],
  'src/server/core/series-merge.ts undoSeriesMergeFor insert events': [PLANNED],
  'src/server/core/series-merge.ts mergeSeriesFor insert eventSeries': [
    'marks: imported when one of its sources is, with no Google event of its own',
  ],
  'src/server/google-import/sync.ts batchOf insert events': [IMPORTED],
  'src/server/google-import/sync.ts batchOf insert eventSeries': [IMPORTED],
  // A session deleted by the person, and every other delete.
  'src/server/core/events.ts deleteEventFor delete events': [`${RECORDED}, right after`],
  'src/server/delete-sessions.ts deleteSessions delete events': [
    `${RECORDED}, in the same statement`,
  ],
  'src/server/actions/event-ttl.ts deleteExpiredEvents delete events': [
    `${NOT_RECORDED}past days, never made again`,
  ],
  'src/server/core/series.ts editRule delete events': [
    REBUILT,
    `${NOT_RECORDED}past the series\u2019 end`,
  ],
  'src/server/core/series.ts deleteSeriesFor delete events': [SERIES_GONE],
  'src/server/core/series.ts deleteSeriesFor delete eventSeries': [SERIES_GONE],
  'src/server/core/series-added-delete.ts deleteWithAdded delete events': [
    SERIES_GONE,
    `${NOT_RECORDED}the person\u2019s own events`,
  ],
  'src/server/core/series-added-delete.ts deleteWithAdded delete eventSeries': [SERIES_GONE],
  'src/server/core/series-merge.ts undoSeriesMergeFor delete events': [REBUILT],
  'src/server/core/series-merge.ts undoSeriesMergeFor delete eventSeries': [SERIES_GONE],
  'src/server/google-import/sync.ts batchOf delete events': [IMPORTS, IMPORTS, IMPORTS],
  'src/server/google-import/manage.ts deleteRemovableRows delete events': [IMPORTS],
  // Series rows.
  'src/server/delete-sessions.ts noting update eventSeries': ['adds the deleted days to the list'],
  'src/server/guarded-generation.ts insertStatement update eventSeries': [
    'leaves them, or for Restore empties the list as it makes the sessions',
  ],
  'src/server/google-import/sync.ts batchOf update eventSeries': [
    'leaves the mark; a new zone keeps only the deleted days it reads alike',
  ],
  'src/server/guarded-generation.ts markOnlyStatement update eventSeries': [KEPT],
  'src/server/session-progression.ts progressOnce update eventSeries': [KEPT],
  'src/server/core/series-edit.ts updateSeriesDayFor update eventSeries': [KEPT],
  'src/server/core/series-edit.ts updateSeriesOccurrencesFor update eventSeries': [KEPT],
  'src/server/core/series.ts editRule update eventSeries': [KEPT],
  'src/server/core/series.ts updateSeriesFor update eventSeries': [KEPT],
  'src/server/core/series.ts carryToOccurrences update eventSeries': [KEPT],
  'src/server/core/sharing-choices.ts choiceStatements update eventSeries': [KEPT],
  'src/server/core/sharing-choices.ts stampChosenSeries update eventSeries': [KEPT],
  'src/server/core/series-merge.ts mergeSeriesFor update eventSeries': [KEPT],
  'src/server/core/series-merge.ts undoSeriesMergeFor update eventSeries': [KEPT],
  'src/server/core/series-merge-sharing.ts sourceSharingKept update eventSeries': [KEPT],
  'src/server/google-import/manage.ts removeRows update eventSeries': [KEPT],
  'src/server/google-import/stop.ts markImported update eventSeries': [KEPT],
  'src/server/google-import/merge-links.ts ownDaysOnly update eventSeries': [
    'for Restore, leaves a merged series only the deleted days it ran on itself',
  ],
}

/** The sites that must say so. An update of `events` leaves the marks, held below. */
const answers = (site: string): boolean =>
  / (?:insert|delete) events$| (?:insert|update|delete) eventSeries$/.test(site)

/** The sites of `found` that do not say what they do with the marks, or not each of them. */
const unanswered = (found: Readonly<Record<string, number>>): string[] =>
  Object.keys(found).filter((site) => answers(site) && ORIGIN[site]?.length !== found[site])

const SCANNED = [...allFiles, ...sourceFiles(path.join(ROOT, 'scripts'))]

const FOUND: Record<string, number> = Object.assign(
  {},
  ...SCANNED.map((file) =>
    sitesIn(path.relative(ROOT, file).split(path.sep).join('/'), readFileSync(file, 'utf8')),
  ),
)

describe('every statement that writes events', () => {
  it('is listed, as many times as it stands in its function', () => {
    const listed = Object.entries(SITES).map(([site, rows]) => [site, rows.length])
    expect(FOUND).toEqual(Object.fromEntries(listed))
  })

  it('reads the scripts too, and names every table written', () => {
    expect(SCANNED.some((file) => file.startsWith(path.join(ROOT, 'scripts')))).toBe(true)
    expect(Object.keys(FOUND).filter((site) => site.endsWith(UNKNOWN))).toEqual([])
  })

  it('says what it does with the marks of an imported session', () => {
    expect(unanswered(FOUND)).toEqual([])
    expect(Object.keys(ORIGIN).filter((site) => FOUND[site] === undefined)).toEqual([])
  })

  it('refuses a new site, or one more in a listed function, that does not', () => {
    const planted = 'src/server/core/new.ts copy insert events'
    const listed = 'src/server/core/events.ts deleteEventFor delete events'
    expect(unanswered({ [planted]: 1, [listed]: 2 })).toEqual([planted, listed])
    expect(unanswered({ 'src/server/x.ts f delete eventSeries': 1 })).toHaveLength(1)
  })

  const fixture = (...lines: string[]): Record<string, number> =>
    sitesIn('fixture.ts', lines.join('\n'))

  it.each([
    ['a plain delete', 'function f() { return db.delete(events) }', 'delete events'],
    ['a transaction', 'function f() { return tx.update(events).set({}) }', 'update events'],
    ['after a WITH', 'function f() { return db.with(a).update(events) }', 'update events'],
    ['the schema namespace', 'function f() { return db.delete(schema.events) }', 'delete events'],
    ['a schema key', "function f() { return db.delete(schema['events']) }", 'delete events'],
    ['a cast', 'function f() { return db.insert(events as never) }', 'insert events'],
    ['raw text', "function f() { return db.execute('DELETE FROM events') }", 'delete events'],
    ['a quoted name', 'function f() { return q(`update "events" set a = 1`) }', 'update events'],
    ['the schema name', 'function f() { return q(`update public.events set a`) }', 'update events'],
    ['a filled name', 'function f() { return sql`delete from ${events} e` }', 'delete events'],
    [
      'a filled identifier',
      "function f() { return sql`update ${sql.identifier('events')} set a = 1` }",
      'update events',
    ],
    ['a merge', 'function f() { return sql`merge into events using x` }', 'update events'],
    ['a truncate', 'function f() { return sql`truncate table events` }', 'delete events'],
    ['a series delete', 'function f() { return db.delete(eventSeries) }', 'delete eventSeries'],
    ['a raw series delete', 'const f = sql`delete from event_series`', 'delete eventSeries'],
    ['a person delete', 'const f = () => db.delete(users)', 'delete users'],
    ['a runner', 'const f = () => saveSessionsFor(me, save, now)', 'saveSessionsFor events'],
    ['a table it is given', 'function f(table) { return db.delete(table) }', 'delete unknown'],
    ['a raw table it is given', 'const f = (t) => sql`update ${t} set a`', 'update unknown'],
  ])('finds %s', (_, source, write) => {
    const imports = "import { events, eventSeries, users } from '@/db/schema'"
    expect(fixture(imports, source)).toEqual({ [`fixture.ts f ${write}`]: 1 })
  })

  it('follows a renamed import, an alias and a constant to the table', () => {
    expect(
      fixture(
        "import { events as rows } from '@/db/schema'",
        "const other = alias(rows, 'other')",
        'const table = rows',
        'const one = () => db.delete(rows)',
        'const two = () => db.update(other)',
        'const three = () => db.insert(table)',
      ),
    ).toEqual({
      'fixture.ts one delete events': 1,
      'fixture.ts two update events': 1,
      'fixture.ts three insert events': 1,
    })
  })

  it('counts each site of one function, nested ones under its name', () => {
    expect(
      fixture(
        "import { events } from '@/db/schema'",
        'function save() { const gone = () => db.delete(events); return [gone(), db.delete(events)] }',
      ),
    ).toEqual({ 'fixture.ts save delete events': 2 })
  })

  it('leaves out other tables, reads, and the update and delete of other objects', () => {
    expect(
      fixture(
        "import { events, users, checkIns } from '@/db/schema'",
        'function f(seen, hash, key) {',
        '  seen.delete(key)',
        '  hash.update(key)',
        '  db.delete(checkIns)',
        '  db.update(users)',
        '  return db.select().from(events).for("update")',
        '}',
      ),
    ).toEqual({})
  })
})
