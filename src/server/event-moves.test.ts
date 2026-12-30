import { describe, expect, it, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/neon-http'
import type { NeonQueryFunction } from '@neondatabase/serverless'
import * as schema from '@/db/schema'
import { everyRowWritable, moveEventRows, type EventMoveDb } from './event-moves'

// A real drizzle instance over a recording client: the test reads the exact
// statement the app sends. tests/e2e/signed-in/event-moves.spec.ts runs the
// same statement against real Postgres.
function recordingDb(rows: unknown[][] = []): {
  readonly db: EventMoveDb
  readonly client: ReturnType<typeof vi.fn>
} {
  const client = vi.fn().mockResolvedValue({ rows, fields: [] })
  const db = drizzle(client as unknown as NeonQueryFunction<boolean, boolean>, { schema })
  return { db, client }
}

const A = '550e8400-e29b-41d4-a716-446655440000'
const B = '550e8400-e29b-41d4-a716-446655440001'
const NOW = new Date('2026-01-05T08:00:00.000Z')
const MOVE_A = { id: A, startAt: '2026-01-06T09:00:00.000Z', endAt: '2026-01-06T10:00:00.000Z' }
const MOVE_B = { id: B, startAt: '2026-01-07T09:00:00.000Z', endAt: '2026-01-07T11:00:00.000Z' }

// The guard every bulk write carries (#247): the count of the caller's
// selected rows (fixed ones left out unless a person confirmed), read under a
// row lock, must be every id, so a row gone or fixed since the action's read
// leaves the whole statement writing nothing.
const GUARD_HEAD = String.raw`\(select count\(\*\) from \(select 1 from "events" as "guard" where "guard"\."user_id" = \$\d+ and "guard"\."id" in \(\$\d+::uuid, \$\d+::uuid\)`
const GUARD_TAIL = String.raw` order by "guard"\."id" for update\) as "locked"\) = \$\d+`
const NOT_FIXED = ' and not "guard"."fixed"'

describe('moveEventRows', () => {
  it('writes every move in ONE update ... from (values ...) statement', async () => {
    const { db, client } = recordingDb()
    await moveEventRows(db, { userId: 'user-123', moves: [MOVE_A, MOVE_B], now: NOW })
    expect(client).toHaveBeenCalledTimes(1)
    const [text] = client.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(/^update "events" set /)
    const row = String.raw`\(\$\d+::uuid, \$\d+::timestamptz, \$\d+::timestamptz\)`
    expect(text).toMatch(
      new RegExp(
        String.raw` from \(values ${row}, ${row}\) as "moves"\("move_id", "move_start", "move_end"\) where `,
      ),
    )
    expect(text).toContain('"start_at" = "moves"."move_start"')
    expect(text).toContain('"end_at" = "moves"."move_end"')
    expect(text).toMatch(/ returning "events"\."id", /)
  })

  it('binds the moves, the time and the session user as parameters, never as text', async () => {
    const { db, client } = recordingDb()
    await moveEventRows(db, { userId: 'user-123', moves: [MOVE_A, MOVE_B], now: NOW })
    const [text, params] = client.mock.calls[0] as [string, unknown[]]
    expect(params).toEqual([
      NOW.toISOString(),
      A,
      MOVE_A.startAt,
      MOVE_A.endAt,
      B,
      MOVE_B.startAt,
      MOVE_B.endAt,
      'user-123',
      'user-123',
      A,
      B,
      2,
    ])
    expect(text).not.toContain('user-123')
    expect(text).not.toContain(A)
  })

  it('scopes the write to the session user and the moved ids', async () => {
    const { db, client } = recordingDb()
    await moveEventRows(db, { userId: 'user-123', moves: [MOVE_A], now: NOW })
    const [text] = client.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(
      / where \("events"\."user_id" = \$\d+ and "events"\."id" = "moves"\."move_id" and /,
    )
  })

  it('re-arms the reminder only for a row whose start moved, compared in the database', async () => {
    const { db, client } = recordingDb()
    await moveEventRows(db, { userId: 'user-123', moves: [MOVE_A], now: NOW })
    const [text] = client.mock.calls[0] as [string, unknown[]]
    expect(text).toContain(
      '"reminder_sent_at" = case when "events"."start_at" is distinct from "moves"."move_start" then null else "events"."reminder_sent_at" end',
    )
  })

  it('remembers where a session of a series began, once, when its start moves', async () => {
    const { db, client } = recordingDb()
    await moveEventRows(db, { userId: 'user-123', moves: [MOVE_A], now: NOW })
    const [text] = client.mock.calls[0] as [string, unknown[]]
    expect(text).toContain(
      '"moved_from_at" = case when "events"."series_id" is not null and "events"."start_at" is distinct from "moves"."move_start" then coalesce("events"."moved_from_at", "events"."start_at") else "events"."moved_from_at" end',
    )
  })

  it('writes nothing unless every moved id is still the user’s and unfixed (#247)', async () => {
    const { db, client } = recordingDb()
    await moveEventRows(db, { userId: 'user-123', moves: [MOVE_A, MOVE_B], now: NOW })
    const [text, params] = client.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(
      new RegExp(
        String.raw`"moves"\."move_id" and ${GUARD_HEAD}${NOT_FIXED}${GUARD_TAIL}\) returning `,
      ),
    )
    expect(params.slice(-4)).toEqual(['user-123', A, B, 2])
  })

  it('lets a confirmed move (allowFixed) count fixed rows (#247)', async () => {
    const { db, client } = recordingDb()
    await moveEventRows(db, { userId: 'user-123', moves: [MOVE_A], now: NOW, allowFixed: true })
    const [text] = client.mock.calls[0] as [string, unknown[]]
    expect(text).toContain('for update')
    expect(text).not.toContain(NOT_FIXED)
  })

  // The time a drag was made against is held by the same count, so it is checked
  // on the row as locked, not only by the read in front of the write.
  it('counts a move that names the time it saw only while its row still reads so', async () => {
    const { db, client } = recordingDb()
    const timeSeen = { startAt: MOVE_A.startAt, endAt: null, allDay: false }
    await moveEventRows(db, {
      userId: 'user-123',
      moves: [{ ...MOVE_A, timeSeen }, MOVE_B],
      now: NOW,
    })
    const [text, params] = client.mock.calls[0] as [string, unknown[]]
    const instant = (column: string): string =>
      String.raw`date_trunc\('milliseconds', "guard"\."${column}"\) is not distinct from \$\d+::timestamptz`
    expect(text).toMatch(
      new RegExp(
        String.raw`${NOT_FIXED} and \("guard"\."id" <> \$\d+::uuid or \(${instant('start_at')} and ${instant('end_at')} and "guard"\."all_day" = \$\d+\)\) order by `,
      ),
    )
    expect(params.slice(-8)).toEqual(['user-123', A, B, A, MOVE_A.startAt, null, false, 2])
  })

  it('returns the updated rows', async () => {
    const { db } = recordingDb()
    expect(await moveEventRows(db, { userId: 'user-123', moves: [MOVE_A], now: NOW })).toEqual([])
  })
})

describe('everyRowWritable (#247)', () => {
  it('counts the caller’s unfixed rows among the ids, locked, against the id count', async () => {
    const { db, client } = recordingDb()
    await db.delete(schema.events).where(everyRowWritable({ userId: 'user-123', ids: [A, B] }))
    const [text, params] = client.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(new RegExp(`${GUARD_HEAD}${NOT_FIXED}${GUARD_TAIL}`))
    expect(params).toEqual(['user-123', A, B, 2])
  })

  it('counts fixed rows too once a person confirmed them (allowFixed)', async () => {
    const { db, client } = recordingDb()
    await db
      .delete(schema.events)
      .where(everyRowWritable({ userId: 'user-123', ids: [A, B], allowFixed: true }))
    const [text] = client.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(new RegExp(`${GUARD_HEAD}${GUARD_TAIL}`))
    expect(text).not.toContain(NOT_FIXED)
  })
})
