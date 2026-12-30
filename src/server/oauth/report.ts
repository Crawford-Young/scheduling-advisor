import { sqlStateOf } from '@/lib/db-errors'
import { reportError } from '@/lib/report-error'

// Store failures at the OAuth endpoints, reported without what the query
// carried. A drizzle query error's message and `params` hold token hashes,
// client ids and user ids, and the driver's own error can quote a key's value
// in its message or `detail`. A plain server-only module.

/** A Postgres SQLSTATE: five digits or capitals. */
const SQLSTATE = /^[0-9A-Z]{5}$/
/** A name worth keeping: a plain identifier, never free text. */
const PLAIN_NAME = /^[A-Za-z_$][\w$]{0,63}$/

function nameOf(value: unknown): string {
  if (!(value instanceof Error)) return value === null ? 'null' : typeof value
  return PLAIN_NAME.test(value.name) ? value.name : 'Error'
}

/** A SQLSTATE worth reporting: the shared reader's code, only when it has the five-character shape. */
function reportableState(value: unknown): string | null {
  const code = sqlStateOf(value)
  return code !== undefined && SQLSTATE.test(code) ? code : null
}

/**
 * A new Error naming what failed: the error's name, its cause's name, and a
 * SQLSTATE when one is there. Never a message, query, params, detail or cause.
 * `source` names the caller's area in the message: OAuth endpoints by default,
 * 'MCP' for the MCP route, 'API' for `/api/v1`, 'Site blocking' for the extension's.
 */
/** The caller's area, named in the logged message. A literal union, so no caller logs free text. */
export type ReportSource = 'OAuth' | 'MCP' | 'API' | 'Site blocking'

export function redactedError(
  error: unknown,
  context: string,
  source: ReportSource = 'OAuth',
): Error {
  const cause = error instanceof Error ? error.cause : undefined
  const names = cause === undefined ? nameOf(error) : `${nameOf(error)} < ${nameOf(cause)}`
  const state = reportableState(error) ?? reportableState(cause)
  return new Error(`${source} ${context} failed: ${names}${state ? ` (SQLSTATE ${state})` : ''}`)
}

/** reportError, given only the redacted error. */
export function reportRedacted(
  error: unknown,
  context: string,
  source: ReportSource = 'OAuth',
): void {
  reportError(redactedError(error, context, source))
}
