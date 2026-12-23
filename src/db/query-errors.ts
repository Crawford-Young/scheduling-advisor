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
// DatabaseDriverError holding the driver's name, SQLSTATE and schema
// identifiers, and its message with every bound value and every quoted part
// the SQL text does not itself hold withheld.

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

interface Statement {
  readonly sql: string
  readonly params: readonly unknown[]
}

/** The driver's account of a failed statement, with nothing of its bound values. */
export class DatabaseDriverError extends Error {
  declare readonly code?: string
  declare readonly constraint?: string
  declare readonly table?: string
  declare readonly column?: string
  declare readonly schema?: string
  declare readonly dataType?: string
  declare readonly severity?: string

  constructor(name: string, message: string, fields: Partial<Record<DriverField, string>>) {
    super(message)
    this.name = name
    Object.assign(this, fields)
    Error.captureStackTrace(this, DatabaseDriverError)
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

/**
 * A driver message with the driver's own identifiers (the column, the
 * constraint) set aside whole, every bound value withheld, then every quoted
 * part the SQL text does not hold as a literal or a name (so a value Postgres
 * reworded, cut or cast); one whose quotes do not pair up is withheld whole.
 */
function cleanMessage(
  message: string,
  statement: Statement,
  identifiers: ReadonlySet<string>,
): string {
  const kept = [...identifiers].map((name) => `"${name}"`)
  const marked = kept.reduce((text, name, index) => text.replaceAll(name, mark(index)), message)
  const unbound = echoesOf(statement.params).reduce(
    (text, echo) => text.replaceAll(echo, WITHHELD),
    marked,
  )
  if ((unbound.match(/"/g) ?? []).length % 2 !== 0) return WITHHELD
  const cleaned = unbound.replace(QUOTED, (quoted, inner: string) =>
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

/** Any failure of a statement as a DatabaseQueryError, whatever shape it came in. */
function redacted(error: unknown, statement: Statement): DatabaseQueryError {
  const wrapped = error instanceof DrizzleQueryError
  const sent = wrapped ? { sql: error.query, params: error.params } : statement
  const driver: unknown = wrapped ? error.cause : error
  const source = isError(driver) ? driver : new Error(String(driver))
  const fields = driverFields(source)
  const identifiers = new Set(IDENTIFIER_FIELDS.flatMap((field) => fields[field] ?? []))
  const message = cleanMessage(source.message, sent, identifiers)
  return new DatabaseQueryError(sent.sql, new DatabaseDriverError(source.name, message, fields))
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

/** Set on the session prototype once its methods are replaced, across module copies. */
const INSTALLED = Symbol.for('cybond.redactQueryErrors')

/** A batch's statements as one: every SQL text in order, every bound value. */
function batchStatement(queries: readonly BatchQuery[]): Statement {
  const built = queries.map((query) => query._prepare().getQuery())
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
 * no-op.
 */
export function redactQueryErrors(): void {
  const session = NeonHttpSession.prototype as unknown as Session
  if (INSTALLED in session) return
  Object.defineProperty(session, INSTALLED, { value: true })
  const prepared = NeonHttpPreparedQuery.prototype as unknown as PreparedQuery
  for (const method of PREPARED_METHODS) {
    prepared[method] = guarded(prepared[method], (query) => query.getQuery())
  }
  session.batch = guarded(session.batch, (_, [queries]) => batchStatement(queries))
  session.query = guarded(session.query, rawStatement)
  session.queryObjects = guarded(session.queryObjects, rawStatement)
}
