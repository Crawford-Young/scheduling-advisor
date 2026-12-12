import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

// What happens to gear when its series changes (#758), on a real Postgres
// (docs/agents/gear.md): deleting a marked series leaves its items with a
// null series_id (the FK's SET NULL), and unmarking one ("Uses gear" off)
// keeps them filed under it; either way no item is lost and getMyGear lists
// them under Other. The series writes are the app's own core calls; only the
// session (auth()), `server-only` and `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { asc, eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { eventSeries, userGear, users } from '@/db/schema'
import { deleteSeriesFor, updateSeriesFor } from '@/server/core/series'
import { getMyGear } from '@/server/queries/gear'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '75800000-0000-4000-8000-000000000758'
const START_MINUTES = 420
const DURATION_MIN = 30

async function markedSeries(title: string): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title,
      freq: 'daily',
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      usesGear: true,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

async function item(name: string, seriesId: string | null): Promise<string> {
  const [row] = await db
    .insert(userGear)
    .values({ userId: OWNER, name, nameKey: name.toLowerCase(), activityGroup: 'other', seriesId })
    .returning({ id: userGear.id })
  return row!.id
}

/** The owner's items as stored: name and series, oldest first. */
function stored() {
  return db
    .select({ name: userGear.name, seriesId: userGear.seriesId })
    .from(userGear)
    .where(eq(userGear.userId, OWNER))
    .orderBy(asc(userGear.createdAt), asc(userGear.id))
}

let workout: string
let running: string

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  await db.delete(users).where(eq(users.id, OWNER))
  await db
    .insert(users)
    .values({ id: OWNER, email: 'robin.quill@example.test', name: 'Robin Quill' })
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  workout = await markedSeries('Workout')
  running = await markedSeries('Trail running')
  await item('Kettlebell', workout)
  await item('Trail shoes', running)
  await item('Water bottle', null)
})

it('lists each item under its marked series to begin with', async () => {
  const gear = await getMyGear()
  expect(gear.sections.map(({ title, items }) => [title, items.map(({ name }) => name)])).toEqual([
    ['Trail running', ['Trail shoes']],
    ['Workout', ['Kettlebell']],
  ])
  expect(gear.other.map(({ name }) => name)).toEqual(['Water bottle'])
})

it('keeps the items of a deleted series, unfiled, and lists them under Other', async () => {
  expect(await deleteSeriesFor(OWNER, { id: workout, mode: 'keep' })).not.toHaveProperty('error')

  expect(await db.select().from(eventSeries).where(eq(eventSeries.id, workout))).toEqual([])
  expect(await stored()).toEqual([
    { name: 'Kettlebell', seriesId: null },
    { name: 'Trail shoes', seriesId: running },
    { name: 'Water bottle', seriesId: null },
  ])
  const gear = await getMyGear()
  expect(gear.sections.map(({ title }) => title)).toEqual(['Trail running'])
  expect(gear.other.map(({ name }) => name)).toEqual(['Kettlebell', 'Water bottle'])
})

it('keeps the items of an unmarked series filed under it, lists them under Other, and back again', async () => {
  expect(await updateSeriesFor(OWNER, { id: workout, usesGear: false })).not.toHaveProperty('error')

  expect(await stored()).toEqual([
    { name: 'Kettlebell', seriesId: workout },
    { name: 'Trail shoes', seriesId: running },
    { name: 'Water bottle', seriesId: null },
  ])
  const unmarked = await getMyGear()
  expect(unmarked.sections.map(({ title }) => title)).toEqual(['Trail running'])
  expect(unmarked.other.map(({ name }) => name)).toEqual(['Kettlebell', 'Water bottle'])

  expect(await updateSeriesFor(OWNER, { id: workout, usesGear: true })).not.toHaveProperty('error')

  const marked = await getMyGear()
  expect(marked.sections.map(({ title, items }) => [title, items.map(({ name }) => name)])).toEqual(
    [
      ['Trail running', ['Trail shoes']],
      ['Workout', ['Kettlebell']],
    ],
  )
  expect(marked.other.map(({ name }) => name)).toEqual(['Water bottle'])
})
