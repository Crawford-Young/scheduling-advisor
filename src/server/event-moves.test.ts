import { describe, expect, it, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/neon-http'
import type { NeonQueryFunction } from '@neondatabase/serverless'
import * as schema from '@/db/schema'
import { moveEventRows, type EventMoveDb } from './event-moves'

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
    ])
    expect(text).not.toContain('user-123')
    expect(text).not.toContain(A)
  })

  it('scopes the write to the session user and the moved ids', async () => {
    const { db, client } = recordingDb()
    await moveEventRows(db, { userId: 'user-123', moves: [MOVE_A], now: NOW })
    const [text] = client.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(
      / where \("events"\."user_id" = \$\d+ and "events"\."id" = "moves"\."move_id"\) returning /,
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

  it('returns the updated rows', async () => {
    const { db } = recordingDb()
    expect(await moveEventRows(db, { userId: 'user-123', moves: [MOVE_A], now: NOW })).toEqual([])
  })
})
