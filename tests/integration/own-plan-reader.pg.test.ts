import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A stored exercise block may say `ownPlan`, a record the server keeps on a
// series' session. Against a real Postgres, with rows that hold it: it is read,
// kept on the row that has it, never taken from a caller, and never copied to
// the series, to another session or to another reader. Only `next/cache`,
// `server-only` and the session reads are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn(async () => 'ok') }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, eventSeries, friendships, users } from '@/db/schema'
import { missingDetails } from '@/lib/chat/retry-details'
import {
  findExerciseBlock,
  parseStoredDetails,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import type { SessionItem, SessionPlan } from '@/lib/schemas/session-plan'
import { createEventFor, updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { saveSessionPlanFor } from '@/server/core/session-plan'
import { generateEvents } from '@/server/generation'
import { createMcpServer } from '@/server/mcp/server'
import { getProfileWeekEvents } from '@/server/queries/profile'
import { connectTo } from '../mocks/mcp-connection'
import { resetDatabase } from '../e2e/support/database'
import { restoreFetch } from './support/race'
import { saveWholeCheckIn } from './support/session-check-in'

const OWNER = '65000000-0000-4000-8000-000000000065'
const FRIEND = '66000000-0000-4000-8000-000000000066'
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
const START_MINUTES = 540
const MOVED_START_MINUTES = 600
const DURATION_MIN = 60
const MS_PER_DAY = 24 * 60 * 60_000
const ISO_DATE_LENGTH = 10
const HOLD_SEC = 30

function item(id: string, name: string, holdSec = HOLD_SEC): SessionItem {
  return { id, name, dose: { kind: 'hold', holds: 3, holdSec }, cues: [] }
}

function planOf(...items: SessionItem[]): SessionPlan {
  return { routes: [{ id: 'main', name: 'Main', items }] } as SessionPlan
}

const SERIES_PLAN = planOf(item('plank', 'Plank'), item('bridge', 'Bridge'))
const OWN_PLAN = planOf(item('plank', 'Own'), item('bridge', 'Bridge'))
const SENT_PLAN = planOf(item('plank', 'For all'), item('bridge', 'Bridge'))

function exercise(plan: SessionPlan, extra: object = {}): DetailBlock[] {
  return [{ id: 'ex', kind: 'exercise', plan, shared: true, ...extra } as DetailBlock]
}

const flagged = (plan: SessionPlan): DetailBlock[] => exercise(plan, { ownPlan: true })

const flagOf = (details: unknown): boolean | undefined =>
  findExerciseBlock(details as DetailBlock[])?.ownPlan

const namesOf = (details: unknown): string[] =>
  findExerciseBlock(details as DetailBlock[])!.plan.routes[0]!.items.map(({ name }) => name)

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-reader@example.test', name: 'Owner', username: 'pg_reader' },
    { id: FRIEND, email: 'pg-reader-2@example.test', name: 'Friend', username: 'pg_reader_2' },
  ])
  await db
    .insert(friendships)
    .values({ requesterId: OWNER, addresseeId: FRIEND, status: 'accepted' })
})

beforeEach(async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

afterEach(() => {
  restoreFetch()
})

/** A series on every day of the week, with its upcoming sessions generated. */
async function addSeries(): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Core session',
      freq: 'weekly',
      weekdays: EVERY_DAY,
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      details: exercise(SERIES_PLAN),
    })
    .returning({ id: eventSeries.id })
  const id = row!.id
  expect(await updateSeriesFor(OWNER, { id, startMinutes: MOVED_START_MINUTES })).toHaveProperty(
    'data',
  )
  return id
}

const rowsOf = (seriesId: string) =>
  db.select().from(events).where(eq(events.seriesId, seriesId)).orderBy(asc(events.startAt))

const flaggedIds = async (seriesId: string): Promise<string[]> =>
  (await rowsOf(seriesId)).filter((row) => flagOf(row.details) === true).map((row) => row.id)

async function templateOf(seriesId: string): Promise<unknown> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  return { details: row!.details, dayVariants: row!.dayVariants }
}

async function rowOf(eventId: string) {
  const [row] = await db.select().from(events).where(eq(events.id, eventId))
  return row!
}

/** A series and its first session two or more days out, whose row holds `ownPlan`. */
async function addSessionWithOwnPlan() {
  const seriesId = await addSeries()
  const [own, other] = await db
    .select()
    .from(events)
    .where(
      and(eq(events.seriesId, seriesId), gt(events.startAt, new Date(Date.now() + 2 * MS_PER_DAY))),
    )
    .orderBy(asc(events.startAt))
  await db
    .update(events)
    .set({ details: flagged(OWN_PLAN), visibility: 'public' })
    .where(eq(events.id, own!.id))
  return { seriesId, own: own!, other: other! }
}

describe('a row that holds `ownPlan`', () => {
  it('reads as the list it is, not as an unreadable one', async () => {
    const { own } = await addSessionWithOwnPlan()

    const details = parseStoredDetails((await rowOf(own.id)).details, 'event')

    expect(namesOf(details)).toEqual(['Own', 'Bridge'])
    expect(missingDetails(details, exercise(OWN_PLAN))).toEqual([])
  })

  it.each([
    ['the list as the dialog holds it', flagged(SENT_PLAN)],
    ['the stored plan, unchanged', flagged(OWN_PLAN)],
  ])('keeps it out of the series on "All in series" with %s', async (_, sent) => {
    const { seriesId, own } = await addSessionWithOwnPlan()

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: own.id,
      fields: { details: sent },
    })

    expect(result).toHaveProperty('data')
    expect((await flaggedIds(seriesId)).filter((id) => id !== own.id)).toEqual([])
    expect(JSON.stringify(await templateOf(seriesId))).not.toContain('ownPlan')
  })

  it('keeps it on its own row when "All in series" leaves the plan as it is', async () => {
    const { seriesId, own } = await addSessionWithOwnPlan()

    await updateSeriesOccurrencesFor(OWNER, {
      eventId: own.id,
      fields: { details: flagged(OWN_PLAN) },
    })

    expect(await flaggedIds(seriesId)).toEqual([own.id])
  })

  it('takes none from a caller on a save of one session', async () => {
    const { seriesId, own, other } = await addSessionWithOwnPlan()

    // The other session's plan stays the series' one: only the caller says it is its own.
    await updateEventFor(OWNER, { id: other.id, details: flagged(SERIES_PLAN) })
    await updateEventFor(OWNER, { id: own.id, details: exercise(SENT_PLAN) })

    expect(namesOf((await rowOf(own.id)).details)[0]).toBe('For all')
    expect(await flaggedIds(seriesId)).toEqual([own.id])
  })

  it('keeps it through a save of the session plan', async () => {
    const { seriesId, own } = await addSessionWithOwnPlan()

    const saved = await saveSessionPlanFor(OWNER, {
      eventId: own.id,
      base: OWN_PLAN,
      plan: SENT_PLAN,
    })

    expect(saved).toEqual({ data: { success: true } })
    expect(await flaggedIds(seriesId)).toEqual([own.id])
  })

  it('takes none from a caller creating an event or a series', async () => {
    const event = await createEventFor(OWNER, { title: 'One', details: flagged(SENT_PLAN) })
    const series = await createSeriesFor(OWNER, {
      title: 'Another',
      freq: 'weekly',
      weekdays: EVERY_DAY,
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      details: flagged(SENT_PLAN),
    })

    expect(event).toHaveProperty('data')
    expect(series).toHaveProperty('data')
    const stored = await db.select().from(events).where(eq(events.userId, OWNER))
    const templates = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
    expect(stored.length).toBeGreaterThan(1)
    expect(JSON.stringify([stored, templates])).not.toContain('ownPlan')
  })

  it('takes none from a caller changing the series', async () => {
    const { seriesId, own } = await addSessionWithOwnPlan()

    await updateSeriesFor(OWNER, {
      id: seriesId,
      details: flagged(SENT_PLAN),
      dayVariants: [{ weekday: 1, details: flagged(OWN_PLAN) }],
    })

    expect((await flaggedIds(seriesId)).filter((id) => id !== own.id)).toEqual([])
    expect(JSON.stringify(await templateOf(seriesId))).not.toContain('ownPlan')
  })

  it('generates no session that holds it, from a template that does', async () => {
    const { seriesId } = await addSessionWithOwnPlan()
    await db
      .update(eventSeries)
      .set({ details: flagged(SERIES_PLAN), generatedThrough: new Date() })
      .where(eq(eventSeries.id, seriesId))
    await db.delete(events).where(eq(events.seriesId, seriesId))

    await generateEvents(OWNER)

    expect((await rowsOf(seriesId)).length).toBeGreaterThan(0)
    expect(await flaggedIds(seriesId)).toEqual([])
  })

  it('keeps it through a check-in, and gives it to no session the progression writes', async () => {
    const { seriesId, own, other } = await addSessionWithOwnPlan()

    for (const { id } of [own, other]) {
      const checked = await saveWholeCheckIn({
        eventId: id,
        routeId: 'main',
        results: [
          {
            itemId: 'plank',
            status: 'done',
            actual: { kind: 'hold', holdSec: [HOLD_SEC, HOLD_SEC, HOLD_SEC] },
          },
        ],
      })
      expect(checked).toHaveProperty('data')
    }

    const holds = (await rowsOf(seriesId)).map(
      (row) => findExerciseBlock(row.details)!.plan.routes[0]!.items[0]!.dose,
    )
    expect(holds).toContainEqual(expect.not.objectContaining({ holdSec: HOLD_SEC }))
    expect(await flaggedIds(seriesId)).toEqual([own.id])
    expect(JSON.stringify(await templateOf(seriesId))).not.toContain('ownPlan')
  })

  it('shows a friend the plan and not the record', async () => {
    const { own } = await addSessionWithOwnPlan()
    const date = own.startAt!.toISOString().slice(0, ISO_DATE_LENGTH)

    const week = await getProfileWeekEvents(FRIEND, OWNER, date, 'UTC')

    expect(JSON.stringify(week)).toContain('Own')
    expect(JSON.stringify(week)).not.toContain('ownPlan')
  })

  it('gives a connected app the plan and not the record', async () => {
    const { own } = await addSessionWithOwnPlan()
    const server = createMcpServer(
      {
        userId: OWNER,
        grantId: 'pg-grant',
        clientName: 'pg-client',
        scopes: ['cybond.read'],
        timeZone: 'UTC',
        planActive: true,
      },
      { writeHooks: { beforeWrite: async () => 'allow', afterWrite: async () => undefined } },
    )
    const connection = await connectTo(server)

    const reply = JSON.stringify(
      await connection.request('tools/call', { name: 'get_event', arguments: { id: own.id } }),
    )

    expect(reply).toContain('Own')
    expect(reply).not.toContain('ownPlan')
  })
})
