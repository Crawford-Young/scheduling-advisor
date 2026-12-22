import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

// Migration 0060 (#786): `user_gear.activity_group` gets DEFAULT 'other', so an
// insert that leaves the column out is stored, ahead of the contract
// migration that drops it (0061). The schema is taken back to before 0060 (the
// column as it stood before 0061, then its default dropped), an insert without
// the column is refused, the migration's own statements are sent as the
// neon-http migrator sends them, and then:
// an insert without the column stores 'other', the old code's insert naming
// 'other' still works, the column stays NOT NULL and its CHECK still holds,
// and a re-run changes nothing. Only the session (auth()), the limiter,
// `server-only` and `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { eq, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { eventSeries, userGear, users } from '@/db/schema'
import { addGear } from '@/server/actions/gear'
import { resetDatabase } from '../e2e/support/database'
import { restoreActivityGroup } from './support/gear-activity-group'
import { migrationStatements, runStatements } from './support/migrations'

const STATEMENTS = migrationStatements('0060_user_gear_activity_group_default')

const OWNER = '78600000-0000-4000-8000-000000000786'
const SERIES = '78600000-0000-4000-8000-0000000005e1'
const START_MINUTES = 420
const DURATION_MIN = 30

interface StoredGroup {
  readonly name: string
  readonly activity_group: string
}

/** The owner's items as stored, with the old group column read by name. */
async function storedGroups(): Promise<StoredGroup[]> {
  const result = await db.execute(sql`
    SELECT "name", "activity_group" FROM "user_gear"
    WHERE "user_id" = ${OWNER} ORDER BY "name"`)
  return result.rows as unknown as StoredGroup[]
}

/** An insert that never names the old group column. */
function insertWithoutGroup(name: string) {
  return db.execute(sql`
    INSERT INTO "user_gear" ("user_id", "name", "name_key")
    VALUES (${OWNER}, ${name}, ${name.toLowerCase()})`)
}

/** The insert-select the pre-#786 `addGear` sent, naming every column and 'other'. */
function oldCodeInsert(name: string) {
  return db.execute(sql`
    INSERT INTO "user_gear"
      ("id", "user_id", "name", "name_key", "activity_group", "series_id", "created_at")
    SELECT gen_random_uuid() AS "id", "users"."id", ${name}::text AS "name",
      ${name.toLowerCase()}::text AS "name_key", ${'other'}::text AS "activity_group",
      ${null}::uuid AS "series_id", now() AS "created_at"
    FROM "users" WHERE "users"."id" = ${OWNER}
    ON CONFLICT ("user_id", "name_key") DO NOTHING
    RETURNING "id", "name", "series_id"`)
}

interface ColumnShape {
  readonly column_default: string | null
  readonly is_nullable: string
}

async function groupColumn(): Promise<ColumnShape> {
  const result = await db.execute(sql`
    SELECT "column_default", "is_nullable" FROM information_schema.columns
    WHERE table_name = 'user_gear' AND column_name = 'activity_group'`)
  return result.rows[0] as unknown as ColumnShape
}

let refusedBefore: unknown

beforeAll(async () => {
  await resetDatabase()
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
  // Back to before 0060: the column, as 0061 found it, then without its default.
  await restoreActivityGroup()
  await db.execute(sql.raw('ALTER TABLE "user_gear" ALTER COLUMN "activity_group" DROP DEFAULT'))
  refusedBefore = await insertWithoutGroup('Before').catch((error: unknown) => error)
  await runStatements(STATEMENTS)
})

beforeEach(async () => {
  await db.delete(userGear).where(eq(userGear.userId, OWNER))
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
})

it('is one statement that only sets the default', () => {
  expect(STATEMENTS).toEqual([
    `ALTER TABLE "user_gear" ALTER COLUMN "activity_group" SET DEFAULT 'other';`,
  ])
})

it('before 0060 an insert without the column was refused, and stored nothing', async () => {
  expect(String((refusedBefore as { cause?: unknown })?.cause ?? refusedBefore)).toMatch(
    /null value in column "activity_group"/,
  )
  expect(await storedGroups()).toEqual([])
})

it('after 0060 the column defaults to other and is still NOT NULL', async () => {
  expect(await groupColumn()).toEqual({ column_default: "'other'::text", is_nullable: 'NO' })
})

it('an insert without the column is stored as other', async () => {
  await insertWithoutGroup('Chalk bag')

  expect(await storedGroups()).toEqual([{ name: 'Chalk bag', activity_group: 'other' }])
})

it("the old code's insert naming other still works on the new schema", async () => {
  const result = await oldCodeInsert('Harness')

  expect(result.rows).toHaveLength(1)
  expect(await storedGroups()).toEqual([{ name: 'Harness', activity_group: 'other' }])
})

it('addGear stores its items as other, under Other and under a marked series', async () => {
  expect(await addGear({ name: 'Rope' })).toMatchObject({ data: { name: 'Rope', seriesId: null } })
  expect(await addGear({ name: 'Belay device', seriesId: SERIES })).toMatchObject({
    data: { name: 'Belay device', seriesId: SERIES },
  })

  expect(await storedGroups()).toEqual([
    { name: 'Belay device', activity_group: 'other' },
    { name: 'Rope', activity_group: 'other' },
  ])
})

it("addGear's conflict target still meets the unique key: a name listed twice is refused", async () => {
  await addGear({ name: 'Rope', seriesId: SERIES })

  expect(await addGear({ name: 'rope' })).toEqual({
    error: 'Already in your gear',
    code: 'duplicate',
    series: { id: SERIES, title: 'Climbing' },
  })
  expect(await storedGroups()).toEqual([{ name: 'Rope', activity_group: 'other' }])
})

it('the CHECK still refuses a group outside the list, and the column still refuses null', async () => {
  const outside = await db
    .execute(
      sql`
      INSERT INTO "user_gear" ("user_id", "name", "name_key", "activity_group")
      VALUES (${OWNER}, 'Crampons', 'crampons', 'climb')`,
    )
    .catch((error: unknown) => error)
  const nulled = await db
    .execute(
      sql`
      INSERT INTO "user_gear" ("user_id", "name", "name_key", "activity_group")
      VALUES (${OWNER}, 'Ice axe', 'ice axe', NULL)`,
    )
    .catch((error: unknown) => error)

  expect(String((outside as { cause?: unknown }).cause ?? outside)).toMatch(
    /user_gear_activity_group_valid/,
  )
  expect(String((nulled as { cause?: unknown }).cause ?? nulled)).toMatch(
    /null value in column "activity_group"/,
  )
  expect(await storedGroups()).toEqual([])
})

it('a re-run changes nothing', async () => {
  await insertWithoutGroup('Quickdraw')
  await runStatements(STATEMENTS)
  await insertWithoutGroup('Carabiner')

  expect(await groupColumn()).toEqual({ column_default: "'other'::text", is_nullable: 'NO' })
  expect(await storedGroups()).toEqual([
    { name: 'Carabiner', activity_group: 'other' },
    { name: 'Quickdraw', activity_group: 'other' },
  ])
})
