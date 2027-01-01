import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ROOT, allFiles, descendants, parse } from './support/source-scan'

// Every function under src that writes `events`, listed with the sharing parts and
// the start it writes, and whether it records the sharing a person chooses for one
// session (`session_sharing_choices`, cybond-specs#64) or why it records none.
// `...name` stands for values the function is given. A new writer, or one that
// starts to write another part, fails here until its entry says which it is.

/** What a write of `events` can change that a choice is about, and the mark of one made by hand. */
const PARTS = [
  ...['visibility', 'locationVisible', 'descriptionVisible', 'details', 'startAt'],
  'sharingByHand',
]

/** The top-level function or constant `node` stands in. */
function nameOf(node: ts.Node): string {
  const at = topLevel(node)
  if (ts.isFunctionDeclaration(at) && at.name !== undefined) return at.name.text
  if (ts.isVariableStatement(at)) return at.declarationList.declarations[0]!.name.getText()
  return 'module'
}

function topLevel(node: ts.Node): ts.Node {
  let at = node
  while (!ts.isSourceFile(at.parent)) at = at.parent
  return at
}

/** The parts `value` holds, and each value it takes them from that this file does not spell out. */
function partsIn(value: ts.Expression, seen = new Set<ts.Node>()): string[] {
  if (seen.has(value)) return []
  seen.add(value)
  const inner = (next: ts.Expression): string[] => partsIn(next, seen)
  if (ts.isObjectLiteralExpression(value)) {
    return value.properties.flatMap((property) => {
      if (ts.isSpreadAssignment(property)) return inner(property.expression)
      const name = property.name?.getText() ?? ''
      return PARTS.includes(name) ? [name] : []
    })
  }
  if (ts.isConditionalExpression(value))
    return [...inner(value.whenTrue), ...inner(value.whenFalse)]
  if (ts.isBinaryExpression(value)) return [...inner(value.left), ...inner(value.right)]
  if (
    ts.isParenthesizedExpression(value) ||
    ts.isAwaitExpression(value) ||
    ts.isAsExpression(value) ||
    ts.isSatisfiesExpression(value) ||
    ts.isNonNullExpression(value)
  ) {
    return inner(value.expression)
  }
  if (ts.isIdentifier(value)) return partsOfName(value, inner)
  if (ts.isCallExpression(value)) return partsOfCall(value, inner)
  if (ts.isPropertyAccessExpression(value)) return [`...${value.getText()}`]
  return []
}

function partsOfName(name: ts.Identifier, inner: (next: ts.Expression) => string[]): string[] {
  if (name.text === 'undefined') return []
  const scope = descendants(topLevel(name))
  const declared = scope
    .filter(ts.isVariableDeclaration)
    .filter((d) => d.name.getText() === name.text)
  if (declared.length === 0) return [`...${name.text}`]
  const assigned = scope.flatMap((node) =>
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isPropertyAccessExpression(node.left) &&
    node.left.expression.getText() === name.text &&
    PARTS.includes(node.left.name.text)
      ? [node.left.name.text]
      : [],
  )
  const replaced = scope.flatMap((node) =>
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    node.left.getText() === name.text
      ? inner(node.right)
      : [],
  )
  return [
    ...assigned,
    ...replaced,
    ...declared.flatMap((d) => (d.initializer ? inner(d.initializer) : [])),
  ]
}

function partsOfCall(call: ts.CallExpression, inner: (next: ts.Expression) => string[]): string[] {
  const callee = call.expression
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'map') {
    const [each] = call.arguments
    return each && ts.isArrowFunction(each) && !ts.isBlock(each.body)
      ? inner(each.body)
      : [`...${callee.expression.getText()}`]
  }
  if (/^sql/.test(callee.getText())) return []
  return [`...${callee.getText()}()`]
}

const isEvents = (node: ts.Node | undefined): boolean =>
  node !== undefined && /^(?:\w+\.)?events$/.test(node.getText())

const RAW = /\b(?:update|insert\s+into)\s+(?:only\s+)?$/i
const RAW_INLINE = /\b(?:update|insert\s+into)\s+(?:only\s+)?"?events\b/i

/** The values one write of `events` at `node` stores, or null for any other node. */
function written(node: ts.Node): readonly ts.Expression[] | 'raw' | null {
  if (ts.isTemplateExpression(node)) {
    const chunks = [node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)]
    const filled = node.templateSpans.some(
      ({ expression }, at) => isEvents(expression) && RAW.test(chunks[at]!),
    )
    return filled || chunks.some((chunk) => RAW_INLINE.test(chunk)) ? 'raw' : null
  }
  if (ts.isStringLiteralLike(node)) return RAW_INLINE.test(node.text) ? 'raw' : null
  if (!ts.isCallExpression(node)) return null
  const callee = node.expression
  // The two that run an UPDATE a caller gives them.
  if (callee.getText() === 'withChoices') return [node.arguments[0]!]
  if (callee.getText() === 'saveSessionsFor') {
    const save = node.arguments[1]!
    return ts.isObjectLiteralExpression(save)
      ? save.properties.flatMap((p) =>
          ts.isPropertyAssignment(p) && p.name.getText() === 'set' ? [p.initializer] : [],
        )
      : [save]
  }
  if (!ts.isPropertyAccessExpression(callee) || !/^(?:update|insert)$/.test(callee.name.text)) {
    return null
  }
  if (!isEvents(node.arguments[0])) return null
  const next = node.parent
  const call = next.parent
  const given =
    ts.isPropertyAccessExpression(next) &&
    /^(?:set|values)$/.test(next.name.text) &&
    ts.isCallExpression(call)
      ? call.arguments[0]
      : undefined
  return given === undefined ? 'raw' : [given]
}

/** Every function of `source` that writes `events`, with the parts each writes. */
function writersIn(file: string, source: string): Record<string, readonly string[]> {
  const writers: Record<string, readonly string[]> = {}
  for (const node of descendants(parse(file, source))) {
    const values = written(node)
    if (values === null) continue
    const key = `${file} ${nameOf(node)}`
    const parts = values === 'raw' ? ['raw'] : values.flatMap((value) => partsIn(value))
    writers[key] = [...new Set([...(writers[key] ?? []), ...parts])].sort()
  }
  return writers
}

interface Writer {
  readonly writes: readonly string[]
  readonly why: string
}

const RECORDS = 'records'
const ALL_PARTS = ['descriptionVisible', 'details', 'locationVisible', 'visibility']

const WRITERS: Readonly<Record<string, Writer>> = {
  'src/server/core/events.ts updateEventFor': {
    writes: [...ALL_PARTS, 'startAt'],
    why: RECORDS,
  },
  'src/server/actions/event-bulk.ts editEvents': { writes: ['...patch'], why: RECORDS },
  'src/server/core/series-edit.ts updateSeriesOccurrencesFor': {
    writes: [
      '...heldOnOtherFixed()',
      '...heldWhere()',
      '...importMark()',
      '...occurrenceFill()',
      'startAt',
    ],
    why: `${RECORDS}: loosens only, as the series row carries a stricter level`,
  },
  'src/server/core/series.ts openingCarry': {
    writes: ALL_PARTS,
    why: `${RECORDS}: loosens only`,
  },
  'src/server/core/sharing-choices.ts withChoices': {
    writes: ['...set'],
    why: `${RECORDS}: the statement the paths above give their UPDATE to`,
  },
  'src/server/core/sharing-choices.ts saveSessionsFor': {
    writes: ['...markedByHand()', '...save.set'],
    why: `${RECORDS}: the save the two single-session paths run, which marks them set by hand`,
  },
  'src/server/event-moves.ts moveEventRows': {
    writes: ['startAt'],
    why: 'no sharing: a new start alone, and it keeps where the session began',
  },
  'src/server/guarded-generation.ts insertedRows': {
    writes: ['raw'],
    why: 'new rows made from the series',
  },
  'src/server/session-progression.ts progressOnce': {
    writes: ['details'],
    why: 'no sharing: the numbers of a plan, each block kept as shared as it was',
  },
  'src/server/core/create-events.ts createEventsFor': {
    writes: ['...sharing', 'details', 'startAt'],
    why: 'new events of no series',
  },
  'src/server/actions/check-ins.ts saveOnce': { writes: [], why: 'no sharing: a status' },
  'src/server/core/app-check-in.ts writeCheckIn': { writes: [], why: 'no sharing: a status' },
  'src/server/core/check-ins.ts updateStatus': { writes: [], why: 'no sharing: a status' },
  'src/server/core/events.ts createEventFor': {
    writes: ['...data.id', ...ALL_PARTS, 'startAt'],
    why: 'a new event of no series',
  },
  'src/server/core/series-edit.ts updateSeriesDayFor': {
    writes: ['...importMark()'],
    why: 'no sharing: "Every weekday" sends none',
  },
  'src/server/google-import/merge-links.ts takeOffImport': {
    writes: [],
    why: 'no sharing: where a moved session began',
  },
  'src/server/google-import/merge-links.ts backOnImport': {
    writes: [],
    why: 'no sharing: where a moved session began',
  },
  'src/server/core/series-merge.ts keptBack': {
    writes: [],
    why: 'no sharing: which series a session belongs to',
  },
  'src/server/core/series-merge-sharing.ts moveWithSharing': {
    writes: ['...heldTo()', '...target', 'sharingByHand'],
    why: 'a merge, which takes the series off the import, only makes stricter',
  },
  'src/server/core/series-merge-sharing.ts eventSharingBack': {
    writes: ['descriptionVisible', 'locationVisible', 'visibility'],
    why: 'the Undo of a merge: it only gives back or makes stricter',
  },
  'src/server/core/series-merge-sharing.ts sourceSharingKept': {
    writes: ['...heldTo()'],
    why: 'the Undo of a merge: it only gives back or makes stricter',
  },
  'src/server/core/series-merge-sharing.ts madeEventsHeld': {
    writes: ['...heldTo()'],
    why: 'the Undo of a merge: it only gives back or makes stricter',
  },
  'src/server/core/series-merge-sharing.ts addedEventsHeld': {
    writes: ['...heldTo()'],
    why: 'only makes stricter: events of no series, added to one a merge takes',
  },
  'src/server/core/series-added.ts addToSeriesFor': {
    writes: ['...heldTo()'],
    why: 'only makes stricter: events of no series, none linked to Google',
  },
  'src/server/core/series-merge.ts mergeSeriesFor': {
    writes: ['...caughtUp.rows'],
    why: 'new rows of a merge, never looser than what was chosen for the session',
  },
  'src/server/core/series-merge.ts undoSeriesMergeFor': {
    writes: ['...late.rows', '...ownSlotOf()'],
    why: 'the Undo of a merge: it only gives back or makes stricter',
  },
  'src/server/core/series.ts trackedCarry': { writes: [], why: 'no sharing: tracked alone' },
  'src/server/core/series.ts sharingCarry': {
    writes: ALL_PARTS,
    why: 'only makes stricter, with the series row, which carries it on',
  },
  'src/server/core/series.ts fillWrites': {
    writes: ['...fill'],
    why: 'no sharing: a title and a description',
  },
  'src/server/core/series.ts createAndGenerate': {
    writes: ['...plan.rows', '...stampBegun()'],
    why: 'the rows of a new series; one already begun is stored as reminded',
  },
  'src/server/core/series.ts editRule': {
    writes: ['...day?.fill', '...rewrittenRow()', '...run', 'startAt'],
    why: 'rows rebuilt from the rule; what it shares more goes through openingCarry',
  },
  'src/server/core/series.ts carryToOccurrences': {
    writes: ['...carriedOccurrenceValues()'],
    why: 'no sharing: fixed and the reminder; what it shares more goes through openingCarry',
  },
  'src/server/core/title-sharing.ts titleSharing': {
    writes: ALL_PARTS,
    why: 'only makes stricter, by the title and not by a choice for one session',
  },
  'src/server/cron/reminder-claims.ts claimDueReminders': {
    writes: [],
    why: 'no sharing: the reminder stamp',
  },
  'src/server/cron/reminder-claims.ts clearStamp': {
    writes: [],
    why: 'no sharing: the reminder stamp',
  },
  'src/server/google-import/manage.ts detachCheckedIn': {
    writes: [],
    why: 'the importer: a checked-in row leaves its series',
  },
  'src/server/google-import/sync.ts batchOf': {
    writes: ['...fields', '...rewrittenRow()'],
    why: 'the importer, its detach included: it follows Google, and no person chose',
  },
}

const WRITTEN = Object.assign(
  {},
  ...allFiles.map((file) =>
    writersIn(path.relative(ROOT, file).split(path.sep).join('/'), readFileSync(file, 'utf8')),
  ),
) as Record<string, readonly string[]>

describe('every write of events and the sharing chosen for a session', () => {
  it('each writer is listed, with the parts it writes', () => {
    const listed = Object.entries(WRITERS).map(([name, { writes }]) => [name, [...writes].sort()])
    expect(WRITTEN).toEqual(Object.fromEntries(listed))
  })

  it('those that record are the saves a person makes of a session or its series', () => {
    const recording = Object.keys(WRITERS).filter((name) => WRITERS[name]!.why.startsWith(RECORDS))
    expect(recording.map((name) => name.split(' ')[1])).toEqual([
      'updateEventFor',
      'editEvents',
      'updateSeriesOccurrencesFor',
      'openingCarry',
      'withChoices',
      'saveSessionsFor',
    ])
  })

  const fixture = (source: string): Record<string, readonly string[]> =>
    writersIn('fixture.ts', source)

  it('finds a writer that is not listed, however it writes', () => {
    expect(
      fixture(
        [
          "const one = () => db.update(events).set({ visibility: 'public' })",
          'function two() { const set = { a: 1 }; set.details = []; return tx.insert(schema.events).values(set) }',
          'function three() { return db.execute(sql`update ${events} set visibility = 1`) }',
          "const four = 'insert into events (id) values (1)'",
          'function five(ids) { return saveSessionsFor(me, { ids, set: { startAt: at } }, now) }',
          'function six() { let set = {}; if (a) set = { locationVisible: true }; return db.update(events).set(set) }',
          'function seven() { return db.update(events).set({ ...given(), title }) }',
          'function other() { return db.update(eventSeries).set({ visibility }) }',
        ].join('\n'),
      ),
    ).toEqual({
      'fixture.ts one': ['visibility'],
      'fixture.ts two': ['details'],
      'fixture.ts three': ['raw'],
      'fixture.ts four': ['raw'],
      'fixture.ts five': ['startAt'],
      'fixture.ts six': ['locationVisible'],
      'fixture.ts seven': ['...given()'],
    })
  })

  it('sees a listed writer start to write another part', () => {
    const source = readFileSync(path.join(ROOT, 'src/server/core/check-ins.ts'), 'utf8')
    const changed = source.replace(/\.update\(events\)\s*\.set\(\{/, "$&visibility: 'public',")
    expect(changed).not.toBe(source)
    const name = 'src/server/core/check-ins.ts updateStatus'
    expect(writersIn('src/server/core/check-ins.ts', changed)[name]).toEqual(['visibility'])
  })
})
