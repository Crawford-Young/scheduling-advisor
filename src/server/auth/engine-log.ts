// The log function handed to Better Auth (engine.ts). Without one it prints to
// console, and what it prints beside a message can be a failed query (drizzle's
// DrizzleQueryError: the statement and its BOUND VALUES), a profile or a token.
// So a line keeps the message, which Better Auth writes itself, and any Error,
// which goes through the log-error allowlist (src/lib/log-error.ts). Every
// other argument is named by its type only.

import type { Logger } from 'pino'
import { isError } from '@/lib/log-error'

/** Better Auth's levels at or above its default threshold; it sends no `debug`. */
type EngineLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** Longer than any message Better Auth writes, short enough to hold nothing large. */
const MAX_MESSAGE_LENGTH = 300

/** Some of its failures are logged as `error(caught)`, with no message of its own. */
const NO_MESSAGE = 'sign-in engine'

interface EngineLogFields {
  readonly err?: Error
  readonly detailTypes?: readonly string[]
}

export type EngineLog = (level: EngineLogLevel, message: unknown, ...details: unknown[]) => void

export function createEngineLog(log: Logger): EngineLog {
  return (level, message, ...details) => {
    const named = typeof message === 'string'
    const values = named ? details : [message, ...details]
    const err = values.find(isError)
    const others = values.filter((value) => value !== err).map((value) => typeof value)
    const fields: EngineLogFields = {
      ...(err && { err }),
      ...(others.length > 0 && { detailTypes: others }),
    }
    log[level](fields, named ? message.slice(0, MAX_MESSAGE_LENGTH) : NO_MESSAGE)
  }
}
