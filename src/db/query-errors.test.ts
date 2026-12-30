// @vitest-environment node
import { inspect } from 'node:util'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { neon, neonConfig } from '@neondatabase/serverless'
import { eq, sql } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { drizzle, type NeonHttpSession } from 'drizzle-orm/neon-http'
import { pgTable, text, uuid } from 'drizzle-orm/pg-core'
import * as appSchema from '@/db/schema'
import { isUniqueViolation, sqlStateOf, unwrapQueryError } from '@/lib/db-errors'
import { writeGoalEdit } from '@/server/goal-writes'
import {
  DatabaseDriverError,
  DatabaseQueryError,
  redactQueryErrors,
  WITHHELD,
} from './query-errors'

// A failed statement goes through the real Neon HTTP client and the real
// drizzle session; only the network is replaced, by a fetch answering the
// way Neon's SQL endpoint answers a Postgres error (HTTP 400, the error's
// fields as JSON). Postgres echoes a bad value in its message and the row in
// its detail, so the fake echoes the first bound value into every free-text
// field it has.

const SENTINEL = 'sentinel-7f3a-do-not-print'
const OTHER_SENTINEL = 'second-sentinel-91c2'

const notes = pgTable('notes', {
  id: uuid('id').primaryKey().defaultRandom(),
  title: text('title').notNull(),
})

interface SentStatement {
  readonly query: string
  readonly params: readonly unknown[]
}

type SentBody = SentStatement | { readonly queries: readonly SentStatement[] }

interface PgErrorFields {
  readonly message: string
  readonly code?: string
  readonly constraint?: string
  readonly table?: string
  readonly column?: string
  readonly schema?: string
  readonly severity?: string
  readonly dataType?: string
  readonly detail?: string
  readonly hint?: string
  readonly where?: string
  readonly internalQuery?: string
}

const BAD_REQUEST = 400
const SERVER_ERROR = 500

function firstParam(body: SentBody): string {
  const statements = 'queries' in body ? body.queries : [body]
  return String(statements.flatMap((statement) => statement.params)[0])
}

/** A unique violation on `notes.title` that echoes the first bound value everywhere it can. */
function uniqueViolation(body: SentBody): PgErrorFields {
  const value = firstParam(body)
  return {
    message: `invalid input syntax for type uuid: "${value}"`,
    code: '23505',
    constraint: 'notes_title_key',
    table: 'notes',
    column: 'title',
    schema: 'public',
    severity: 'ERROR',
    dataType: 'text',
    detail: `Key (title)=(${value}) already exists.`,
    hint: `Try a value other than ${value}.`,
    where: `SQL function "check" statement 1: ${value}`,
    internalQuery: `select '${value}'`,
  }
}

let reply: (body: SentBody) => { readonly status: number; readonly body: string }

function answerWith(fields: (body: SentBody) => PgErrorFields): void {
  reply = (body) => ({ status: BAD_REQUEST, body: JSON.stringify(fields(body)) })
}

beforeEach(() => {
  answerWith(uniqueViolation)
  neonConfig.fetchFunction = async (_url: string, init: { readonly body: string }) => {
    const answer = reply(JSON.parse(init.body) as SentBody)
    return new Response(answer.body, {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    })
  }
})

afterEach(() => {
  neonConfig.fetchFunction = undefined
})

beforeAll(() => {
  redactQueryErrors()
})

function testDb() {
  return drizzle(neon('postgresql://app:pw@db.example.invalid/app'), { schema: { notes } })
}

async function failure(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    return error as Error
  }
  throw new Error('expected the query to fail')
}

/** Every text an error can print or hand on: its own fields, its cause chain, String() and inspect. */
function printedForms(error: unknown, depth = 0): string[] {
  if (typeof error !== 'object' || error === null) return [String(error)]
  const own = Object.getOwnPropertyNames(error).map((key) => {
    const value: unknown = (error as Record<string, unknown>)[key]
    return typeof value === 'object' && value !== null && depth < 5
      ? printedForms(value, depth + 1).join('\n')
      : `${key}=${String(value)}`
  })
  return [
    String(error),
    inspect(error, { depth: Infinity, showHidden: true }),
    JSON.stringify(error),
    ...own,
  ]
}

function expectNothingOf(error: Error, ...values: readonly string[]): void {
  const printed = printedForms(error).join('\n')
  for (const value of values) expect(printed).not.toContain(value)
}

/** The SQL text survives, the bound values do not, and drizzle's shape is kept. */
function expectRedactedQueryError(error: Error, statementStart: string): void {
  expect(error).toBeInstanceOf(DrizzleQueryError)
  expect(error.message.startsWith(`Failed query: ${statementStart}`)).toBe(true)
  expect(error.message).not.toContain('params')
  expect('params' in error).toBe(false)
  expect((error as DrizzleQueryError).query.startsWith(statementStart)).toBe(true)
  expectNothingOf(error, SENTINEL, OTHER_SENTINEL)
}

describe('redactQueryErrors: a failed statement keeps its SQL text and loses its bound values', () => {
  it('on an insert without returning (the raw execute path)', async () => {
    const error = await failure(() => testDb().insert(notes).values({ title: SENTINEL }))
    expectRedactedQueryError(error, 'insert into "notes"')
  })

  it('on an insert with returning (the mapped execute path)', async () => {
    const error = await failure(() =>
      testDb().insert(notes).values({ title: SENTINEL }).returning({ id: notes.id }),
    )
    expectRedactedQueryError(error, 'insert into "notes"')
  })

  it('on a select', async () => {
    const error = await failure(() =>
      testDb().select().from(notes).where(eq(notes.title, SENTINEL)),
    )
    expectRedactedQueryError(error, 'select "id", "title" from "notes"')
  })

  it('on a relational query', async () => {
    const error = await failure(() =>
      testDb().query.notes.findFirst({ where: eq(notes.title, SENTINEL) }),
    )
    expectRedactedQueryError(error, 'select "id", "title" from "notes"')
  })

  it('on a raw sql statement', async () => {
    const error = await failure(() => testDb().execute(sql`select ${SENTINEL}, ${OTHER_SENTINEL}`))
    expectRedactedQueryError(error, 'select $1, $2')
  })

  it('on a batch, naming every statement of it', async () => {
    const db = testDb()
    const error = await failure(() =>
      db.batch([
        db.insert(notes).values({ title: SENTINEL }),
        db.select().from(notes).where(eq(notes.title, OTHER_SENTINEL)),
      ]),
    )
    expectRedactedQueryError(error, 'insert into "notes"')
    expect(error.message).toContain('select "id", "title" from "notes"')
  })

  it('on the session’s all, prepared values, query and queryObjects', async () => {
    const db = testDb()
    const session = db._.session as unknown as NeonHttpSession<
      Record<string, unknown>,
      Record<string, never>
    >
    const prepared = db.select().from(notes).where(eq(notes.title, SENTINEL)).prepare('values')
    const values = prepared as unknown as { values(placeholders: object): Promise<unknown> }
    const runs: readonly (readonly [() => Promise<unknown>, string])[] = [
      [() => session.all(sql`select ${SENTINEL}`), 'select $1'],
      [() => values.values({}), 'select "id", "title" from "notes"'],
      [() => session.query('select $1 as raw', [SENTINEL]), 'select $1 as raw'],
      [() => session.queryObjects('select $1 as objects', [SENTINEL]), 'select $1 as objects'],
    ]
    for (const [run, statementStart] of runs) {
      expectRedactedQueryError(await failure(run), statementStart)
    }
  })

  it('withholds a value echoed outside quotes, as a non-400 answer’s body is', async () => {
    reply = (body) => ({ status: SERVER_ERROR, body: `upstream failed near ${firstParam(body)}` })
    const error = await failure(() => testDb().insert(notes).values({ title: SENTINEL }))
    expectRedactedQueryError(error, 'insert into "notes"')
    expect((error.cause as Error).message).toBe(
      'Server error (HTTP status 500): upstream failed near [withheld]',
    )
  })

  it('withholds every part of two echoes that overlap, and each of two apart', async () => {
    const tail = 'do-not-print-tail-91c2'
    reply = () => ({
      status: SERVER_ERROR,
      body: `near sentinel-7f3a-${tail}, then ${OTHER_SENTINEL} and ${SENTINEL}`,
    })
    const error = await failure(() =>
      testDb().execute(sql`select ${SENTINEL}, ${tail}, ${OTHER_SENTINEL}`),
    )
    expectNothingOf(error, tail)
    expect((error.cause as Error).message).toBe(
      'Server error (HTTP status 500): near [withheld], then [withheld] and [withheld]',
    )
  })

  it('withholds a value holding quotes, and a quoted part Postgres reworded', async () => {
    const quoted = `say "${SENTINEL}" twice`
    answerWith(() => ({
      message: `invalid input syntax for type uuid: "${quoted}" (was "${OTHER_SENTINEL}")`,
      code: '22P02',
    }))
    const error = await failure(() => testDb().insert(notes).values({ title: quoted }))
    expectRedactedQueryError(error, 'insert into "notes"')
    expect((error.cause as Error).message).toBe(
      'invalid input syntax for type uuid: "[withheld]" (was "[withheld]")',
    )
  })

  it('redacts a client that throws something other than an Error', async () => {
    const client = { query: () => Promise.reject(`refused near ${SENTINEL}`) }
    const db = drizzle({ client: client as unknown as ReturnType<typeof neon> })
    const error = await failure(() => db.execute(sql`select ${SENTINEL}`))
    expectRedactedQueryError(error, 'select $1')
    expect(error.cause).toMatchObject({ name: 'Error', message: 'refused near [withheld]' })
  })

  it('withholds the whole driver message when its quotes do not pair up', async () => {
    answerWith(() => ({ message: `malformed array literal: "${OTHER_SENTINEL}`, code: '22P02' }))
    const error = await failure(() => testDb().insert(notes).values({ title: SENTINEL }))
    expectRedactedQueryError(error, 'insert into "notes"')
    expect((error.cause as Error).message).toBe('[withheld]')
  })

  it('wraps a failure once however many times it is installed', async () => {
    redactQueryErrors()
    const error = await failure(() => testDb().insert(notes).values({ title: SENTINEL }))
    expectRedactedQueryError(error, 'insert into "notes"')
    expect(error.cause).toMatchObject({ name: 'NeonDbError', code: '23505' })
  })
})

describe('redactQueryErrors keeps what the app reads off a failed statement', () => {
  it('keeps the SQLSTATE, the constraint and the driver’s identifiers on the cause', async () => {
    const error = await failure(() => testDb().insert(notes).values({ title: SENTINEL }))
    expect(error.cause).toMatchObject({
      name: 'NeonDbError',
      code: '23505',
      constraint: 'notes_title_key',
      table: 'notes',
      column: 'title',
      schema: 'public',
      severity: 'ERROR',
      dataType: 'text',
    })
    expect((error.cause as Error).cause).toBeUndefined()
  })

  it('is still read as a unique violation, and its SQLSTATE through unwrapQueryError', async () => {
    const error = await failure(() => testDb().insert(notes).values({ title: SENTINEL }))
    expect(isUniqueViolation(error)).toBe(true)
    expect(sqlStateOf(unwrapQueryError(error))).toBe('23505')
  })

  it('keeps a quoted name the SQL text holds or the driver names, and withholds the rest', async () => {
    answerWith(() => ({
      message: `new row for relation "notes" violates check constraint "notes_title_check" ("${OTHER_SENTINEL}")`,
      code: '23514',
      constraint: 'notes_title_check',
    }))
    const error = await failure(() => testDb().insert(notes).values({ title: SENTINEL }))
    expect((error.cause as Error).message).toBe(
      'new row for relation "notes" violates check constraint "notes_title_check" ("[withheld]")',
    )
    expectNothingOf(error, OTHER_SENTINEL)
  })

  it('keeps a name the driver gives whole when a bound value is part of it', async () => {
    answerWith(() => ({
      message: 'new row for relation "notes" violates check constraint "notes_title_check"',
      code: '23514',
      constraint: 'notes_title_check',
    }))
    const error = await failure(() => testDb().insert(notes).values({ title: 'title' }))
    expect((error.cause as Error).message).toBe(
      'new row for relation "notes" violates check constraint "notes_title_check"',
    )
  })

  it('keeps the words of an unknown time zone without the zone', async () => {
    answerWith((body) => ({
      message: `time zone "${firstParam(body)}" not recognized`,
      code: '22023',
    }))
    const error = await failure(() => testDb().execute(sql`select now() at time zone ${SENTINEL}`))
    expect(error.cause).toMatchObject({ code: '22023' })
    expect((error.cause as Error).message).toMatch(/time zone .* not recognized/)
    expectNothingOf(error, SENTINEL)
  })

  it('lets writeGoalEdit still tell its archived-goal guard from any other failure', async () => {
    const db = drizzle(neon('postgresql://app:pw@db.example.invalid/app'), { schema: appSchema })
    const plan = {
      userId: 'user-1',
      goalId: '00000000-0000-4000-8000-000000000001',
      goal: { title: SENTINEL },
      measures: [],
      edited: [],
      added: [],
      removed: [],
      asRead: '2026-01-01 00:00:00+00',
      now: new Date('2026-01-01T00:00:00Z'),
    }
    answerWith(() => ({
      message: 'invalid input syntax for type integer: "goal_not_editable"',
      code: '22P02',
    }))
    await expect(writeGoalEdit(db, plan)).resolves.toBe(false)

    answerWith(() => ({
      message: `invalid input syntax for type integer: "${SENTINEL}"`,
      code: '22P02',
    }))
    const error = await failure(() => writeGoalEdit(db, plan))
    expectNothingOf(error, SENTINEL)
  })
})

describe('redactQueryErrors keeps what the SQL text itself writes', () => {
  it('keeps a quoted literal of the SQL text whole when a bound value is part of it', async () => {
    const db = drizzle(neon('postgresql://app:pw@db.example.invalid/app'), { schema: appSchema })
    const plan = (title: string) => ({
      userId: 'user-1',
      goalId: '00000000-0000-4000-8000-000000000001',
      goal: { title },
      measures: [],
      edited: [],
      added: [],
      removed: [],
      asRead: '2026-01-01 00:00:00+00',
      now: new Date('2026-01-01T00:00:00Z'),
    })
    answerWith(() => ({
      message: 'invalid input syntax for type integer: "goal_not_editable"',
      code: '22P02',
    }))
    await expect(writeGoalEdit(db, plan('goal'))).resolves.toBe(false)
    await expect(writeGoalEdit(db, plan('not_editable'))).resolves.toBe(false)
  })

  it('withholds a bound value that writes quoted literals of the SQL text around its own text', async () => {
    const crafted = `goal_not_editable" ${SENTINEL} "goal_not_editable`
    const error = await failure(() =>
      testDb().execute(sql`select (case when ${crafted} = '' then 'goal_not_editable' end)::int`),
    )
    expectRedactedQueryError(error, 'select (case when $1')
    expect((error.cause as Error).message).toBe('invalid input syntax for type uuid: "[withheld]"')
  })
})

describe('redactQueryErrors on errors it has already redacted or did not build', () => {
  it('passes a DatabaseQueryError through a second guarded method unchanged', async () => {
    const inner = new DatabaseQueryError(
      'insert into "notes"',
      new DatabaseDriverError('NeonDbError', 'duplicate key', { code: '23505' }),
    )
    const client = { query: () => Promise.reject(inner) }
    const db = drizzle({ client: client as unknown as ReturnType<typeof neon> })
    const session = db._.session as unknown as NeonHttpSession<
      Record<string, unknown>,
      Record<string, never>
    >
    const error = await failure(() => session.query('select $1', [SENTINEL]))
    expect(error).toBe(inner)
    expect(isUniqueViolation(error)).toBe(true)
  })

  it('withholds a batch whose statements could not be built, and the builder’s message', async () => {
    const unbuildable = {
      _prepare: () => {
        throw new Error(`cannot build ${SENTINEL}`)
      },
    }
    const db = testDb()
    const error = await failure(() =>
      db.batch([unbuildable] as unknown as Parameters<typeof db.batch>[0]),
    )
    expect(error).toBeInstanceOf(DatabaseQueryError)
    expect(error.message).toBe(`Failed query: ${WITHHELD}`)
    expect(error.cause).toMatchObject({ name: 'Error', message: WITHHELD })
    expectNothingOf(error, SENTINEL)
  })
})

/** Rejects with `error`, from a frame its stack names. */
async function rejectFromNamedFrame(error: () => Error): Promise<never> {
  throw error()
}

describe('redactQueryErrors keeps where a failure was thrown', () => {
  function clientDb(error: () => Error) {
    const client = { query: () => rejectFromNamedFrame(error) }
    return drizzle({ client: client as unknown as ReturnType<typeof neon> })
  }

  it('gives the cause the stack frames of the error it stands for, under its cleaned message', async () => {
    const error = await failure(() =>
      clientDb(() => new Error(`refused near ${SENTINEL}`)).execute(sql`select ${SENTINEL}`),
    )
    expectRedactedQueryError(error, 'select $1')
    const stack = String((error.cause as Error).stack)
    expect(stack.startsWith(`Error: refused near ${WITHHELD}\n    at `)).toBe(true)
    expect(stack).toContain('rejectFromNamedFrame')
  })

  it('keeps the frames of an error with no message', async () => {
    const error = await failure(() => clientDb(() => new Error()).execute(sql`select 1`))
    const stack = String((error.cause as Error).stack)
    expect(stack.startsWith('Error: \n    at ')).toBe(true)
    expect(stack).toContain('rejectFromNamedFrame')
  })

  it('keeps the frames of a stack whose header is the bare name', async () => {
    const bare = (): Error =>
      Object.assign(new Error(), { stack: 'Error\n    at bareFrame (file.js:1:1)\nnot a frame' })
    const error = await failure(() => clientDb(bare).execute(sql`select 1`))
    expect((error.cause as Error).stack).toBe('Error: \n    at bareFrame (file.js:1:1)')
  })

  it('keeps no frame of a stack whose first lines are not its message, or of no stack', async () => {
    const reworded = (): Error => {
      const error = new Error(`near ${SENTINEL}\n    at fake (${OTHER_SENTINEL})`)
      void error.stack
      error.message = 'reworded'
      return error
    }
    const stackless = (): Error => Object.assign(new Error('no stack'), { stack: undefined })
    for (const thrown of [reworded, stackless]) {
      const error = await failure(() => clientDb(thrown).execute(sql`select ${SENTINEL}`))
      expectRedactedQueryError(error, 'select $1')
      expect(String((error.cause as Error).stack)).not.toContain('rejectFromNamedFrame')
      expect(String((error.cause as Error).stack)).toContain('at redacted')
    }
  })
})

describe('redactQueryErrors refuses a driver it cannot patch', () => {
  afterEach(() => {
    vi.doUnmock('drizzle-orm/neon-http')
    vi.resetModules()
  })

  it('throws at install when a method it replaces is not a function, and replaces none', async () => {
    const batch = async (): Promise<unknown> => []
    class NeonHttpSession {}
    class NeonHttpPreparedQuery {}
    Object.assign(NeonHttpSession.prototype, { batch, query: batch })
    Object.assign(NeonHttpPreparedQuery.prototype, { execute: batch, all: batch, values: batch })
    vi.resetModules()
    vi.doMock('drizzle-orm/neon-http', () => ({ NeonHttpSession, NeonHttpPreparedQuery }))
    const fresh = await import('./query-errors')
    expect(() => fresh.redactQueryErrors()).toThrow(/NeonHttpSession\.queryObjects/)
    expect((NeonHttpSession.prototype as { batch: unknown }).batch).toBe(batch)
    expect((NeonHttpPreparedQuery.prototype as { execute: unknown }).execute).toBe(batch)
    expect(() => fresh.redactQueryErrors()).toThrow(/NeonHttpSession\.queryObjects/)
  })
})
