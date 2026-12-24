import { beforeAll, describe, expect, it, vi } from 'vitest'

// Migration 0064_push_reminder_indexes (cybond-specs#5) on a real Postgres,
// applied from 0000 by the neon-http migrator like every migration here: the
// two indexes as Postgres holds them, and a re-run, whole or after a partial
// apply, that ends in the same two.

vi.mock('server-only', () => ({}))

import { sql } from 'drizzle-orm'
import { db } from '@/db'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/migrations'

const STATEMENTS = migrationStatements('0064_push_reminder_indexes')

const INDEXES: readonly string[] = [
  'CREATE INDEX events_push_due_idx ON public.events USING btree (start_at) WHERE ((NOT all_day) AND (remind_minutes_before IS NOT NULL))',
  'CREATE INDEX push_subscriptions_user_id_idx ON public.push_subscriptions USING btree (user_id)',
]

async function storedIndexes(): Promise<string[]> {
  const result = await db.execute<{ indexdef: string }>(sql`
    SELECT indexdef FROM pg_indexes
    WHERE indexname IN ('events_push_due_idx', 'push_subscriptions_user_id_idx')
    ORDER BY indexname COLLATE "C"`)
  return result.rows.map((row) => row.indexdef)
}

beforeAll(async () => {
  await resetDatabase()
})

describe('migration 0064', () => {
  it('adds the two indexes', async () => {
    expect(await storedIndexes()).toEqual(INDEXES)
  })

  it('changes nothing on a schema that has both', async () => {
    await runStatements(STATEMENTS)
    expect(await storedIndexes()).toEqual(INDEXES)
  })

  // neon-http sends the statements one by one, so a failure can leave only the
  // first applied; the whole file is then sent again.
  it.each(STATEMENTS.map((_, applied) => applied))(
    'completes after only its first %i statements applied',
    async (applied) => {
      await db.execute(sql`DROP INDEX events_push_due_idx`)
      await db.execute(sql`DROP INDEX push_subscriptions_user_id_idx`)
      expect(await storedIndexes()).toEqual([])

      await runStatements(STATEMENTS.slice(0, applied))
      await runStatements(STATEMENTS)

      expect(await storedIndexes()).toEqual(INDEXES)
    },
  )
})
