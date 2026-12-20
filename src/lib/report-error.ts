import {
  type LoggedError,
  REDACTION_FAILED,
  isError,
  redactLoggedValue,
  serializeLoggedError,
} from '@/lib/log-error'

/**
 * The one seam for errors that are handled (reported, then swallowed) rather
 * than thrown. Sentry was dropped ahead of the GCP move.
 *
 * Deliberately console-based, not the Pino logger: `calendar-windows.ts` also
 * reaches the client bundle (settings-form imports a constant from it), and
 * Pino's dev transport is server-only. On Cloud Run, stderr lands in Cloud
 * Logging at ERROR severity, and Error Reporting picks up the stack trace.
 * When the migration picks a reporting client, wire it in here.
 *
 * An error is never printed whole: Node prints every own field and the cause
 * chain, and a failed query holds its statement and bound values. It is
 * rebuilt from the logger's allowlist (src/lib/log-error.ts) as an Error with
 * the same stack frames, so Error Reporting still groups it by call site. A
 * value that cannot be read (a getter or trap throws) is reported as the
 * fixed placeholder, never raw.
 */
export function reportError(error: unknown): void {
  let printable: unknown
  try {
    printable = isError(error) ? reportable(error) : redactLoggedValue(error)
  } catch {
    printable = REDACTION_FAILED
  }
  // eslint-disable-next-line no-console -- the reporting seam; see above
  console.error(printable)
}

function reportable(error: Error): Error {
  return rebuild(serializeLoggedError(error) as LoggedError)
}

function rebuild({ name, message, stack, cause, ...fields }: LoggedError): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause: rebuild(cause) })
  error.name = name
  error.stack = stack ?? `${name}: ${message}`
  return Object.assign(error, fields)
}

/** A handled, non-exceptional problem worth surfacing (e.g. corrupt stored prefs). */
export function reportMessage(message: string): void {
  // eslint-disable-next-line no-console -- the reporting seam; see above
  console.warn(message)
}
