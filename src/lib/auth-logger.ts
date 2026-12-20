// The logger handed to Auth.js (src/auth.ts). Without one, Auth.js prints to
// console: an AdapterError's cause is a plain object holding the failed query
// (drizzle's DrizzleQueryError: the statement and its BOUND VALUES) beside the
// driver error's own fields (Postgres's `detail` echoes the value), and its
// debug metadata carries adapter arguments, cookies, tokens and profiles. So
// every level writes through the app's pino logger: an error, and the error
// inside an AdapterError's cause, go through the log-error allowlist
// (src/lib/log-error.ts), the cause's other fields are never written, a
// warning is its code, and debug is the message alone. The level is the app
// logger's: debug is written in development only.

import type { NextAuthConfig } from 'next-auth'
import type { Logger } from 'pino'
import { isError } from '@/lib/log-error'

type AuthLogger = NonNullable<NextAuthConfig['logger']>

/** Auth.js's error types are class names (`AdapterError`, `CallbackRouteError`). */
const AUTH_ERROR_TYPE = /^\w{1,40}$/

/** What an Auth.js error adds to its log line beside the error itself. */
interface AuthErrorFields {
  readonly authErrorType?: string
  readonly cause?: Error
}

/** The `type` Auth.js gives its own errors, when it is a short identifier. */
function authErrorType(error: Error): AuthErrorFields {
  const type: unknown = (error as { type?: unknown }).type
  return typeof type === 'string' && AUTH_ERROR_TYPE.test(type) ? { authErrorType: type } : {}
}

/** The error Auth.js wraps in a plain-object cause (`{ err, ...err.cause }`); only `err` is kept. */
function wrappedCause(error: Error): AuthErrorFields {
  const err: unknown = (error.cause as { err?: unknown } | null | undefined)?.err
  return isError(err) ? { cause: err } : {}
}

/** Auth.js's logger over the app's pino logger. */
export function createAuthLogger(log: Logger): AuthLogger {
  return {
    error(error) {
      log.error({ err: error, ...authErrorType(error), ...wrappedCause(error) }, 'Auth.js error')
    },
    warn(code) {
      log.warn({ authWarning: code }, 'Auth.js warning')
    },
    debug(message) {
      log.debug({ authDebug: message }, 'Auth.js debug')
    },
  }
}
