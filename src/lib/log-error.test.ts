import { runInNewContext } from 'node:vm'
import pino from 'pino'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { describe, expect, it } from 'vitest'
import {
  LOG_HOOKS,
  LOG_SERIALIZERS,
  MAX_CAUSE_DEPTH,
  MAX_VALUE_DEPTH,
  REDACTION_FAILED,
  errorName,
  redactLoggedValue,
  serializeLoggedError,
  type LoggedError,
} from './log-error'

// A failed query must never put a bound value (a day note, a token, an email)
// into a log line. These run a REAL pino instance writing to a stream, with the
// serializers the app's logger uses, and read the line it wrote.

const SECRET = 'SECRET-NOTE-TEXT a private thought'
const SQL = 'insert into "day_ratings" ("user_id", "note") values ($1, $2)'
const WITHHELD = 'Failed query (statement and parameters withheld)'

interface Logged {
  readonly line: string
  readonly entry: Record<string, unknown>
}

function logged(key: 'error' | 'err', value: unknown): Logged {
  const lines: string[] = []
  const logger = pino(
    { level: 'info', serializers: LOG_SERIALIZERS },
    { write: (line: string) => lines.push(line) },
  )
  logger.error({ [key]: value }, 'write failed')
  const line = lines.join('')
  return { line, entry: JSON.parse(line) as Record<string, unknown> }
}

function queryError(cause?: Error): DrizzleQueryError {
  return new DrizzleQueryError(SQL, ['user-1', SECRET], cause)
}

describe('logged errors', () => {
  it.each(['error', 'err'] as const)(
    'a failed query logged as { %s } never carries a bound value',
    (key) => {
      const { line, entry } = logged(key, queryError(new Error('db down')))

      expect(line).not.toContain('SECRET-NOTE-TEXT')
      expect(line).not.toContain('a private thought')
      const error = entry[key] as Record<string, unknown>
      expect(error).not.toHaveProperty('params')
      expect(error).not.toHaveProperty('query')
      expect(error.name).toBe('Error')
      expect(error.message).toBe('Failed query (statement and parameters withheld)')
      // The frames survive, so the failing call site is still in the log.
      expect(error.stack).toMatch(/^Error: Failed query \(statement and parameters withheld\)\n/)
      expect(error.stack).toMatch(/\n\s+at /)
      // Its cause is the driver's account of the failure, which can echo a bound
      // value, so only its name and frames are kept.
      expect(error.cause).toMatchObject({ name: 'Error', message: WITHHELD })
      expect(line).not.toContain('db down')
      expect((error.cause as { stack: string }).stack).toMatch(/\n\s+at /)
    },
  )

  it('the statement text is withheld too (an inlined value could sit in it)', () => {
    const { line } = logged('error', queryError())

    expect(line).not.toContain('insert into')
    expect(line).not.toContain('day_ratings')
  })

  it('a bound value that looks like a stack frame is not kept as one', () => {
    const sneaky = 'first line\n    at SNEAKY-NOTE (private.ts:1:1)'
    const { line } = logged('error', new DrizzleQueryError(SQL, [sneaky]))

    expect(line).not.toContain('SNEAKY-NOTE')
  })

  it('drops the stack when the withheld message cannot be cut out of it', () => {
    const error = queryError()
    error.stack = `Error: something else\n    at with ${SECRET}`

    const serialized = serializeLoggedError(error) as Record<string, unknown>

    expect(serialized).not.toHaveProperty('stack')
    expect(JSON.stringify(serialized)).not.toContain('SECRET-NOTE-TEXT')
  })

  it('a query error without a stack logs without one', () => {
    const error = queryError()
    error.stack = undefined

    expect(serializeLoggedError(error)).toEqual({
      name: 'Error',
      message: 'Failed query (statement and parameters withheld)',
    })
  })

  it('a query error nested as a cause is cleaned the same way', () => {
    const outer = new Error('save failed', { cause: queryError() })

    const { line, entry } = logged('error', outer)

    expect(line).not.toContain('SECRET-NOTE-TEXT')
    expect(entry.error).toMatchObject({
      message: 'save failed',
      cause: { message: 'Failed query (statement and parameters withheld)' },
    })
  })

  it('any error with params or query is treated as a query error', () => {
    const error = Object.assign(new Error(`bad ${SECRET}`), { params: [SECRET] })
    const other = Object.assign(new Error(`bad ${SECRET}`), { query: `select '${SECRET}'` })

    expect(logged('error', error).line).not.toContain('SECRET-NOTE-TEXT')
    expect(logged('error', other).line).not.toContain('SECRET-NOTE-TEXT')
  })

  it('a plain Error still logs its name, message and stack', () => {
    const error = new TypeError('boom')

    const { entry } = logged('error', error)

    expect(entry.error).toEqual({ name: 'TypeError', message: 'boom', stack: error.stack })
    expect(entry.msg).toBe('write failed')
  })

  it('keeps a short code (SQLSTATE, errno name) and no other own field', () => {
    const error = Object.assign(new Error('duplicate key'), {
      code: '23505',
      detail: `Failing row contains (${SECRET})`,
    })
    const numeric = Object.assign(new Error('gone'), { code: 410 })
    const odd = Object.assign(new Error('odd'), { code: { nested: SECRET } })

    const { line, entry } = logged('error', error)

    expect(line).not.toContain('SECRET-NOTE-TEXT')
    expect(entry.error).toMatchObject({ code: '23505' })
    expect(entry.error).not.toHaveProperty('detail')
    expect(serializeLoggedError(numeric)).toMatchObject({ code: 410 })
    expect(serializeLoggedError(odd)).not.toHaveProperty('code')
  })

  it('an error without a stack logs without one', () => {
    const error = new Error('no stack')
    error.stack = undefined

    expect(serializeLoggedError(error)).toEqual({ name: 'Error', message: 'no stack' })
  })

  it('a value that is not an error passes through unchanged', () => {
    expect(serializeLoggedError('plain text')).toBe('plain text')
    expect(serializeLoggedError(null)).toBeNull()
    expect(serializeLoggedError(undefined)).toBeUndefined()
    const shape = { formErrors: ['nope'] }
    expect(serializeLoggedError(shape)).toBe(shape)
  })

  it('a non-error cause is left out', () => {
    const error = new Error('outer', { cause: 'just text' })

    expect(serializeLoggedError(error)).not.toHaveProperty('cause')
  })

  it('stops at a cause cycle and at the depth cap', () => {
    const first = new Error('first')
    const second = new Error('second', { cause: first })
    first.cause = second

    const serialized = JSON.stringify(serializeLoggedError(first))
    expect(serialized.match(/"message":"first"/g)).toHaveLength(1)
    expect(serialized.match(/"message":"second"/g)).toHaveLength(1)

    let chain = new Error('level 0')
    for (let level = 1; level <= MAX_CAUSE_DEPTH + 2; level += 1) {
      chain = new Error(`level ${level}`, { cause: chain })
    }
    const deep = JSON.stringify(serializeLoggedError(chain))
    expect(deep.match(/"message":"level \d+"/g)).toHaveLength(MAX_CAUSE_DEPTH + 1)
  })
})

/** What a real pino instance with the app's serializers AND hooks writes for one call. */
function loggedCall(...args: readonly unknown[]): Logged {
  const lines: string[] = []
  const logger = pino(
    { level: 'info', serializers: LOG_SERIALIZERS, hooks: LOG_HOOKS },
    { write: (line: string) => lines.push(line) },
  )
  ;(logger.error as (...values: readonly unknown[]) => void)(...args)
  const line = lines.join('')
  return { line, entry: JSON.parse(line) as Record<string, unknown> }
}

/** A driver error as Postgres raises it for a bad uuid: its message echoes the bound value. */
function driverError(name = 'NeonDbError'): Error {
  return Object.assign(new Error(`invalid input syntax for type uuid: "${SECRET}"`), {
    name,
    code: '22P02',
    severity: 'ERROR',
    detail: `Key (note)=(${SECRET})`,
    table: 'day_ratings',
    column: 'user_id',
    constraint: 'day_ratings_user_id_users_id_fk',
  })
}

describe('a failed query logged under any key or argument', () => {
  it('is cleaned under another key, nested in objects and arrays', () => {
    const { line, entry } = loggedCall(
      { result: { failure: queryError() }, failures: [queryError()] },
      'write failed',
    )

    expect(line).not.toContain('SECRET-NOTE-TEXT')
    expect(line).not.toContain('insert into')
    expect(entry.result).toEqual({ failure: expect.objectContaining({ message: WITHHELD }) })
    expect(entry.failures).toEqual([expect.objectContaining({ message: WITHHELD })])
  })

  it.each(['%s', '%o', '%O', '%j'])('is cleaned as a printf-style %s argument', (token) => {
    const { line, entry } = loggedCall(`write failed: ${token}`, queryError())

    expect(line).not.toContain('SECRET-NOTE-TEXT')
    expect(line).not.toContain('insert into')
    expect(entry.msg).toContain(WITHHELD)
  })

  it('is cleaned when an object holding it is a printf argument', () => {
    const { line } = loggedCall({ userId: 'user-1' }, 'write failed: %j', { failure: queryError() })

    expect(line).not.toContain('SECRET-NOTE-TEXT')
    expect(line).toContain(WITHHELD)
  })

  it('logged bare, it lands under err and its message never becomes the line message', () => {
    const { line, entry } = loggedCall(queryError())

    expect(line).not.toContain('SECRET-NOTE-TEXT')
    expect(entry.err).toMatchObject({ message: WITHHELD })
    expect(entry.msg).toBe(WITHHELD)
  })

  it('logged as { err } with no message, the line message is the withheld one', () => {
    const { line, entry } = loggedCall({ err: queryError() })

    expect(line).not.toContain('SECRET-NOTE-TEXT')
    expect(entry.msg).toBe(WITHHELD)
  })

  it('a bare error with its own message keeps that message', () => {
    const { entry } = loggedCall(new TypeError('boom'), 'save failed')

    expect(entry.err).toMatchObject({ name: 'TypeError', message: 'boom' })
    expect(entry.msg).toBe('save failed')
  })

  it('leaves everything that is no error as it was', () => {
    const when = new Date('2026-01-02T03:04:05.000Z')

    const { entry } = loggedCall(
      { userId: 'user-1', counts: [1, 2], when, nested: { ok: true, none: null } },
      'done %s %d',
      'text',
      7,
    )

    expect(entry).toMatchObject({
      userId: 'user-1',
      counts: [1, 2],
      when: '2026-01-02T03:04:05.000Z',
      nested: { ok: true, none: null },
      msg: 'done text 7',
    })
  })

  it('still censors secrets by the redact paths', () => {
    const lines: string[] = []
    const logger = pino(
      {
        level: 'info',
        serializers: LOG_SERIALIZERS,
        hooks: LOG_HOOKS,
        redact: { paths: ['*.token'], censor: '[redacted]' },
      },
      { write: (line: string) => lines.push(line) },
    )

    logger.info({ grant: { token: 'tok-SECRET', id: 'g1' } }, 'granted')

    expect(lines.join('')).not.toContain('tok-SECRET')
    expect(JSON.parse(lines.join(''))).toMatchObject({ grant: { token: '[redacted]', id: 'g1' } })
  })
})

describe('redactLoggedValue', () => {
  it('stops at a cycle and at the depth cap without throwing', () => {
    const loop: Record<string, unknown> = { name: 'loop' }
    loop.self = loop
    let deep: Record<string, unknown> = { failure: queryError() }
    for (let level = 0; level < MAX_VALUE_DEPTH + 2; level += 1) deep = { deep }

    expect(redactLoggedValue(loop)).toEqual({ name: 'loop', self: '[Circular]' })
    expect(JSON.stringify(redactLoggedValue(deep))).not.toContain('SECRET-NOTE-TEXT')
  })

  it('passes primitives through untouched and writes a toJSON value through it', () => {
    const when = new Date()

    expect(redactLoggedValue('text')).toBe('text')
    expect(redactLoggedValue(3)).toBe(3)
    expect(redactLoggedValue(null)).toBeNull()
    expect(redactLoggedValue(when)).toBe(when.toJSON())
  })

  it('serializes an error with the safe serializer', () => {
    expect(redactLoggedValue(queryError())).toMatchObject({ message: WITHHELD })
  })
})

describe('driver errors', () => {
  it('a driver cause whose message echoes a bound value is withheld too', () => {
    const { line, entry } = logged('error', queryError(driverError('Error')))

    expect(line).not.toContain('SECRET-NOTE-TEXT')
    const cause = (entry.error as { cause: Record<string, unknown> }).cause
    expect(cause.message).toBe(WITHHELD)
    expect(cause.stack).toMatch(/^Error: Failed query \(statement and parameters withheld\)\n/)
    expect(cause).not.toHaveProperty('detail')
  })

  it('every cause below a failed query is withheld, however deep', () => {
    const inner = new Error(`fetch failed for ${SECRET}`)
    const failure = queryError(new Error('driver wrapper', { cause: inner }))

    const serialized = JSON.stringify(serializeLoggedError(failure))

    expect(serialized).not.toContain('SECRET-NOTE-TEXT')
    expect(serialized).not.toContain('driver wrapper')
  })

  it.each(['NeonDbError', 'DatabaseError'])('a %s on its own is withheld', (name) => {
    const { line, entry } = logged('err', driverError(name))

    expect(line).not.toContain('SECRET-NOTE-TEXT')
    expect(entry.err).toMatchObject({ name, message: WITHHELD })
  })

  it('keeps the safe driver fields: constraint, table, column, severity, code', () => {
    const { entry } = logged('error', queryError(driverError()))

    expect((entry.error as { cause: unknown }).cause).toMatchObject({
      name: 'NeonDbError',
      code: '22P02',
      severity: 'ERROR',
      table: 'day_ratings',
      column: 'user_id',
      constraint: 'day_ratings_user_id_users_id_fk',
    })
  })

  it('keeps an HTTP statusCode', () => {
    const error = Object.assign(new Error('Server error'), { statusCode: 503 })

    expect(serializeLoggedError(error)).toMatchObject({ statusCode: 503 })
  })

  it('drops a safe-named field that holds free text or the wrong type', () => {
    const error = Object.assign(new Error('odd'), {
      table: `day_ratings ${SECRET}`,
      column: { nested: SECRET },
      constraint: 'x'.repeat(64),
      severity: 7,
      statusCode: '503',
    })
    const fractional = Object.assign(new Error('odd'), { statusCode: 503.5 })

    const serialized = serializeLoggedError(error)

    expect(JSON.stringify(serialized)).not.toContain('SECRET-NOTE-TEXT')
    for (const field of ['table', 'column', 'constraint', 'severity', 'statusCode']) {
      expect(serialized).not.toHaveProperty(field)
    }
    expect(serializeLoggedError(fractional)).not.toHaveProperty('statusCode')
  })
})

describe('hardening (#267 review)', () => {
  it('a value whose getter throws still writes one line, the fixed placeholder, no secret', () => {
    const lines: string[] = []
    const logger = pino(
      { level: 'info', serializers: LOG_SERIALIZERS, hooks: LOG_HOOKS },
      { write: (line: string) => lines.push(line) },
    )
    const trap = {
      note: SECRET,
      get boom(): never {
        throw new Error(SECRET)
      },
    }
    const proxy = new Proxy(
      { note: SECRET },
      {
        ownKeys: () => {
          throw new Error(SECRET)
        },
      },
    )

    logger.error({ trap }, 'write failed %s', SECRET)
    logger.error({ userId: 'user-1' }, 'write failed %j', proxy)

    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(line).not.toContain('SECRET-NOTE-TEXT')
      expect((JSON.parse(line) as { msg: string }).msg).toBe(REDACTION_FAILED)
    }
  })

  it('an error from another realm is cleaned like any other', () => {
    const foreign = runInNewContext('Object.assign(new Error(text), { params: [text] })', {
      text: SECRET,
    }) as unknown

    expect(foreign instanceof Error).toBe(false)
    for (const line of [
      loggedCall({ failure: foreign }, 'write failed').line,
      loggedCall(foreign).line,
      loggedCall('write failed: %s', foreign).line,
      loggedCall({ error: new Error('outer', { cause: foreign }) }).line,
    ]) {
      expect(line).not.toContain('SECRET-NOTE-TEXT')
      expect(line).toContain(WITHHELD)
    }
    expect(serializeLoggedError(foreign)).toMatchObject({ name: 'Error', message: WITHHELD })
    expect(errorName(foreign)).toBe('Error')
  })

  it('what toJSON answers is cleaned too, with the same cycle and depth guards', () => {
    const wrapper = { toJSON: () => ({ failure: queryError() }) }
    const selfish: { toJSON?: () => unknown } = {}
    selfish.toJSON = () => selfish

    const { line } = loggedCall({ wrapper }, 'write failed')

    expect(line).not.toContain('SECRET-NOTE-TEXT')
    expect(line).toContain(WITHHELD)
    expect(redactLoggedValue({ selfish })).toEqual({ selfish: '[Circular]' })
  })

  it('a string code that is not one identifier is dropped; real codes stay', () => {
    const freeText = Object.assign(new Error('bad'), { code: `bad ${SECRET}`.slice(0, 40) })

    expect(serializeLoggedError(freeText)).not.toHaveProperty('code')
    for (const code of ['23505', '22P02', 'ECONNRESET', 'ERR_SOCKET_CLOSED', 'ETIMEDOUT']) {
      expect(serializeLoggedError(Object.assign(new Error('x'), { code }))).toMatchObject({ code })
    }
  })
})

describe('the app logger', () => {
  it('serializes both error keys with the safe serializer', async () => {
    const { logger } = await import('./logger')
    const serializers = (logger as unknown as Record<symbol, Record<string, unknown>>)[
      pino.symbols.serializersSym
    ]!

    expect(serializers.error).toBe(serializeLoggedError)
    expect(serializers.err).toBe(serializeLoggedError)
  })

  it('cleans every argument of every call through the log method hook', async () => {
    const { logger } = await import('./logger')
    const hooks = (logger as unknown as Record<symbol, Record<string, unknown>>)[
      pino.symbols.hooksSym
    ]!

    expect(hooks.logMethod).toBe(LOG_HOOKS.logMethod)
  })
})

describe('errorName', () => {
  it('answers the class name of an error and nothing else of it', () => {
    const failure = new DrizzleQueryError(SQL, ['user-1', SECRET], new Error(SECRET))

    expect(errorName(failure)).toBe(failure.name)
    expect(errorName(failure)).not.toContain(SECRET)
    expect(errorName(new TypeError(SECRET))).toBe('TypeError')
  })

  it.each([[SECRET], [{ message: SECRET, name: SECRET }], [null], [undefined]])(
    'answers unknown for a thrown value that is no Error',
    (thrown) => {
      expect(errorName(thrown)).toBe('unknown')
    },
  )
})

describe('an email address in a message', () => {
  const named = (message: string): LoggedError =>
    serializeLoggedError(new Error(message)) as LoggedError

  it('is masked in the message and the stack, and the frames stay', () => {
    const logged = named("Invalid email address: a.person+x@example.co.uk ('b@example.com')")
    expect(logged.message).toBe("Invalid email address: [email] ('[email]')")
    expect(logged.stack).toMatch(/^Error: Invalid email address: \[email\] /)
    expect(logged.stack).toContain('\n    at ')
    expect(JSON.stringify(logged)).not.toContain('example.co')
  })

  it('drops the stack when the message cannot be cut out of it', () => {
    const error = new Error('Changed: a@example.com')
    error.stack = 'Error: No such person: a@example.com\n    at somewhere'
    expect(serializeLoggedError(error)).toEqual({ name: 'Error', message: 'Changed: [email]' })
  })

  it('a package version is no address', () => {
    expect(named('stripe@22 failed').message).toBe('stripe@22 failed')
  })
})
