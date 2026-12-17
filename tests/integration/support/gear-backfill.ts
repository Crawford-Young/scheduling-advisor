// The gear-by-activity backfill (#758) on a real Postgres: the seeded people,
// series and items, and the reads the cases compare. Shared by the 0052
// backfill suite and the 0053 suite, which repeats that block and then moves
// every item's group to 'other'. Each suite mocks `server-only` itself.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { inArray, sql } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, userGear, users } from '@/db/schema'

const BREAKPOINT = '--> statement-breakpoint'
const DO_BLOCK = /\bDO \$\$[\s\S]*?END \$\$;/

/** A migration's text, read from `src/db/migrations/<tag>.sql`. */
export function migrationText(tag: string): string {
  const file = fileURLToPath(new URL(`../../../src/db/migrations/${tag}.sql`, import.meta.url))
  return readFileSync(file, 'utf8')
}

/** A migration's statements, split and trimmed as the migrator splits them. */
export function migrationStatements(tag: string): string[] {
  return migrationText(tag)
    .split(BREAKPOINT)
    .map((statement) => statement.trim())
}

/** The `DO $$ … END $$;` block of a statement, without the comment above it. */
export function doBlock(statement: string): string | undefined {
  return DO_BLOCK.exec(statement)?.[0]
}

/** Sends each statement on its own, in order, as the neon-http migrator does. */
export async function runStatements(statements: readonly string[]): Promise<void> {
  for (const statement of statements) await db.execute(sql.raw(statement))
}

export const ROBIN = '0a000000-0000-4000-8000-0000000000a0'
const SAM = '0b000000-0000-4000-8000-0000000000b0'
const NOOR = '0c000000-0000-4000-8000-0000000000c0'
export const OWNERS = [ROBIN, SAM, NOOR]

// Series ids: the hex digit after the owner's letter orders the lowest-id tie-break.
export const ROBIN_PADDED_WORKOUT = '00000000-0000-4000-8000-00000000a001'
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

export type Group = 'workout' | 'stretch' | 'read' | 'code' | 'other'

/** Each item, and the series the backfill must file it under (null = Other). */
export const GEAR: readonly (readonly [string, string, Group, string | null])[] = [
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

export const MAPPED_SERIES = new Set(GEAR.flatMap(([, , , series]) => (series ? [series] : [])))

export const byName = (a: { readonly name: string }, b: { readonly name: string }): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

/** The seeded owners' items, by name: name, group and series. */
export async function gearRows() {
  const rows = await db
    .select({ name: userGear.name, group: userGear.activityGroup, seriesId: userGear.seriesId })
    .from(userGear)
    .where(inArray(userGear.userId, OWNERS))
  return rows.sort(byName)
}

/** The seeded owners' series, by id: whether each uses gear, and its stamp. */
export async function seriesRows() {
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

/** Every column of every seeded item, by id. */
export function allGear() {
  return db.select().from(userGear).where(inArray(userGear.userId, OWNERS)).orderBy(userGear.id)
}

/** Every column of every seeded series, by id. */
export function allSeries() {
  return db
    .select()
    .from(eventSeries)
    .where(inArray(eventSeries.userId, OWNERS))
    .orderBy(eventSeries.id)
}

/** Replaces the three owners (and, by the cascade, their series and items) with the seed. */
export async function seedGear(): Promise<void> {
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
}
