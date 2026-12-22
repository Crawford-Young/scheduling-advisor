import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

// Migration 0061 (#786, step 2): the contract migration drops
// `user_gear.activity_group` and its CHECK `user_gear_activity_group_valid`.
// The full migration chain ends without the column; then the schema is taken
// back to before 0061 (the column and CHECK as 0060 left them), items are
// stored, the migration's own statements are sent as the neon-http migrator
// sends them, and then: the column and CHECK are gone, every row is kept with
// every other column unchanged, the real addGear and getMyGear work on the new
// shape, and a re-run changes nothing. Only the session (auth()), the limiter,
// `server-only` and `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { eventSeries, users } from '@/db/schema'
import { addGear } from '@/server/actions/gear'
import { getMyGear } from '@/server/queries/gear'
import { resetDatabase } from '../e2e/support/database'
import { restoreActivityGroup } from './support/gear-activity-group'
import { migrationStatements, runStatements } from './support/migrations'

const STATEMENTS = migrationStatements('0061_user_gear_drop_activity_group')
/** Each statement without its comment lines. */
const SQL_ONLY = STATEMENTS.map((statement) => statement.replace(/^--.*\n/gm, '').trim())

const OWNER = '78600000-0000-4000-8000-000000000786'
const SERIES = '78600000-0000-4000-8000-0000000005e1'
const START_MINUTES = 420
const DURATION_MIN = 30

interface ItemRow {
  readonly id: string
  readonly user_id: string
  readonly name: string
  readonly name_key: string
  readonly series_id: string | null
  readonly created_at: string
}

/** The owner's items with every column but the old group, by name. */
async function storedItems(): Promise<ItemRow[]> {
  const result = await db.execute(sql`
    SELECT "id", "user_id", "name", "name_key", "series_id", "created_at"::text AS "created_at"
    FROM "user_gear" WHERE "user_id" = ${OWNER} ORDER BY "name"`)
  return result.rows as unknown as ItemRow[]
}

/** Whether `user_gear` still has the old group column. */
async function hasGroupColumn(): Promise<boolean> {
  const result = await db.execute(sql`
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_gear' AND column_name = 'activity_group'`)
  return result.rows.length > 0
}

/** Whether `user_gear` still has the old group's CHECK. */
async function hasGroupCheck(): Promise<boolean> {
  const result = await db.execute(sql`
    SELECT 1 FROM pg_constraint WHERE conname = 'user_gear_activity_group_valid'`)
  return result.rows.length > 0
}

let columnAfterChain: boolean
let checkAfterChain: boolean
let itemsBefore: ItemRow[]

beforeAll(async () => {
  await resetDatabase()
  columnAfterChain = await hasGroupColumn()
  checkAfterChain = await hasGroupCheck()
  await db.insert(users).values({ id: OWNER, email: 'gear-786@example.test', name: 'Gear Owner' })
  await db.insert(eventSeries).values({
    id: SERIES,
    userId: OWNER,
    title: 'Climbing',
    freq: 'daily',
    startMinutes: START_MINUTES,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
    usesGear: true,
  })
  // Back to before 0061, with one item under the series and one under Other.
  await restoreActivityGroup()
  await db.execute(sql`
    INSERT INTO "user_gear" ("user_id", "name", "name_key", "activity_group", "series_id")
    VALUES (${OWNER}, 'Harness', 'harness', 'other', ${SERIES}),
      (${OWNER}, 'Chalk bag', 'chalk bag', 'other', NULL)`)
  itemsBefore = await storedItems()
  await runStatements(STATEMENTS)
})

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
})

it('drops the CHECK, then the column, each only if it is still there', () => {
  expect(SQL_ONLY).toEqual([
    'ALTER TABLE "user_gear" DROP CONSTRAINT IF EXISTS "user_gear_activity_group_valid";',
    'ALTER TABLE "user_gear" DROP COLUMN IF EXISTS "activity_group";',
  ])
})

it('the full migration chain ends without the column or its CHECK', () => {
  expect(columnAfterChain).toBe(false)
  expect(checkAfterChain).toBe(false)
})

it('after 0061 the column and its CHECK are gone', async () => {
  expect(await hasGroupColumn()).toBe(false)
  expect(await hasGroupCheck()).toBe(false)
})

it('keeps every row, every other column unchanged', async () => {
  expect(itemsBefore).toHaveLength(2)
  expect(await storedItems()).toEqual(itemsBefore)
})

it('addGear stores and getMyGear lists items on the new shape, under the series and Other', async () => {
  expect(await addGear({ name: 'Rope', seriesId: SERIES })).toMatchObject({
    data: { name: 'Rope', seriesId: SERIES },
  })
  expect(await addGear({ name: 'Belay device' })).toMatchObject({
    data: { name: 'Belay device', seriesId: null },
  })

  const gear = await getMyGear()
  expect(gear.sections).toHaveLength(1)
  expect(gear.sections[0]).toMatchObject({ seriesId: SERIES, title: 'Climbing' })
  expect(gear.sections[0]!.items.map((item) => item.name)).toEqual(['Harness', 'Rope'])
  expect(gear.other.map((item) => item.name)).toEqual(['Chalk bag', 'Belay device'])
})

it('a re-run changes nothing', async () => {
  const before = await storedItems()

  await runStatements(STATEMENTS)

  expect(await hasGroupColumn()).toBe(false)
  expect(await hasGroupCheck()).toBe(false)
  expect(await storedItems()).toEqual(before)
})
