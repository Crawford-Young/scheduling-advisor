import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

// Migration 0053 (#758, data-only), applied right before the feature deploy
// while only old code is live: 0052's backfill again, verbatim (it files an
// item old code added after 0052), then every item's group becomes 'other'.
// Its statements run here as the migrator sends them, one by one, on a schema
// already past 0053, over the same seed as the 0052 suite
// (tests/integration/support/gear-backfill.ts).

vi.mock('server-only', () => ({}))

import { resetDatabase } from '../e2e/support/database'
import { restoreActivityGroup } from './support/gear-activity-group'
import {
  GEAR,
  MAPPED_SERIES,
  allGear,
  allSeries,
  byName,
  doBlock,
  gearRows,
  seedGear,
  seriesRows,
} from './support/gear-backfill'
import { migrationStatements, runStatements } from './support/migrations'

const STATEMENTS = migrationStatements('0053_user_gear_activity_other')
const BACKFILL_0052 = migrationStatements('0052_user_gear_series').at(-1)!

async function run0053(): Promise<void> {
  await runStatements(STATEMENTS)
}

beforeAll(async () => {
  await resetDatabase()
  // Back to before 0061, which dropped the old group column this migration reads.
  await restoreActivityGroup()
})

beforeEach(async () => {
  await seedGear()
})

it("is two statements: 0052's DO block, character for character, then the group update", () => {
  expect(STATEMENTS).toHaveLength(2)
  const [block, update] = STATEMENTS
  expect(doBlock(BACKFILL_0052)).toBeDefined()
  expect(doBlock(block!)).toBe(doBlock(BACKFILL_0052))
  expect(update).toMatch(/UPDATE "?user_gear"? SET "?activity_group"? = 'other'/)
})

it("files every item 0052's rules map, then names no group: every row is 'other'", async () => {
  await run0053()

  const expected = GEAR.map(([, name, , seriesId]) => ({ name, group: 'other', seriesId })).sort(
    byName,
  )
  expect(await gearRows()).toEqual(expected)
  const marked = (await seriesRows()).filter((row) => row.usesGear).map((row) => row.id)
  expect(new Set(marked)).toEqual(MAPPED_SERIES)
})

it('keeps every row, and writes only series_id, activity_group and uses_gear', async () => {
  const without = <T extends object>(rows: readonly T[], keys: readonly (keyof T)[]) =>
    rows.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([name]) => !keys.includes(name as keyof T))),
    )
  const gearBefore = await allGear()
  const seriesBefore = await allSeries()

  await run0053()

  const gearAfter = await allGear()
  expect(gearAfter).toHaveLength(GEAR.length)
  expect(without(gearAfter, ['seriesId', 'activityGroup'])).toEqual(
    without(gearBefore, ['seriesId', 'activityGroup']),
  )
  expect(without(await allSeries(), ['usesGear'])).toEqual(without(seriesBefore, ['usesGear']))
})

it('changes nothing when run again', async () => {
  await run0053()
  const gearOnce = await allGear()
  const seriesOnce = await allSeries()

  await run0053()

  expect(await allGear()).toEqual(gearOnce)
  expect(await allSeries()).toEqual(seriesOnce)
})
