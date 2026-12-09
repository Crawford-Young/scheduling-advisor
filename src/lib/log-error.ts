// What a logged error may carry. `logger.error({ error })` with plain pino
// writes every own enumerable field of the error, and a failed query
// (drizzle's DrizzleQueryError) holds the statement and its BOUND VALUES in
// `query`, `params`, its message and the first lines of its stack: a day note,
// a token or an email would land in the log. So an error is logged from an
// allowlist (name, message, stack, a short code, its cause), and a query
// error's message is replaced whole. Pure, no dependencies: src/lib/logger.ts
// installs it for both keys the app logs errors under.

/** How many causes deep an error is followed. */
export const MAX_CAUSE_DEPTH = 4

/** The longest `code` kept (a SQLSTATE or an errno name; never free text). */
const MAX_CODE_LENGTH = 40

const WITHHELD_QUERY_MESSAGE = 'Failed query (statement and parameters withheld)'

export interface LoggedError {
  readonly name: string
  readonly message: string
  readonly stack?: string
  readonly code?: string | number
  readonly cause?: LoggedError
}

/** An error that names a statement or its bound values: nothing of its own text is safe. */
function isQueryError(error: Error): boolean {
  return 'params' in error || 'query' in error
}

/**
 * The stack with a withheld message cut out of it: V8 starts a stack with
 * `name: message`, and a bound value can itself hold a line that looks like a
 * frame, so the message is removed as one exact piece or the stack is dropped.
 */
function framesOnly(error: Error, name: string): string | undefined {
  const stack = error.stack
  if (stack === undefined) return undefined
  const head = `${name}: ${error.message}`
  if (!stack.startsWith(head)) return undefined
  return `${name}: ${WITHHELD_QUERY_MESSAGE}${stack.slice(head.length)}`
}

function safeCode(error: Error): string | number | undefined {
  const code: unknown = (error as { code?: unknown }).code
  if (typeof code === 'number') return code
  return typeof code === 'string' && code.length <= MAX_CODE_LENGTH ? code : undefined
}

function serialize(error: Error, depth: number, seen: ReadonlySet<Error>): LoggedError {
  const withheld = isQueryError(error)
  const name = error.name
  const stack = withheld ? framesOnly(error, name) : error.stack
  const code = safeCode(error)
  const cause = error.cause
  const followCause = cause instanceof Error && depth < MAX_CAUSE_DEPTH && !seen.has(cause)
  return {
    name,
    message: withheld ? WITHHELD_QUERY_MESSAGE : error.message,
    ...(stack !== undefined && { stack }),
    ...(code !== undefined && { code }),
    ...(followCause && { cause: serialize(cause, depth + 1, new Set([...seen, cause])) }),
  }
}

/** The pino serializer for a logged error; a value that is not an Error passes through. */
export function serializeLoggedError(value: unknown): unknown {
  if (!(value instanceof Error)) return value
  return serialize(value, 0, new Set([value]))
}

/** Both keys the app logs errors under. */
export const LOG_SERIALIZERS = {
  error: serializeLoggedError,
  err: serializeLoggedError,
} as const

const UNKNOWN_ERROR_NAME = 'unknown'

/**
 * The class name of what was thrown, and nothing else of it. For a failed
 * write of the user's own text, where even the allowlist above keeps too much.
 */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : UNKNOWN_ERROR_NAME
}
