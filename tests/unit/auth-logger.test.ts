import { NeonDbError } from '@neondatabase/serverless'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import pino from 'pino'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOG_HOOKS, LOG_SERIALIZERS } from '@/lib/log-error'
import { LOG_REDACT } from '@/lib/log-redact'

// Auth.js's default logger writes to console, and an AdapterError carries the
// failed query's statement and bound values (personal data) in its cause. The
// config in src/auth.ts must hand Auth.js a logger that writes through the
// app's pino logger and the log-error allowlist instead. The app logger is
// replaced by a real pino instance with the same options, writing to `lines`.

interface AuthLogger {
  readonly error?: (error: Error) => void
  readonly warn?: (code: string) => void
  readonly debug?: (message: string, metadata?: unknown) => void
}

const { captured, lines } = vi.hoisted(() => ({
  captured: { config: null as null | { logger?: AuthLogger } },
  lines: [] as string[],
}))

vi.mock('@/lib/logger', async () => {
  const { default: realPino } = await import('pino')
  const { LOG_HOOKS: hooks, LOG_SERIALIZERS: serializers } = await import('@/lib/log-error')
  const { LOG_REDACT: redact } = await import('@/lib/log-redact')
  return {
    logger: realPino(
      { level: 'debug', serializers, hooks, redact },
      { write: (line: string) => lines.push(line) },
    ),
  }
})
vi.mock('next-auth', () => ({
  default: (config: typeof captured.config) => {
    captured.config = config
    return { auth: vi.fn(), handlers: {}, signIn: vi.fn(), signOut: vi.fn() }
  },
}))
vi.mock('next-auth/providers/google', () => ({ default: () => ({ id: 'google' }) }))
vi.mock('@auth/drizzle-adapter', () => ({ DrizzleAdapter: () => ({ linkAccount: vi.fn() }) }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/env', () => ({
  env: { AUTH_GOOGLE_ID: 'id', AUTH_GOOGLE_SECRET: 'secret', COMPED_EMAILS: '' },
}))
vi.mock('@/lib/google-account-sync', () => ({
  encryptAccountTokenFields: vi.fn(),
  syncGoogleAccount: vi.fn(),
}))
vi.mock('@/server/default-username', () => ({ assignDefaultUsername: vi.fn() }))
vi.mock('@/server/comped-accounts', () => ({
  grantCompIfListed: vi.fn(),
  parseCompedEmails: () => null,
}))
vi.mock('@/server/promotions', () => ({
  grantSignupPromotions: vi.fn(),
  healPromotionGrants: vi.fn(),
}))

await import('@/auth')

const EMAIL = 'maya.private@example.com'
const TOKEN = 'ya29.SECRET-ACCESS-TOKEN'
const SQL = 'insert into "user" ("id", "email") values ($1, $2)'
const WITHHELD = 'Failed query (statement and parameters withheld)'

/**
 * Auth.js's AdapterError as @auth/core 0.41.3 builds it (errors.js, AuthError's
 * constructor): no message of its own, and a PLAIN OBJECT cause holding the
 * thrown error under `err` with that error's own cause spread beside it.
 */
class AdapterError extends Error {
  static readonly type = 'AdapterError'
  readonly type = AdapterError.type
  readonly kind = 'error'
  constructor(thrown: Error) {
    super(undefined, {
      cause: { err: thrown, ...(thrown.cause as object | undefined) },
    })
    this.name = 'AdapterError'
    this.message += 'Read more at https://errors.authjs.dev#adaptererror'
  }
}

/** The Drizzle adapter's failure: a failed query over a driver error that echoes a bound value. */
function adapterError(): AdapterError {
  const driver = new NeonDbError(`duplicate key value violates unique constraint: ${EMAIL}`)
  Object.assign(driver, {
    code: '23505',
    constraint: 'user_email_unique',
    table: 'user',
    detail: `Key (email)=(${EMAIL}) already exists.`,
  })
  return new AdapterError(new DrizzleQueryError(SQL, ['user-1', EMAIL, TOKEN], driver))
}

function authLogger(): AuthLogger {
  if (captured.config === null) throw new Error('NextAuth was not configured')
  const logger = captured.config.logger
  expect(logger, 'NextAuth must get a logger, or Auth.js prints to console').toBeDefined()
  return logger!
}

function written(): string {
  return lines.join('')
}

function entries(): Record<string, unknown>[] {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>)
}

const CONSOLE_METHODS = ['error', 'warn', 'log', 'info', 'debug'] as const

describe('the Auth.js logger', () => {
  let spies: ReturnType<typeof vi.spyOn>[]

  beforeEach(() => {
    lines.length = 0
    spies = CONSOLE_METHODS.map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    )
  })

  afterEach(() => {
    for (const spy of spies) spy.mockRestore()
  })

  function expectNoConsole(): void {
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  }

  it('logs an AdapterError through pino without its query, params or an echoed value', () => {
    authLogger().error!(adapterError())

    expectNoConsole()
    const line = written()
    expect(line).not.toContain(EMAIL)
    expect(line).not.toContain('maya.private')
    expect(line).not.toContain(TOKEN)
    expect(line).not.toContain('SECRET-ACCESS-TOKEN')
    expect(line).not.toContain('insert into')
    expect(line).not.toContain('"params"')
    expect(line).not.toContain('"query"')
    expect(line).not.toContain('"detail"')
  })

  it('keeps a safe signal: level, type, name, and the withheld cause chain with its code', () => {
    authLogger().error!(adapterError())

    const [entry] = entries()
    expect(entries()).toHaveLength(1)
    expect(entry).toMatchObject({
      level: pino.levels.values.error,
      authErrorType: 'AdapterError',
      err: { name: 'AdapterError', message: expect.stringContaining('adaptererror') },
      // drizzle's DrizzleQueryError keeps Error's own name.
      cause: {
        name: 'Error',
        message: WITHHELD,
        cause: {
          name: 'NeonDbError',
          message: WITHHELD,
          code: '23505',
          constraint: 'user_email_unique',
          table: 'user',
        },
      },
    })
  })

  it('an error whose cause is an Error is logged through the same allowlist', () => {
    const plain = new Error('callback failed', { cause: new DrizzleQueryError(SQL, [EMAIL]) })

    authLogger().error!(plain)

    expectNoConsole()
    expect(written()).not.toContain(EMAIL)
    expect(entries()[0]).toMatchObject({
      err: { name: 'Error', message: 'callback failed', cause: { message: WITHHELD } },
    })
    expect(entries()[0]).not.toHaveProperty('authErrorType')
  })

  it('a type that is not a short identifier is not logged', () => {
    const odd = Object.assign(new Error('odd'), { type: `not an identifier ${EMAIL}` })

    authLogger().error!(odd)

    expect(written()).not.toContain(EMAIL)
    expect(entries()[0]).not.toHaveProperty('authErrorType')
  })

  it('warn logs the warning code through pino, not console', () => {
    authLogger().warn!('debug-enabled')

    expectNoConsole()
    expect(entries()).toEqual([
      expect.objectContaining({ level: pino.levels.values.warn, authWarning: 'debug-enabled' }),
    ])
  })

  it('debug logs the message only: its metadata (args, cookies, tokens) never', () => {
    authLogger().debug!('adapter_getUserByEmail', { args: [EMAIL], cookie: TOKEN })

    expectNoConsole()
    expect(written()).not.toContain(EMAIL)
    expect(written()).not.toContain(TOKEN)
    expect(entries()).toEqual([
      expect.objectContaining({
        level: pino.levels.values.debug,
        authDebug: 'adapter_getUserByEmail',
      }),
    ])
  })
})

describe('createAuthLogger at the production level', () => {
  it('debug writes nothing when the app logger is at info', async () => {
    const { createAuthLogger } = await import('@/lib/auth-logger')
    const production: string[] = []
    const log = pino(
      { level: 'info', serializers: LOG_SERIALIZERS, hooks: LOG_HOOKS, redact: LOG_REDACT },
      { write: (line: string) => production.push(line) },
    )

    createAuthLogger(log).debug!('adapter_getSessionAndUser', { args: ['session-token'] })

    expect(production).toEqual([])
  })
})
