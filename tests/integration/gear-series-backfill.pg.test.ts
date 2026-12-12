import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

// Migration 0052's backfill (#758) on a real Postgres: every existing gear item
// whose old group names one of its OWNER's series (case and outer whitespace
// ignored) is filed under that series, which is marked as using gear. The
// block is read from the migration file itself, so a later migration that
// repeats it (0053) is held by the same cases. It runs here on a schema the
// migrator has already taken past 0052, exactly as a re-run would meet it.

vi.mock('server-only', () => ({}))

import { inArray, sql } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, userGear, users } from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'

const MIGRATION = fileURLToPath(
  new URL('../../src/db/migrations/0052_user_gear_series.sql', import.meta.url),
)
const BREAKPOINT = '--> statement-breakpoint'
/** The hand-appended DO block: the migration's last statement. */
const BACKFILL = readFileSync(MIGRATION, 'utf8').split(BREAKPOINT).at(-1)!.trim()

const ROBIN = '0a000000-0000-4000-8000-0000000000a0'
const SAM = '0b000000-0000-4000-8000-0000000000b0'
const NOOR = '0c000000-0000-4000-8000-0000000000c0'
const OWNERS = [ROBIN, SAM, NOOR]

// Series ids: the hex digit after the owner's letter orders the lowest-id tie-break.
const ROBIN_PADDED_WORKOUT = '00000000-0000-4000-8000-00000000a001'
const ROBIN_TRACKED_WORKOUT = '00000000-0000-4000-8000-00000000a002'
const ROBIN_READ = '00000000-0000-4000-8000-00000000a003'
const ROBIN_WORKOUT_PLAN = '00000000-0000-4000-8000-00000000a004'
const ROBIN_WHITESPACE_STRETCH = '00000000-0000-4000-8000-00000000a005'
const ROBIN_OTHER = '00000000-0000-4000-8000-00000000a006'
const SAM_NEWER_STRETCH = '00000000-0000-4000-8000-00000000b001'
const SAM_OLDER_STRETCH = '00000000-0000-4000-8000-00000000b002'
const SAM_CODE_LOW_ID = '00000000-0000-4000-8000-00000000b003'
const SAM_CODE_HIGH_ID = '00000000-0000-4000-8000-00000000b004'
const NOOR_CODE = '00000000-0000-4000-8000-00000000c001'

const START_MINUTES = 420
const DURATION_MIN = 30

interface SeriesSeed {
  readonly id: string
  readonly userId: string
  readonly title: string
  readonly tracked: boolean
  readonly createdAt: string
}

const SERIES: readonly SeriesSeed[] = [
  {
    id: ROBIN_PADDED_WORKOUT,
    userId: ROBIN,
    title: ' Workout ',
    tracked: false,
    createdAt: '2026-01-01',
  },
  {
    id: ROBIN_TRACKED_WORKOUT,
    userId: ROBIN,
    title: 'workout',
    tracked: true,
    createdAt: '2026-03-01',
  },
  { id: ROBIN_READ, userId: ROBIN, title: 'READ', tracked: false, createdAt: '2026-02-01' },
  {
    id: ROBIN_WORKOUT_PLAN,
    userId: ROBIN,
    title: 'Workout plan',
    tracked: true,
    createdAt: '2025-01-01',
  },
  {
    id: ROBIN_WHITESPACE_STRETCH,
    userId: ROBIN,
    title: '\tStretch\r\n',
    tracked: false,
    createdAt: '2026-02-01',
  },
  // A series named Other is still never a home for 'other' items.
  { id: ROBIN_OTHER, userId: ROBIN, title: 'Other', tracked: true, createdAt: '2026-02-01' },
  { id: SAM_NEWER_STRETCH, userId: SAM, title: 'Stretch', tracked: false, createdAt: '2026-05-01' },
  { id: SAM_OLDER_STRETCH, userId: SAM, title: 'stretch', tracked: false, createdAt: '2026-04-01' },
  { id: SAM_CODE_HIGH_ID, userId: SAM, title: 'Code', tracked: true, createdAt: '2026-04-01' },
  { id: SAM_CODE_LOW_ID, userId: SAM, title: 'code', tracked: true, createdAt: '2026-04-01' },
  // Noor has a Code series but no gear: it must stay unmarked.
  { id: NOOR_CODE, userId: NOOR, title: 'Code', tracked: true, createdAt: '2026-04-01' },
]

type Group = 'workout' | 'stretch' | 'read' | 'code' | 'other'

/** Each item, and the series the backfill must file it under (null = Other). */
const GEAR: readonly (readonly [string, string, Group, string | null])[] = [
  [ROBIN, 'Kettlebell', 'workout', ROBIN_TRACKED_WORKOUT],
  [ROBIN, 'Yoga mat', 'workout', ROBIN_TRACKED_WORKOUT],
  [ROBIN, 'Kindle', 'read', ROBIN_READ],
  [ROBIN, 'Strap', 'stretch', ROBIN_WHITESPACE_STRETCH],
  [ROBIN, 'Laptop', 'code', null],
  [ROBIN, 'Water bottle', 'other', null],
  [SAM, 'Foam roller', 'stretch', SAM_OLDER_STRETCH],
  [SAM, 'Keyboard', 'code', SAM_CODE_LOW_ID],
  // Robin's Workout series are not Sam's.
  [SAM, 'Dumbbells', 'workout', null],
  [NOOR, 'Book light', 'read', null],
  [NOOR, 'Towel', 'other', null],
]

const MAPPED_SERIES = new Set(GEAR.flatMap(([, , , series]) => (series ? [series] : [])))

async function runBackfill(): Promise<void> {
  await db.execute(sql.raw(BACKFILL))
}

const byName = (a: { readonly name: string }, b: { readonly name: string }): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

async function gearRows() {
  const rows = await db
    .select({ name: userGear.name, group: userGear.activityGroup, seriesId: userGear.seriesId })
    .from(userGear)
    .where(inArray(userGear.userId, OWNERS))
  return rows.sort(byName)
}

async function seriesRows() {
  return db
    .select({
      id: eventSeries.id,
      usesGear: eventSeries.usesGear,
      updatedAt: eventSeries.updatedAt,
    })
    .from(eventSeries)
    .where(inArray(eventSeries.userId, OWNERS))
    .orderBy(eventSeries.id)
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  await db.delete(users).where(inArray(users.id, OWNERS))
  await db.insert(users).values([
    { id: ROBIN, email: 'robin.quill@example.test', name: 'Robin Quill' },
    { id: SAM, email: 'sam.reed@example.test', name: 'Sam Reed' },
    { id: NOOR, email: 'noor.vale@example.test', name: 'Noor Vale' },
  ])
  await db.insert(eventSeries).values(
    SERIES.map(({ createdAt, ...series }) => ({
      ...series,
      freq: 'daily' as const,
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      createdAt: new Date(`${createdAt}T00:00:00Z`),
    })),
  )
  await db.insert(userGear).values(
    GEAR.map(([userId, name, activityGroup]) => ({
      userId,
      name,
      nameKey: name.toLowerCase(),
      activityGroup,
    })),
  )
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
  const allGear = () =>
    db.select().from(userGear).where(inArray(userGear.userId, OWNERS)).orderBy(userGear.id)
  const allSeries = () =>
    db.select().from(eventSeries).where(inArray(eventSeries.userId, OWNERS)).orderBy(eventSeries.id)
  const gearBefore = await allGear()
  const seriesBefore = await allSeries()

  await runBackfill()

  expect(withoutKey(await allGear(), 'seriesId')).toEqual(withoutKey(gearBefore, 'seriesId'))
  expect(withoutKey(await allSeries(), 'usesGear')).toEqual(withoutKey(seriesBefore, 'usesGear'))
  expect((await allSeries()).every((row) => row.updatedAt.getTime() === OLD.getTime())).toBe(true)
})
