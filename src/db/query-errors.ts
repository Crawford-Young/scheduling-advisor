// A failed statement never carries its bound values. drizzle wraps a driver
// error in DrizzleQueryError, whose message is "Failed query: <sql>\nparams:
// <every bound value>" and which keeps them in `params`; the driver error
// below it (NeonDbError) echoes a bad value in its message and the whole row
// in `detail`. Printed whole (an unhandled rejection, Next's error output, a
// console call), that puts a day note, chat text or a token outside the
// logger's allowlist (src/lib/log-error.ts). So every query path of the Neon
// HTTP driver (each prepared query's execute / all / values, batch, query,
// queryObjects) rethrows a DatabaseQueryError instead: still a
// DrizzleQueryError, so every reader of `cause.code` keeps working, its
// message the SQL text alone, no `params`, and as its cause a
// DatabaseDriverError holding the driver's name, SQLSTATE, schema identifiers
// and stack frames, and its message with every bound value and every quoted
// part the SQL text does not itself hold withheld.

import { DrizzleQueryError } from 'drizzle-orm/errors'
import { NeonHttpPreparedQuery, NeonHttpSession } from 'drizzle-orm/neon-http'
import { isError } from '@/lib/log-error'

/** What stands in for a withheld value, or for a driver message withheld whole. */
export const WITHHELD = '[withheld]'

/** A bound value shorter than this is not searched for: it would garble the words around it. */
const MIN_ECHO_LENGTH = 3

/** Driver fields naming a part of the schema, never a value; a message may quote them. */
const IDENTIFIER_FIELDS = ['constraint', 'table', 'column', 'schema', 'dataType'] as const

/** Every driver field kept: the SQLSTATE, the severity word and the identifiers. */
const DRIVER_FIELDS = ['code', 'severity', ...IDENTIFIER_FIELDS] as const
type DriverField = (typeof DRIVER_FIELDS)[number]

/** A double-quoted part of a driver message, the way Postgres quotes a value or a name. */
const QUOTED = /"([^"]*)"/g

/** A line of a stack naming where a call was; it holds no value. */
const FRAME = /^ {4}at \S/

/** Where a stack's first line ends its error's name. */
const NAME_END = /[\s:]|$/

/** [start, end) of a part of a message. */
type Span = readonly [start: number, end: number]

interface Statement {
  readonly sql: string
  readonly params: readonly unknown[]
}

/** Stands in for a batch whose statements could not be built: nothing of it is known. */
const UNBUILT: Statement = { sql: WITHHELD, params: [] }

/** The driver's account of a failed statement, with nothing of its bound values. */
export class DatabaseDriverError extends Error {
  declare readonly code?: string
  declare readonly constraint?: string
  declare readonly table?: string
  declare readonly column?: string
  declare readonly schema?: string
  declare readonly dataType?: string
  declare readonly severity?: string

  /** `frames`: the stack lines of the error it stands for, below its own header. */
  constructor(
    name: string,
    message: string,
    fields: Partial<Record<DriverField, string>>,
    frames: readonly string[] = [],
  ) {
    super(message)
    this.name = name
    Object.assign(this, fields)
    if (frames.length > 0) this.stack = [`${name}: ${message}`, ...frames].join('\n')
    else Error.captureStackTrace(this, DatabaseDriverError)
  }
}

/** A failed statement: its SQL text, and the driver's account of it as `cause`. */
export class DatabaseQueryError extends DrizzleQueryError {
  /** Never set: the bound values are not kept. */
  declare readonly params: never

  constructor(query: string, cause: DatabaseDriverError) {
    super(query, [], cause)
    Reflect.deleteProperty(this, 'params')
    this.message = `Failed query: ${query}`
    Error.captureStackTrace(this, DatabaseQueryError)
  }
}

/**
 * Each text or number bound, as Postgres would print it (an array's elements
 * one by one), longest first so no shorter value splits a longer one's echo.
 * Anything else (a null, a boolean) is no one's data; what Postgres made of a
 * value it reworded is caught by its quotes.
 */
function echoesOf(params: readonly unknown[]): string[] {
  return params
    .flat(Infinity)
    .flatMap((value) =>
      typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint'
        ? [String(value)]
        : [],
    )
    .filter((echo) => echo.length >= MIN_ECHO_LENGTH)
    .sort((a, b) => b.length - a.length)
}

/** Stands in for a kept name while the rest is cleaned; Postgres text holds no NUL. */
function mark(index: number): string {
  return `\u0000${index}\u0000`
}

/** Whether a quoted part is the SQL text's own (as `'x'` or `"x"`) or one of the driver's names. */
function isKnown(quoted: string, sql: string, names: ReadonlySet<string>): boolean {
  const inner = quoted.slice(1, -1)
  return names.has(inner) || sql.includes(`'${inner}'`) || sql.includes(quoted)
}

/** Every span of `message` echoing a bound value, joined where they touch or overlap. */
function echoSpans(message: string, params: readonly unknown[]): Span[] {
  const found = echoesOf(params).flatMap((echo) => {
    const spans: Span[] = []
    for (let at = message.indexOf(echo); at >= 0; at = message.indexOf(echo, at + 1)) {
      spans.push([at, at + echo.length])
    }
    return spans
  })
  const joined: [number, number][] = []
  for (const [start, end] of found.sort((a, b) => a[0] - b[0])) {
    const last = joined.at(-1)
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else joined.push([start, end])
  }
  return joined
}

/**
 * `message` with every echo of a bound value withheld, except one lying wholly
 * inside a quoted part the SQL text or the driver's names already hold (a
 * title "goal" inside the marker "goal_not_editable"): printing that part
 * shows nothing the SQL text does not. An echo reaching past such a part's
 * quotes is withheld, the part with it.
 */
function withoutEchoes(message: string, statement: Statement, names: ReadonlySet<string>): string {
  const known = [...message.matchAll(QUOTED)]
    .filter(({ 0: quoted }) => isKnown(quoted, statement.sql, names))
    .map(({ index, 0: quoted }): Span => [index, index + quoted.length])
  const withheld = echoSpans(message, statement.params).filter(
    ([start, end]) => !known.some(([open, close]) => open < start && end < close),
  )
  return withheld.reduceRight(
    (text, [start, end]) => `${text.slice(0, start)}${WITHHELD}${text.slice(end)}`,
    message,
  )
}

/**
 * A driver message with every bound value withheld (but for an echo inside a
 * quoted part the SQL text holds), then, with the driver's own identifiers
 * (the column, the constraint) set aside whole, every quoted part the SQL text
 * does not hold as a literal or a name (so a value Postgres reworded, cut or
 * cast); one whose quotes do not pair up is withheld whole.
 */
function cleanMessage(
  message: string,
  statement: Statement,
  identifiers: ReadonlySet<string>,
): string {
  const unbound = withoutEchoes(message, statement, identifiers)
  const kept = [...identifiers].map((name) => `"${name}"`)
  const marked = kept.reduce((text, name, index) => text.replaceAll(name, mark(index)), unbound)
  if ((marked.match(/"/g) ?? []).length % 2 !== 0) return WITHHELD
  const cleaned = marked.replace(QUOTED, (quoted, inner: string) =>
    statement.sql.includes(`'${inner}'`) || statement.sql.includes(quoted)
      ? quoted
      : `"${WITHHELD}"`,
  )
  return kept.reduce((text, name, index) => text.replaceAll(mark(index), name), cleaned)
}

function driverFields(error: Error): Partial<Record<DriverField, string>> {
  const fields = error as unknown as Partial<Record<string, unknown>>
  return Object.fromEntries(
    DRIVER_FIELDS.flatMap((field) => {
      const value = fields[field]
      return typeof value === 'string' ? [[field, value]] : []
    }),
  )
}

/**
 * The frames of `error`'s stack below its header, `<name>: <message>` (with
 * no message, `<name>` alone or with its colon); none when its stack does not
 * begin with that header (its message changed after the stack was read),
 * since what follows could then be any part of a message.
 */
function framesOf(error: Error): string[] {
  const stack = String(error.stack)
  const name = stack.slice(0, stack.search(NAME_END))
  const headers = error.message === '' ? [`${name}: `, name] : [`${name}: ${error.message}`]
  const header = headers.find((line) => stack.startsWith(`${line}\n`))
  if (header === undefined) return []
  return stack
    .slice(header.length + 1)
    .split('\n')
    .filter((line) => FRAME.test(line))
}

/**
 * Any failure of a statement as a DatabaseQueryError, whatever shape it came
 * in; one already redacted (a guarded method calling another) as it is.
 */
function redacted(error: unknown, statement: Statement): DatabaseQueryError {
  if (error instanceof DatabaseQueryError) return error
  const wrapped = error instanceof DrizzleQueryError
  const sent = wrapped ? { sql: error.query, params: error.params } : statement
  const driver: unknown = wrapped ? error.cause : error
  const source = isError(driver) ? driver : new Error(String(driver))
  const fields = driverFields(source)
  const identifiers = new Set(IDENTIFIER_FIELDS.flatMap((field) => fields[field] ?? []))
  const message = sent === UNBUILT ? WITHHELD : cleanMessage(source.message, sent, identifiers)
  const driverError = new DatabaseDriverError(source.name, message, fields, framesOf(source))
  return new DatabaseQueryError(sent.sql, driverError)
}

type Method<S, A extends unknown[]> = (this: S, ...args: A) => Promise<unknown>

/** `run`, rethrowing its failure redacted; the statement is built only when it fails. */
function guarded<S, A extends unknown[]>(
  run: Method<S, A>,
  statementOf: (self: S, args: A) => Statement,
): Method<S, A> {
  return async function (this: S, ...args: A): Promise<unknown> {
    try {
      return await run.apply(this, args)
    } catch (error) {
      throw redacted(error, statementOf(this, args))
    }
  }
}

interface PreparedQuery {
  getQuery(): Statement
  execute: Method<PreparedQuery, unknown[]>
  all: Method<PreparedQuery, unknown[]>
  values: Method<PreparedQuery, unknown[]>
}

interface BatchQuery {
  _prepare(): { getQuery(): Statement }
}

type RawArgs = [sql: string, params: readonly unknown[]]

interface Session {
  batch: Method<Session, [queries: readonly BatchQuery[]]>
  query: Method<Session, RawArgs>
  queryObjects: Method<Session, RawArgs>
}

const PREPARED_METHODS = ['execute', 'all', 'values'] as const

const SESSION_METHODS = ['batch', 'query', 'queryObjects'] as const

/** Set on the session prototype once its methods are replaced, across module copies. */
const INSTALLED = Symbol.for('cybond.redactQueryErrors')

/**
 * A batch's statements as one: every SQL text in order, every bound value.
 * Built again only once the batch failed; when building is what failed, so
 * nothing of its statements or values is known, UNBUILT.
 */
function batchStatement(queries: readonly BatchQuery[]): Statement {
  let built: Statement[]
  try {
    built = queries.map((query) => query._prepare().getQuery())
  } catch {
    return UNBUILT
  }
  return {
    sql: built.map((query) => query.sql).join(';\n'),
    params: built.flatMap((query) => query.params),
  }
}

function rawStatement(_: Session, [sql, params]: RawArgs): Statement {
  return { sql, params }
}

/**
 * Makes every query path of the Neon HTTP driver rethrow a DatabaseQueryError:
 * each prepared query's execute / all / values and the session's batch, query
 * and queryObjects, replaced on drizzle's prototypes, so a db needs no handle
 * on drizzle's internals (`db._`, which reaches the whole schema; see
 * tests/unit/goals-privacy.test.ts). Process-wide, and a second call is a
 * no-op. Throws, replacing nothing, when one of those is not a function (a
 * drizzle release renamed it): that path would otherwise go unguarded.
 */
export function redactQueryErrors(): void {
  const session = NeonHttpSession.prototype as unknown as Session
  if (INSTALLED in session) return
  const prepared = NeonHttpPreparedQuery.prototype as unknown as PreparedQuery
  const targets = [
    ...PREPARED_METHODS.map((method) => ['NeonHttpPreparedQuery', method, prepared[method]]),
    ...SESSION_METHODS.map((method) => ['NeonHttpSession', method, session[method]]),
  ] as const
  for (const [owner, method, value] of targets) {
    if (typeof value !== 'function') {
      throw new TypeError(`redactQueryErrors: ${owner}.${method} is not a function`)
    }
  }
  Object.defineProperty(session, INSTALLED, { value: true })
  for (const method of PREPARED_METHODS) {
    prepared[method] = guarded(prepared[method], (query) => query.getQuery())
  }
  session.batch = guarded(session.batch, (_, [queries]) => batchStatement(queries))
  session.query = guarded(session.query, rawStatement)
  session.queryObjects = guarded(session.queryObjects, rawStatement)
}
