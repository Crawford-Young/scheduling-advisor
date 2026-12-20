// The logger handed to Auth.js (src/auth.ts). Without one, Auth.js prints to
// console: an AdapterError's cause is a plain object holding the failed query
// (drizzle's DrizzleQueryError: the statement and its BOUND VALUES) beside the
// driver error's own fields (Postgres's `detail` echoes the value). So error
// and warn write through the app's pino logger: an error, and the error inside
// an AdapterError's cause, go through the log-error allowlist
// (src/lib/log-error.ts), the cause's other fields are never written, and a
// warning is its code. There is no debug: Auth.js keeps its own no-op while
// its `debug` option is unset, and its debug metadata carries adapter
// arguments, cookies, tokens and profiles.

import type { NextAuthConfig } from 'next-auth'
import type { Logger } from 'pino'
import { isError } from '@/lib/log-error'

type AuthLogger = NonNullable<NextAuthConfig['logger']>

/** The longest Auth.js error type kept (its longest, in @auth/core 0.41.3, is 29 characters). */
const MAX_AUTH_ERROR_TYPE_LENGTH = 40

/** Auth.js's error types are class names (`AdapterError`, `CallbackRouteError`). */
const AUTH_ERROR_TYPE = /^\w+$/

/** What an Auth.js error adds to its log line beside the error itself. */
interface AuthErrorFields {
  readonly authErrorType?: string
  readonly cause?: Error
}

/** The `type` Auth.js gives its own errors, when it is a short identifier. */
function authErrorType(error: Error): AuthErrorFields {
  const type: unknown = (error as { type?: unknown }).type
  return typeof type === 'string' &&
    type.length <= MAX_AUTH_ERROR_TYPE_LENGTH &&
    AUTH_ERROR_TYPE.test(type)
    ? { authErrorType: type }
    : {}
}

/** The error Auth.js wraps in a plain-object cause (`{ err, ...err.cause }`); only `err` is kept. */
function wrappedCause(error: Error): AuthErrorFields {
  const err: unknown = (error.cause as { err?: unknown } | null | undefined)?.err
  return isError(err) ? { cause: err } : {}
}

/** Auth.js's logger over the app's pino logger. */
export function createAuthLogger(log: Logger): AuthLogger {
  return {
    // Auth.js types it Error, but whatever was thrown reaches it: a non-Error
    // is logged as its typeof only, since a string or an object can hold anything.
    error(error: unknown) {
      log.error(
        isError(error)
          ? { err: error, ...authErrorType(error), ...wrappedCause(error) }
          : { authErrorValue: typeof error },
        'Auth.js error',
      )
    },
    warn(code) {
      log.warn({ authWarning: code }, 'Auth.js warning')
    },
  }
}
