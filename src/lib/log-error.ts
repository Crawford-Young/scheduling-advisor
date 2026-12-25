// What a logged error may carry. `logger.error({ error })` with plain pino
// writes every own enumerable field of the error, and a failed query
// (drizzle's DrizzleQueryError) holds the statement and its BOUND VALUES in
// `query`, `params`, its message and the first lines of its stack: a day note,
// a token or an email would land in the log. So an error is logged from an
// allowlist (name, message with email addresses masked, stack, a short code, a
// few driver identifiers, an HTTP status, its cause), and a query error's
// message is replaced whole, as is every cause below it and any driver error
// on its own (Postgres echoes a bad value in its message). Pure, no runtime
// dependency (pino's types only), so the client bundle can reach it through
// src/lib/report-error.ts, which prints through the same allowlist.
// src/lib/logger.ts installs the serializers and the log method hook, which
// cleans an error under any key, at any depth and as a printf-style argument.
// Not covered: `logger.child()` bindings, which skip the hook (only their
// top-level `error` / `err` get the serializers); src has no child() today,
// so a new one must not bind an error.

import type { LogFn, LoggerOptions } from 'pino'

/** How many causes deep an error is followed. */
export const MAX_CAUSE_DEPTH = 4

/** The longest `code` kept (a SQLSTATE or an errno name; never free text). */
const MAX_CODE_LENGTH = 40

/** The longest driver identifier kept: Postgres caps an identifier at 63 bytes. */
const MAX_IDENTIFIER_LENGTH = 63

/** A schema name, a table, a column, a constraint or a severity word: never free text. */
const IDENTIFIER = /^[\w.$-]+$/

/** Driver fields that name a part of the schema, never a value. */
const IDENTIFIER_FIELDS = ['constraint', 'table', 'column', 'severity'] as const
type IdentifierField = (typeof IDENTIFIER_FIELDS)[number]

/** Driver error classes whose message can echo a bound value (a bad uuid, a too-long text). */
const DRIVER_ERROR_NAMES: ReadonlySet<string> = new Set(['NeonDbError', 'DatabaseError'])

/** An API can echo an email address it refused; the lengths keep a long message cheap to read. */
const EMAIL_ADDRESS = /[^\s@"'<>()]{1,64}@[^\s@"'<>()]{1,253}\.[^\s@"'<>()]{1,63}/g
const MASKED_EMAIL = '[email]'

const WITHHELD_QUERY_MESSAGE = 'Failed query (statement and parameters withheld)'

export interface LoggedError {
  readonly name: string
  readonly message: string
  readonly stack?: string
  readonly code?: string | number
  readonly constraint?: string
  readonly table?: string
  readonly column?: string
  readonly severity?: string
  readonly statusCode?: number
  readonly cause?: LoggedError
}

/**
 * An Error from this realm or another (`node:vm`, an iframe), where
 * `instanceof Error` alone would let it through raw.
 */
export function isError(value: unknown): value is Error {
  return value instanceof Error || Object.prototype.toString.call(value) === '[object Error]'
}

/** An error that names a statement or its bound values: nothing of its own text is safe. */
function isQueryError(error: Error): boolean {
  return 'params' in error || 'query' in error || DRIVER_ERROR_NAMES.has(error.name)
}

/** The message as it may be logged: whole, with its addresses masked, or none of it. */
function safeMessage(error: Error, withheld: boolean): string {
  return withheld ? WITHHELD_QUERY_MESSAGE : error.message.replace(EMAIL_ADDRESS, MASKED_EMAIL)
}

/**
 * The stack with the raw message cut out of it: V8 starts a stack with
 * `name: message`, and a bound value can itself hold a line that looks like a
 * frame, so the message is removed as one exact piece or the stack is dropped.
 */
function framesOnly(error: Error, name: string, message: string): string | undefined {
  const stack = error.stack
  if (stack === undefined) return undefined
  const head = `${name}: ${error.message}`
  if (!stack.startsWith(head)) return undefined
  return `${name}: ${message}${stack.slice(head.length)}`
}

function safeCode(error: Error): string | number | undefined {
  const code: unknown = (error as { code?: unknown }).code
  if (typeof code === 'number') return code
  return typeof code === 'string' && code.length <= MAX_CODE_LENGTH && IDENTIFIER.test(code)
    ? code
    : undefined
}

/** The driver identifiers that hold one short identifier each; anything else is dropped. */
function safeIdentifiers(error: Error): Partial<Record<IdentifierField, string>> {
  const fields = error as unknown as Partial<Record<string, unknown>>
  const kept: Partial<Record<IdentifierField, string>> = {}
  for (const field of IDENTIFIER_FIELDS) {
    const value = fields[field]
    if (
      typeof value === 'string' &&
      value.length <= MAX_IDENTIFIER_LENGTH &&
      IDENTIFIER.test(value)
    )
      kept[field] = value
  }
  return kept
}

function safeStatusCode(error: Error): number | undefined {
  const statusCode: unknown = (error as { statusCode?: unknown }).statusCode
  return Number.isInteger(statusCode) ? (statusCode as number) : undefined
}

/**
 * `withheldAbove`: a cause below a failed query is the driver's account of
 * it, and its message can echo a bound value, so it is withheld too.
 */
function serialize(
  error: Error,
  depth: number,
  seen: ReadonlySet<Error>,
  withheldAbove: boolean,
): LoggedError {
  const withheld = withheldAbove || isQueryError(error)
  const name = error.name
  const message = safeMessage(error, withheld)
  const stack = message === error.message ? error.stack : framesOnly(error, name, message)
  const code = safeCode(error)
  const statusCode = safeStatusCode(error)
  const cause = error.cause
  const followCause = isError(cause) && depth < MAX_CAUSE_DEPTH && !seen.has(cause)
  return {
    name,
    message,
    ...(stack !== undefined && { stack }),
    ...(code !== undefined && { code }),
    ...safeIdentifiers(error),
    ...(statusCode !== undefined && { statusCode }),
    ...(followCause && {
      cause: serialize(cause, depth + 1, new Set([...seen, cause]), withheld),
    }),
  }
}

/** The pino serializer for a logged error; a value that is not an Error passes through. */
export function serializeLoggedError(value: unknown): unknown {
  if (!isError(value)) return value
  return serialize(value, 0, new Set([value]), false)
}

/** Both keys the app logs errors under. */
export const LOG_SERIALIZERS = {
  error: serializeLoggedError,
  err: serializeLoggedError,
} as const

/** How many objects deep a logged value is searched for errors. */
export const MAX_VALUE_DEPTH = 8

const CIRCULAR = '[Circular]'
const TOO_DEEP = '[Object]'

function redactValue(value: unknown, depth: number, seen: ReadonlySet<object>): unknown {
  if (isError(value)) return serializeLoggedError(value)
  if (typeof value !== 'object' || value === null) return value
  if (seen.has(value)) return CIRCULAR
  if (depth >= MAX_VALUE_DEPTH) return TOO_DEEP
  const inner = new Set([...seen, value])
  // A value with toJSON (a Date, a Buffer) is written through it: what it answers is cleaned.
  const toJSON: unknown = (value as { toJSON?: unknown }).toJSON
  if (typeof toJSON === 'function') return redactValue(toJSON.call(value), depth + 1, inner)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1, inner))
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, redactValue(item, depth + 1, inner)]),
  )
}

/**
 * A logged value with every error in it, under any key and at any depth,
 * replaced by its serialized form. Objects and arrays are copied, never
 * mutated; anything past MAX_VALUE_DEPTH is cut, as pino's own depth limit does.
 */
export function redactLoggedValue(value: unknown): unknown {
  return redactValue(value, 0, new Set())
}

/** A printf-style argument: an error is written as `name: message`, from the allowlist. */
function redactArgument(value: unknown): unknown {
  if (!isError(value)) return redactLoggedValue(value)
  const logged = serializeLoggedError(value) as LoggedError
  return `${logged.name}: ${logged.message}`
}

/**
 * Every argument of a log call, cleaned. A bare error first is kept as
 * `{ err }`, which pino would build itself, so its raw message never becomes
 * the line's message; pino then reads the withheld one.
 */
function redactLogArguments(args: readonly unknown[]): unknown[] {
  return args.map((arg, index) => {
    if (index > 0) return redactArgument(arg)
    if (isError(arg)) return { err: serializeLoggedError(arg) }
    return redactLoggedValue(arg)
  })
}

/** Written in place of a log call whose arguments could not be read (a getter or trap threw). */
export const REDACTION_FAILED = '[unable to redact log arguments]'

/**
 * The app logger's `hooks` option: every call's arguments go through
 * redactLogArguments. If reading them throws, the line is the fixed
 * placeholder: never the raw arguments, and never no line at all.
 */
export const LOG_HOOKS: Required<Pick<NonNullable<LoggerOptions['hooks']>, 'logMethod'>> = {
  logMethod(args, method) {
    let cleaned: unknown[]
    try {
      cleaned = redactLogArguments(args)
    } catch {
      cleaned = [REDACTION_FAILED]
    }
    method.apply(this, cleaned as Parameters<LogFn>)
  },
}

const UNKNOWN_ERROR_NAME = 'unknown'

/**
 * The class name of what was thrown, and nothing else of it. For a failed
 * write of the user's own text, where even the allowlist above keeps too much.
 */
export function errorName(error: unknown): string {
  return isError(error) ? error.name : UNKNOWN_ERROR_NAME
}
