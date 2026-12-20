import { NeonDbError } from '@neondatabase/serverless'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import pino from 'pino'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Auth.js's default logger writes to console, and an AdapterError carries the
// failed query's statement and bound values (personal data) in its cause. The
// config in src/auth.ts must hand Auth.js a logger that writes through the
// app's pino logger and the log-error allowlist instead. The app logger is
// replaced by a real pino instance with the same options, writing to `lines`.

interface AuthLogger {
  // Auth.js types it Error, but a thrown non-Error reaches it too.
  readonly error?: (error: unknown) => void
  readonly warn?: (code: string) => void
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
 * Auth.js's AdapterError as AuthError's constructor builds it: no message of
 * its own, and a PLAIN OBJECT cause holding the thrown error under `err` with
 * that error's own cause spread beside it. A copy pinned to @auth/core 0.41.3
 * errors.js, because vi.importActual('next-auth') cannot load next/server.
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

  it.each([
    ['free text', `not an identifier ${EMAIL}`],
    ['too long', `${'A'.repeat(41)}${EMAIL.replace(/\W/g, '')}`],
  ])('a type that is %s is not logged', (_label, type) => {
    const odd = Object.assign(new Error('odd'), { type })

    authLogger().error!(odd)

    expect(written()).not.toContain(type)
    expect(entries()[0]).not.toHaveProperty('authErrorType')
  })

  it('warn logs the warning code through pino, not console', () => {
    authLogger().warn!('debug-enabled')

    expectNoConsole()
    expect(entries()).toEqual([
      expect.objectContaining({ level: pino.levels.values.warn, authWarning: 'debug-enabled' }),
    ])
  })

  it('has no debug, so Auth.js keeps its own no-op while `debug` is unset', () => {
    expect(authLogger()).not.toHaveProperty('debug')
  })

  it.each([
    ['a thrown string', `sign-in failed for ${EMAIL} with ${TOKEN}`, 'string'],
    ['a plain object', { email: EMAIL, secret: TOKEN, type: 'AdapterError' }, 'object'],
    ['null', null, 'object'],
  ])('%s is logged as its typeof only, never its content', (_label, thrown, kind) => {
    authLogger().error!(thrown)

    expectNoConsole()
    expect(written()).not.toContain(EMAIL)
    expect(written()).not.toContain(TOKEN)
    expect(entries()).toEqual([
      expect.objectContaining({ level: pino.levels.values.error, authErrorValue: kind }),
    ])
    expect(entries()[0]).not.toHaveProperty('err')
    expect(entries()[0]).not.toHaveProperty('authErrorType')
  })
})
