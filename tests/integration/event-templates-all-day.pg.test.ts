import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// An all-day event kept as a template on a real Postgres (#368): Save as
// template on an all-day event stores `all_day` true (and the whole day as its
// length), a timed event stays timed, and the owner's read, create and update
// carry the flag. It also proves the migration adding `all_day` applies and the
// insert-under-cap select lists every column in the table's order. Only the
// session (auth()), the limiter, `server-only` and `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { eventTemplates, events, users } from '@/db/schema'
import { MAX_TEMPLATE_DURATION_MINUTES } from '@/lib/event-templates'
import {
  createTemplate,
  saveEventAsTemplate,
  updateTemplate,
} from '@/server/actions/event-templates'
import { getMyTemplates } from '@/server/queries/event-templates'
import { resetDatabase } from '../e2e/support/database'

const PERSON = '36800000-0000-4000-8000-000000000368'
const ALL_DAY_EVENT = '36800000-0000-4000-8000-0000000000ad'
const TIMED_EVENT = '36800000-0000-4000-8000-0000000000aa'
/** An all-day event is stored as its day's first to last minute. */
const DAY_START = new Date(2027, 4, 10, 0, 0)
const DAY_END = new Date(2027, 4, 10, 23, 59)
const RUN_START = new Date('2027-05-11T07:00:00Z')
const RUN_END = new Date('2027-05-11T08:30:00Z')
const RUN_MINUTES = 90

interface StoredFlags {
  readonly durationMinutes: number
  readonly allDay: boolean
}

async function stored(id: string): Promise<StoredFlags> {
  const [row] = await db
    .select({
      durationMinutes: eventTemplates.durationMinutes,
      allDay: eventTemplates.allDay,
    })
    .from(eventTemplates)
    .where(eq(eventTemplates.id, id))
  return row!
}

function idOf(result: Awaited<ReturnType<typeof saveEventAsTemplate>>): string {
  if (!('data' in result)) throw new Error(`save refused: ${result.code}`)
  return result.data.id
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: PERSON, email: 'pg-368@example.test', name: 'Person', username: 'pg_368' })
  await db.insert(events).values([
    {
      id: ALL_DAY_EVENT,
      userId: PERSON,
      title: 'Rest',
      startAt: DAY_START,
      endAt: DAY_END,
      allDay: true,
    },
    { id: TIMED_EVENT, userId: PERSON, title: 'Run', startAt: RUN_START, endAt: RUN_END },
  ])
})

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue({ user: { id: PERSON } } as never)
})

describe('all-day templates on Postgres (#368)', () => {
  it('a template saved from an all-day event stays all-day', async () => {
    const result = await saveEventAsTemplate({ eventId: ALL_DAY_EVENT, name: 'Rest day' })

    expect(result).toMatchObject({
      data: { title: 'Rest', allDay: true, durationMinutes: MAX_TEMPLATE_DURATION_MINUTES },
    })
    expect(await stored(idOf(result))).toEqual({
      allDay: true,
      durationMinutes: MAX_TEMPLATE_DURATION_MINUTES,
    })
  })

  it('a template saved from a timed event stays timed', async () => {
    const result = await saveEventAsTemplate({ eventId: TIMED_EVENT, name: 'Run' })

    expect(await stored(idOf(result))).toEqual({ allDay: false, durationMinutes: RUN_MINUTES })
  })

  it("the owner's read carries the flag", async () => {
    const mine = await getMyTemplates()

    expect(mine.map(({ name, allDay }) => ({ name, allDay }))).toEqual([
      { name: 'Rest day', allDay: true },
      { name: 'Run', allDay: false },
    ])
  })

  it('create and update keep the flag', async () => {
    const created = await createTemplate({
      name: 'Day off',
      title: 'Off',
      durationMinutes: MAX_TEMPLATE_DURATION_MINUTES,
      allDay: true,
      color: null,
      details: [],
    })
    const id = idOf(created)
    expect(await stored(id)).toEqual({
      allDay: true,
      durationMinutes: MAX_TEMPLATE_DURATION_MINUTES,
    })

    const updated = await updateTemplate({
      id,
      name: 'Day off',
      title: 'Off',
      durationMinutes: 45,
      allDay: false,
      color: null,
      details: [],
    })
    expect(updated).toMatchObject({ data: { id, allDay: false, durationMinutes: 45 } })
    expect(await stored(id)).toEqual({ allDay: false, durationMinutes: 45 })
  })

  it('a row written without the flag reads as timed', async () => {
    const [row] = await db
      .insert(eventTemplates)
      .values({ userId: PERSON, name: 'Old', title: 'Old', durationMinutes: 30 })
      .returning({ id: eventTemplates.id })

    expect(await stored(row!.id)).toEqual({ allDay: false, durationMinutes: 30 })
  })
})
