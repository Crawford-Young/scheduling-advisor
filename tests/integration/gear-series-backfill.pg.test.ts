import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

// Migration 0052's backfill (#758) on a real Postgres: every existing gear item
// whose old group names one of its OWNER's series (case and outer whitespace
// ignored) is filed under that series, which is marked as using gear. The
// block is read from the migration file itself; 0053 repeats it verbatim
// (gear-activity-other.pg.test.ts holds that). It runs here on a schema the
// migrator has already taken past 0052, exactly as a re-run would meet it.
// The seed and the reads are shared: tests/integration/support/gear-backfill.ts.

vi.mock('server-only', () => ({}))

import { sql } from 'drizzle-orm'
import { db } from '@/db'
import { userGear } from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'
import { restoreActivityGroup } from './support/gear-activity-group'
import {
  GEAR,
  MAPPED_SERIES,
  ROBIN,
  ROBIN_PADDED_WORKOUT,
  allGear,
  allSeries,
  byName,
  gearRows,
  seedGear,
  seriesRows,
} from './support/gear-backfill'
import { migrationStatements, runStatements } from './support/migrations'

/** The hand-appended DO block: the migration's last statement. */
const BACKFILL = migrationStatements('0052_user_gear_series').at(-1)!

async function runBackfill(): Promise<void> {
  await runStatements([BACKFILL])
}

beforeAll(async () => {
  await resetDatabase()
  // Back to before 0061, which dropped the old group column this migration reads.
  await restoreActivityGroup()
})

beforeEach(async () => {
  await seedGear()
})

it('reads one DO block from the migration, with no statement breakpoint inside', () => {
  expect(BACKFILL).toMatch(/^--[\s\S]*\bDO \$\$[\s\S]*END \$\$;$/)
})

it("files each item under its owner's series named by its old group, by the tie-break order", async () => {
  await runBackfill()

  const expected = GEAR.map(([, name, group, seriesId]) => ({ name, group, seriesId })).sort(byName)
  expect(await gearRows()).toEqual(expected)
})

it('marks only the series that received an item as using gear', async () => {
  await runBackfill()

  const marked = (await seriesRows()).filter((row) => row.usesGear).map((row) => row.id)
  expect(new Set(marked)).toEqual(MAPPED_SERIES)
})

it('keeps every row, and a second run changes nothing', async () => {
  await runBackfill()
  const gearOnce = await gearRows()
  const seriesOnce = await seriesRows()

  await runBackfill()

  expect(gearOnce).toHaveLength(GEAR.length)
  expect(await gearRows()).toEqual(gearOnce)
  expect(await seriesRows()).toEqual(seriesOnce)
})

it('leaves an item that already has a series exactly where it is', async () => {
  // A matching-title series other than the tie-break pick: only the series_id IS NULL guard keeps it.
  await db
    .update(userGear)
    .set({ seriesId: ROBIN_PADDED_WORKOUT })
    .where(sql`${userGear.userId} = ${ROBIN} AND ${userGear.name} = 'Kettlebell'`)

  await runBackfill()

  const kettlebell = (await gearRows()).find((row) => row.name === 'Kettlebell')
  expect(kettlebell?.seriesId).toBe(ROBIN_PADDED_WORKOUT)
  const padded = (await seriesRows()).find((row) => row.id === ROBIN_PADDED_WORKOUT)
  expect(padded?.usesGear).toBe(false)
})

it('writes only series_id and uses_gear: every other column of every row is untouched', async () => {
  const OLD = new Date('2026-01-02T00:00:00Z')
  await db.execute(sql`UPDATE event_series SET updated_at = ${OLD.toISOString()}::timestamptz`)
  const withoutKey = <T extends object>(rows: readonly T[], key: keyof T) =>
    rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== key)))
  const gearBefore = await allGear()
  const seriesBefore = await allSeries()

  await runBackfill()

  expect(withoutKey(await allGear(), 'seriesId')).toEqual(withoutKey(gearBefore, 'seriesId'))
  expect(withoutKey(await allSeries(), 'usesGear')).toEqual(withoutKey(seriesBefore, 'usesGear'))
  expect((await allSeries()).every((row) => row.updatedAt.getTime() === OLD.getTime())).toBe(true)
})
