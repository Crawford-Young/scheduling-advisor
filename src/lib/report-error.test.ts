import { inspect } from 'node:util'
import { runInNewContext } from 'node:vm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REDACTION_FAILED } from './log-error'
import { reportError, reportMessage } from './report-error'

const SECRET = 'SECRET-NOTE-TEXT a private thought'
const SQL = 'insert into "day_ratings" ("user_id", "note") values ($1, $2)'
const WITHHELD = 'Failed query (statement and parameters withheld)'

/** What reportError handed to console.error, and how Node prints it to stderr. */
function reported(value: unknown): { readonly arg: unknown; readonly printed: string } {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
  reportError(value)
  expect(spy).toHaveBeenCalledTimes(1)
  const arg: unknown = spy.mock.calls[0]![0]
  return { arg, printed: inspect(arg, { depth: null }) }
}

describe('report-error', () => {
  afterEach(() => vi.restoreAllMocks())

  it('reportError writes an Error with the same name, message and stack', () => {
    const error = new TypeError('boom')

    const { arg } = reported(error)

    expect(arg).toBeInstanceOf(Error)
    expect(arg).toMatchObject({ name: 'TypeError', message: 'boom', stack: error.stack })
  })

  it('a failed query is reported without its statement or bound values', () => {
    const failure = new DrizzleQueryError(SQL, ['user-1', SECRET], new Error(`bad "${SECRET}"`))

    const { arg, printed } = reported(failure)

    expect(printed).not.toContain('SECRET-NOTE-TEXT')
    expect(printed).not.toContain('insert into')
    expect(printed).toContain(WITHHELD)
    // The frames survive, so Error Reporting still groups it by its call site.
    expect((arg as Error).stack).toMatch(/\n\s+at /)
    expect((arg as Error).cause).toMatchObject({ message: WITHHELD })
  })

  it('a failed query wrapped as a cause is cleaned, and the safe fields stay', () => {
    const driver = Object.assign(new Error(`invalid input syntax for type uuid: "${SECRET}"`), {
      code: '22P02',
      constraint: 'day_ratings_pkey',
      detail: `Key (note)=(${SECRET})`,
    })
    const outer = new Error('save failed', {
      cause: new DrizzleQueryError(SQL, [SECRET], driver),
    })

    const { printed } = reported(outer)

    expect(printed).not.toContain('SECRET-NOTE-TEXT')
    expect(printed).toContain('save failed')
    expect(printed).toContain("code: '22P02'")
    expect(printed).toContain("constraint: 'day_ratings_pkey'")
  })

  it('an error whose stack was dropped is reported by its name and message', () => {
    const failure = new DrizzleQueryError(SQL, [SECRET])
    failure.stack = `Error: something else\n    at ${SECRET}`

    const { arg, printed } = reported(failure)

    expect(printed).not.toContain('SECRET-NOTE-TEXT')
    expect((arg as Error).stack).toBe(`Error: ${WITHHELD}`)
  })

  it('a string is reported as it is', () => {
    expect(reported('BrowserError: boom').arg).toBe('BrowserError: boom')
  })

  it('an object holding a failed query is reported cleaned', () => {
    const { printed } = reported({ failure: new DrizzleQueryError(SQL, [SECRET]) })

    expect(printed).not.toContain('SECRET-NOTE-TEXT')
    expect(printed).toContain(WITHHELD)
  })

  it('an error from another realm is rebuilt from the allowlist too', () => {
    const foreign = runInNewContext('Object.assign(new Error(text), { params: [text] })', {
      text: SECRET,
    }) as unknown

    const { arg, printed } = reported(foreign)

    expect(arg).toBeInstanceOf(Error)
    expect(printed).not.toContain('SECRET-NOTE-TEXT')
    expect(printed).toContain(WITHHELD)
  })

  it('a value that cannot be read is reported as the fixed placeholder, never raw', () => {
    const trap = {
      note: SECRET,
      get boom(): never {
        throw new Error(SECRET)
      },
    }

    const { arg, printed } = reported({ trap })

    expect(arg).toBe(REDACTION_FAILED)
    expect(printed).not.toContain('SECRET-NOTE-TEXT')
  })

  it('reportMessage writes the message as a warning', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    reportMessage('corrupt prefs')
    expect(spy).toHaveBeenCalledWith('corrupt prefs')
  })
})
