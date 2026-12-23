import { beforeAll, describe, expect, it, vi } from 'vitest'

// Migration 0063_series_slots (cybond-specs#46) on a real Postgres, applied
// from 0000 by the neon-http migrator like every migration here. It is
// additive: rows written without the new columns read back with no extra slots
// and as slot 0; the slots CHECK refuses anything but a JSON array; taken back
// to before 0063, its statements give the rows already stored those defaults;
// and a re-run, whole or after a partial apply, changes nothing.

vi.mock('server-only', () => ({}))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/migrations'

const STATEMENTS = migrationStatements('0063_series_slots')
const OWNER = '63000000-0000-4000-8000-000000000063'
const CHECK_VIOLATION = '23514'
const START_MINUTES = 420
const DURATION_MIN = 60

/** What 0063 added, one row per object, as Postgres holds it. */
interface AddedObject {
  readonly name: string
  readonly definition: string
}

const ADDED: readonly AddedObject[] = [
  { name: 'event_series.slots', definition: "jsonb not null default '[]'::jsonb" },
  {
    name: 'event_series_slots_array',
    definition: "CHECK ((jsonb_typeof(slots) = 'array'::text))",
  },
  { name: 'events.series_slot', definition: 'smallint not null default 0' },
  {
    name: 'mcp_audit_grant_created_idx',
    definition:
      'CREATE INDEX mcp_audit_grant_created_idx ON public.mcp_audit_log USING btree (grant_id, created_at, id)',
  },
]

/** The Postgres SQLSTATE a write failed with, wherever the driver put it. */
async function sqlStateOf(write: Promise<unknown>): Promise<string | undefined> {
  try {
    await write
  } catch (error) {
    let current: unknown = error
    while (current && typeof current === 'object') {
      const code = (current as { code?: unknown }).code
      if (typeof code === 'string') return code
      current = (current as { cause?: unknown }).cause
    }
    throw error
  }
  return undefined
}

async function addedObjects(): Promise<AddedObject[]> {
  const result = await db.execute(sql`
    SELECT name, definition FROM (
      SELECT table_name || '.' || column_name AS name,
        data_type || CASE is_nullable WHEN 'NO' THEN ' not null' ELSE '' END
          || ' default ' || column_default AS definition
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (table_name, column_name) IN (('event_series', 'slots'), ('events', 'series_slot'))
      UNION ALL
      SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conname = 'event_series_slots_array'
      UNION ALL
      SELECT indexname, indexdef FROM pg_indexes WHERE indexname = 'mcp_audit_grant_created_idx'
    ) added ORDER BY name COLLATE "C"`)
  return result.rows as unknown as AddedObject[]
}

/** A series and one occurrence, written by SQL that names no new column. */
async function writeOldRows(): Promise<{ readonly seriesId: string; readonly eventId: string }> {
  const series = await db.execute<{ id: string }>(sql`
    INSERT INTO event_series (user_id, title, freq, start_minutes, duration_min)
    VALUES (${OWNER}, 'Stretch', 'daily', ${START_MINUTES}, ${DURATION_MIN}) RETURNING id`)
  const seriesId = series.rows[0]!.id
  const event = await db.execute<{ id: string }>(sql`
    INSERT INTO events (user_id, series_id, title) VALUES (${OWNER}, ${seriesId}, 'Stretch')
    RETURNING id`)
  return { seriesId, eventId: event.rows[0]!.id }
}

async function expectDefaults(rows: {
  readonly seriesId: string
  readonly eventId: string
}): Promise<void> {
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, rows.seriesId))
  const [event] = await db.select().from(events).where(eq(events.id, rows.eventId))
  expect(series?.slots).toEqual([])
  expect(event?.seriesSlot).toBe(0)
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'pg-slots@example.test', name: 'Owner' })
})

describe('the migration', () => {
  it('adds the two columns, the CHECK and the audit index', async () => {
    expect(await addedObjects()).toEqual(ADDED)
  })

  it('reads rows written without the new columns as one slot, slot 0', async () => {
    await expectDefaults(await writeOldRows())
  })

  it('stores a slots list and an event slot as given', async () => {
    const { seriesId, eventId } = await writeOldRows()
    const slots = [{ slot: 1, startMinutes: 1200, durationMin: 30, weekdays: [1, 3] }]
    await db.update(eventSeries).set({ slots }).where(eq(eventSeries.id, seriesId))
    await db.update(events).set({ seriesSlot: 1 }).where(eq(events.id, eventId))
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
    const [event] = await db.select().from(events).where(eq(events.id, eventId))
    expect(series?.slots).toEqual(slots)
    expect(event?.seriesSlot).toBe(1)
  })

  it.each(['{}', '1', '"slot"', 'null'])('refuses slots of JSON %s', async (value) => {
    const { seriesId } = await writeOldRows()
    const write = db.execute(
      sql`UPDATE event_series SET slots = ${value}::jsonb WHERE id = ${seriesId}`,
    )
    expect(await sqlStateOf(write)).toBe(CHECK_VIOLATION)
  })
})

describe('run again', () => {
  it('changes nothing on a schema that has it all', async () => {
    await runStatements(STATEMENTS)
    expect(await addedObjects()).toEqual(ADDED)
  })

  // neon-http sends the statements one by one, so a failure can leave any
  // first few applied; the whole file is then sent again.
  it.each(STATEMENTS.map((_, applied) => applied))(
    'completes on stored rows after only its first %i statements applied',
    async (applied) => {
      const rows = await writeOldRows()
      await db.execute(sql`ALTER TABLE event_series DROP COLUMN slots`)
      await db.execute(sql`ALTER TABLE events DROP COLUMN series_slot`)
      await db.execute(sql`DROP INDEX mcp_audit_grant_created_idx`)
      expect(await addedObjects()).toEqual([])

      await runStatements(STATEMENTS.slice(0, applied))
      await runStatements(STATEMENTS)

      expect(await addedObjects()).toEqual(ADDED)
      await expectDefaults(rows)
    },
  )
})
