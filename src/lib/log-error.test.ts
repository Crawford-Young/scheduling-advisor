import pino from 'pino'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { describe, expect, it } from 'vitest'
import { LOG_SERIALIZERS, MAX_CAUSE_DEPTH, errorName, serializeLoggedError } from './log-error'

// A failed query must never put a bound value (a day note, a token, an email)
// into a log line. These run a REAL pino instance writing to a stream, with the
// serializers the app's logger uses, and read the line it wrote.

const SECRET = 'SECRET-NOTE-TEXT a private thought'
const SQL = 'insert into "day_ratings" ("user_id", "note") values ($1, $2)'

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
      expect(error.cause).toMatchObject({ name: 'Error', message: 'db down' })
      expect((error.cause as { stack: string }).stack).toContain('db down')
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

describe('the app logger', () => {
  it('serializes both error keys with the safe serializer', async () => {
    const { logger } = await import('./logger')
    const serializers = (logger as unknown as Record<symbol, Record<string, unknown>>)[
      pino.symbols.serializersSym
    ]!

    expect(serializers.error).toBe(serializeLoggedError)
    expect(serializers.err).toBe(serializeLoggedError)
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
