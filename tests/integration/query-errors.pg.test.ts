import { beforeAll, describe, expect, it, vi } from 'vitest'

// A failed statement against a real Postgres (src/db/query-errors.ts): the
// app's own `@/db` client rethrows it with its SQL text and SQLSTATE but
// none of its bound values, though Postgres itself echoes them (a bad uuid in
// the message, the whole key in a unique violation's detail).

vi.mock('server-only', () => ({}))

import { inspect } from 'node:util'
import { eq, sql } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { db } from '@/db'
import { events, users } from '@/db/schema'
import { isUniqueViolation, sqlStateOf, unwrapQueryError } from '@/lib/db-errors'
import { resetDatabase } from '../e2e/support/database'

const SENTINEL = 'sentinel-5d1e-do-not-print'
const SENTINEL_EMAIL = `${SENTINEL}@example.com`
const OWNER = '5d000000-0000-4000-8000-00000000005d'

async function failure(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    return error as Error
  }
  throw new Error('expected the statement to fail')
}

/** Every text the error can print or hand on, its cause chain included. */
function printed(error: Error): string {
  const chain: unknown[] = []
  for (let link: unknown = error; link instanceof Error; link = link.cause) chain.push(link)
  return [
    String(error),
    inspect(error, { depth: Infinity, showHidden: true }),
    ...chain.map((link) => JSON.stringify(Object.getOwnPropertyDescriptors(link))),
  ].join('\n')
}

function expectRedacted(error: Error, statementStart: string): void {
  expect(error).toBeInstanceOf(DrizzleQueryError)
  expect(error.message.startsWith(`Failed query: ${statementStart}`)).toBe(true)
  expect('params' in error).toBe(false)
  expect(printed(error)).not.toContain(SENTINEL)
}

describe('a failed statement on Postgres', () => {
  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values({ id: OWNER, email: SENTINEL_EMAIL })
  })

  it('keeps the unique violation readable and withholds the key Postgres echoes', async () => {
    const error = await failure(() =>
      db.insert(users).values({ id: `${SENTINEL}-id`, email: SENTINEL_EMAIL }),
    )
    expectRedacted(error, 'insert into "users"')
    expect(isUniqueViolation(error)).toBe(true)
    expect(sqlStateOf(unwrapQueryError(error))).toBe('23505')
    expect(error.cause).toMatchObject({ constraint: 'users_email_unique', table: 'users' })
  })

  it('withholds a bad uuid Postgres echoes in its message', async () => {
    const error = await failure(() => db.select().from(events).where(eq(events.id, SENTINEL)))
    expectRedacted(error, 'select ')
    expect(error.cause).toMatchObject({
      code: '22P02',
      message: 'invalid input syntax for type uuid: "[withheld]"',
    })
  })

  it('keeps the words of an unknown time zone, not the zone', async () => {
    const error = await failure(() => db.execute(sql`select now() at time zone ${SENTINEL}`))
    expectRedacted(error, 'select now() at time zone $1')
    expect(error.cause).toMatchObject({ code: '22023' })
    expect((error.cause as Error).message).toMatch(/time zone .* not recognized/)
  })

  it('withholds the values of a batch whose statement fails', async () => {
    const error = await failure(() =>
      db.batch([
        db.select().from(users).where(eq(users.id, OWNER)),
        db.insert(users).values({ id: `${SENTINEL}-batch`, email: SENTINEL_EMAIL }),
      ]),
    )
    expectRedacted(error, 'select ')
    expect(isUniqueViolation(error)).toBe(true)
  })
})
