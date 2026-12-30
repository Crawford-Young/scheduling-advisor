import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The phone app's check-in on a real Postgres (cybond-specs#67,
// docs/agents/api-v1.md), from the Authorization header to the rows. The phone
// may send a tap twice, late, or beside a save on the web, and Postgres decides
// who wins, so the races are played here. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: vi.fn(),
}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: async () => 'UTC' }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }))
vi.mock('@/lib/redis', async (importOriginal) => {
  const open = {
    limit: () => Promise.resolve({ success: true }),
    getRemaining: () => Promise.resolve({ remaining: 1 }),
  }
  return {
    ...(await importOriginal<typeof import('@/lib/redis')>()),
    ratelimit: open,
    apiIpRatelimit: open,
    apiBearerRatelimit: open,
    apiReadRatelimit: open,
    apiWriteRatelimit: open,
  }
})

import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { PUT } from '@/app/api/v1/events/[eventId]/check-in/route'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, events, eventSeries, users } from '@/db/schema'
import {
  saveCheckInResponseSchema,
  type SaveCheckInRequest,
  type SaveDayCheckInRequest,
  type SaveSessionCheckInRequest,
} from '@/lib/api-v1/contract'
import { logger } from '@/lib/logger'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { updateEvent } from '@/server/actions/events'
import { mintAccessToken } from '@/server/oauth/crypto'
import { revokeConnection } from '@/server/oauth/store'
import { resetDatabase } from '../e2e/support/database'
import { NOT_THE_APPS, seedTokenClients, tokenFor } from './support/app-token'
import { holdAfter, justBefore, recordSql, restoreFetch } from './support/race'
import { saveWholeCheckIn } from './support/session-check-in'

const OWNER = '67a00000-0000-4000-8000-00000000067a'
const OTHER = '67b00000-0000-4000-8000-00000000067b'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const MS_PER_WEEK = 7 * MS_PER_DAY
const HOLD_SEC = 30
const EARNED_HOLD_SEC = 45
const WRITE = 'with "written"'
const WEB_WRITE = 'insert into "check_ins"'
const ROUTE = 'main'

/** Moments of taps, all in the past: a session yesterday, tapped in order after it. */
const START = new Date(Date.now() - MS_PER_DAY)
const tap = (minutes: number): string =>
  new Date(START.getTime() + MS_PER_HOUR + minutes * MS_PER_MINUTE).toISOString()

const DETAILS: DetailBlock[] = [
  {
    id: 'ex',
    kind: 'exercise',
    shared: false,
    plan: {
      routes: [
        {
          id: ROUTE,
          name: 'Main',
          items: [
            {
              id: 'plank',
              name: 'Plank',
              dose: { kind: 'hold', holds: 3, holdSec: HOLD_SEC },
              cues: ['Brace'],
            },
          ],
        },
      ],
    },
  },
]

const session = (at: string, holdSec = HOLD_SEC): SaveSessionCheckInRequest => ({
  kind: 'session',
  routeId: ROUTE,
  results: [
    {
      itemId: 'plank',
      status: 'done',
      actual: { kind: 'hold', holdSec: [holdSec, holdSec, holdSec] },
    },
  ],
  checkedInAt: at,
})
const day = (at: string, answer: 'did' | 'didnt' = 'did'): SaveDayCheckInRequest => ({
  kind: 'day',
  answer,
  note: null,
  checkedInAt: at,
})

let token = ''
let seriesId = ''
let eventId = ''
let upcoming = ''

function put(body: SaveCheckInRequest, id = eventId, bearer: string | null = token) {
  const req = new Request(`https://cybond.example.test/api/v1/events/${id}/check-in`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      ...(bearer !== null && { authorization: `Bearer ${bearer}` }),
    },
    body: JSON.stringify(body),
  })
  return PUT(req, { params: Promise.resolve({ eventId: id }) })
}

/** Sends a check-in that is answered 200, and reads the answer by its contract. */
async function saved(body: SaveCheckInRequest) {
  const answer = await put(body)
  expect(answer.status).toBe(200)
  return saveCheckInResponseSchema.parse(await answer.json())
}

async function refused(answer: Response, status: number, code: string): Promise<void> {
  expect(answer.status).toBe(status)
  expect(await answer.json()).toMatchObject({ error: { code } })
}

const rowsOf = (id = eventId) => db.select().from(checkIns).where(eq(checkIns.eventId, id))

async function statusOf(id = eventId): Promise<string | undefined> {
  const [row] = await db.select({ status: events.status }).from(events).where(eq(events.id, id))
  return row?.status
}

/** The hold the plan of the next session of the series asks for. */
async function nextHold(): Promise<unknown> {
  const [row] = await db
    .select({ details: events.details })
    .from(events)
    .where(eq(events.id, upcoming))
  const block = row!.details[0]!
  if (block.kind !== 'exercise') throw new Error('no plan')
  const dose = block.plan!.routes[0]!.items[0]!.dose
  return dose.kind === 'hold' ? dose.holdSec : null
}

const seedEvent = async (values: Partial<typeof events.$inferInsert> = {}): Promise<string> => {
  const startAt = values.startAt === undefined ? START : values.startAt
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      title: 'Core',
      startAt,
      endAt: startAt === null ? null : new Date(startAt.getTime() + MS_PER_HOUR),
      details: DETAILS,
      ...values,
    })
    .returning({ id: events.id })
  return row!.id
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OTHER, email: 'pg-67-other@example.test', name: 'Other', timezone: 'Asia/Tokyo' },
    { id: OWNER, email: 'pg-67-owner@example.test', name: 'Owner', timezone: 'Europe/Paris' },
  ])
  await seedTokenClients()
})

beforeEach(async () => {
  vi.mocked(logger.error).mockClear()
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  await db.delete(checkIns)
  await db.delete(events)
  await db.delete(eventSeries)
  const startMinutes = START.getUTCHours() * 60 + START.getUTCMinutes()
  const [series] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Core',
      freq: 'weekly',
      weekdays: [START.getUTCDay()],
      startMinutes,
      durationMin: 60,
      timeZone: 'UTC',
      details: DETAILS,
    })
    .returning({ id: eventSeries.id })
  seriesId = series!.id
  eventId = await seedEvent({ seriesId })
  upcoming = await seedEvent({ seriesId, startAt: new Date(START.getTime() + MS_PER_WEEK) })
  token = (await tokenFor(OWNER)).token
})

afterEach(() => {
  restoreFetch()
})

describe('sent twice', () => {
  it.each([
    ['a yes or no', day(tap(1))],
    ['a session', session(tap(1))],
  ])('%s: the second answers success and writes nothing', async (_, body) => {
    expect(await saved(body)).toMatchObject({
      outcome: 'saved',
      checkIn: { checkedInAt: tap(1) },
    })
    expect(await statusOf()).toBe('completed')
    const before = await rowsOf()
    expect(before).toMatchObject([{ userId: OWNER, seriesId, occurredAt: START }])
    const sent = recordSql()
    expect(await saved(body)).toMatchObject({ outcome: 'unchanged' })
    expect(sent.filter((sql) => !/^select/i.test(sql))).toEqual([])
    expect(await rowsOf()).toEqual(before)
  })

  it('moves the plan of the upcoming sessions once, not again on the resend', async () => {
    const earned = session(tap(1), EARNED_HOLD_SEC)
    expect(await saved(earned)).toMatchObject({ outcome: 'saved' })
    const moved = await nextHold()
    expect(moved).toBeGreaterThan(HOLD_SEC)
    expect(await saved(earned)).toMatchObject({ outcome: 'unchanged' })
    expect(await nextHold()).toBe(moved)
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('at the same time: one is stored, both answer success, the plan moves once', async () => {
    await saved(session(tap(1), EARNED_HOLD_SEC))
    const once = await nextHold()
    await db.delete(checkIns)
    await db.update(events).set({ details: DETAILS }).where(eq(events.id, upcoming))
    await db.update(eventSeries).set({ details: DETAILS }).where(eq(eventSeries.id, seriesId))
    const both = await Promise.all([
      saved(session(tap(1), EARNED_HOLD_SEC)),
      saved(session(tap(1), EARNED_HOLD_SEC)),
    ])
    expect(both.map(({ outcome }) => outcome).sort()).toEqual(['saved', 'unchanged'])
    expect(await rowsOf()).toHaveLength(1)
    expect(await nextHold()).toBe(once)
  })
})

describe('the same content tapped again later', () => {
  it.each([
    ['a yes or no', (at: string) => day(at)],
    ['a session', (at: string) => session(at)],
  ])('%s: an event unticked on the calendar in between is done again', async (_, body) => {
    await saved(body(tap(1)))
    const before = await rowsOf()
    // The calendar's tick: the event's status alone, the check-in untouched.
    expect(await updateEvent({ id: eventId, status: 'pending' })).toHaveProperty('data')
    expect(await statusOf()).toBe('pending')
    expect(await rowsOf()).toEqual(before)
    // The first tap sent again is not a new one.
    expect(await saved(body(tap(1)))).toMatchObject({ outcome: 'unchanged' })
    expect(await statusOf()).toBe('pending')

    expect(await saved(body(tap(2)))).toMatchObject({
      outcome: 'saved',
      checkIn: { checkedInAt: tap(2) },
    })
    expect(await statusOf()).toBe('completed')
    expect(await rowsOf()).toEqual([{ ...before[0]!, updatedAt: new Date(tap(2)) }])
  })

  it('holds its moment against another answer tapped before it and sent after it', async () => {
    await saved(day(tap(1)))
    await saved(day(tap(5)))
    expect(await saved(day(tap(3), 'didnt'))).toMatchObject({
      outcome: 'kept_newer',
      checkIn: { answer: 'did', checkedInAt: tap(5) },
    })
    expect(await statusOf()).toBe('completed')
  })

  it('moves the plan of the upcoming sessions no second time', async () => {
    await saved(session(tap(1), EARNED_HOLD_SEC))
    const moved = await nextHold()
    expect(moved).toBeGreaterThan(HOLD_SEC)
    expect(await saved(session(tap(2), EARNED_HOLD_SEC))).toMatchObject({ outcome: 'saved' })
    expect(await nextHold()).toBe(moved)
    expect(logger.error).not.toHaveBeenCalled()
  })
})

describe('against another check-in', () => {
  it('a late tap changes nothing after a newer web check-in, and answers the stored one', async () => {
    const { routeId, results } = session(tap(0), EARNED_HOLD_SEC)
    expect(await saveWholeCheckIn({ eventId, routeId, results })).toHaveProperty('data')
    const before = await rowsOf()
    const hold = await nextHold()
    for (const late of [session(tap(1)), day(tap(1), 'didnt')]) {
      expect(await saved(late)).toEqual({
        outcome: 'kept_newer',
        checkIn: {
          kind: 'session',
          answer: 'did',
          routeId,
          results,
          checkedInAt: before[0]!.updatedAt.toISOString(),
        },
      })
    }
    expect(await rowsOf()).toEqual(before)
    expect(await nextHold()).toBe(hold)
    expect(await statusOf()).toBe('completed')
  })

  it('a web check-in that lands between the read and the write stays', async () => {
    const { routeId, results } = session(tap(0), EARNED_HOLD_SEC)
    const ran = justBefore('select "id" from "event_series"', () =>
      saveWholeCheckIn({ eventId, routeId, results }),
    )
    expect(await saved(day(tap(1), 'didnt'))).toMatchObject({
      outcome: 'kept_newer',
      checkIn: { kind: 'session' },
    })
    expect(ran()).toBe(true)
    expect(await statusOf()).toBe('completed')
  })

  it('a later tap writes over an earlier one, and the event’s status with it', async () => {
    await saved(day(tap(1)))
    expect(await saved(day(tap(2), 'didnt'))).toMatchObject({
      outcome: 'saved',
      checkIn: { answer: 'didnt', checkedInAt: tap(2) },
    })
    expect(await rowsOf()).toHaveLength(1)
    expect(await statusOf()).toBe('pending')
    // The first tap, sent late: older than what is stored.
    expect(await saved(day(tap(1)))).toMatchObject({ outcome: 'kept_newer' })
    expect(await statusOf()).toBe('pending')
  })

  it.each([
    ['with nothing stored', false],
    ['over an older one', true],
  ])('of two taps at the same time %s, the later one stays', async (_, older) => {
    if (older) await saved(day(tap(0)))
    const [early, late] = await Promise.all([
      saved(session(tap(1))),
      saved(session(tap(2), EARNED_HOLD_SEC)),
    ])
    expect(late.outcome).toBe('saved')
    expect(['saved', 'kept_newer']).toContain(early.outcome)
    expect(await rowsOf()).toMatchObject([{ updatedAt: new Date(tap(2)) }])
  })

  it.each([
    ['a first check-in', false],
    ['one over an older check-in', true],
  ])('%s that waits on a later tap’s write is decided again', async (_, older) => {
    if (older) await saved(day(tap(0)))
    // The later tap has written, not committed; the earlier one has read what was there before.
    const held = holdAfter(WRITE, (sql) => sql.startsWith(WRITE))
    const late = saved(session(tap(3), EARNED_HOLD_SEC))
    await vi.waitFor(() => {
      expect(held.sent()).toBe(true)
    })
    expect(await saved(session(tap(1)))).toMatchObject({
      outcome: 'kept_newer',
      checkIn: { checkedInAt: tap(3) },
    })
    expect(await late).toMatchObject({ outcome: 'saved' })
    expect(held.refused).toEqual([])
    expect(await rowsOf()).toHaveLength(1)
  })

  it('a web save under way when the tap arrives stays', async () => {
    const { routeId, results } = session(tap(0), EARNED_HOLD_SEC)
    const held = holdAfter(WEB_WRITE, (sql) => sql.startsWith(WEB_WRITE))
    const web = saveWholeCheckIn({ eventId, routeId, results })
    await vi.waitFor(() => {
      expect(held.sent()).toBe(true)
    })
    expect(await saved(session(tap(1)))).toMatchObject({ outcome: 'kept_newer' })
    expect(await web).toHaveProperty('data')
    expect(held.refused).toEqual([])
    expect(await rowsOf()).toMatchObject([{ results }])
  })

  it('never puts a yes or no over an older session check-in', async () => {
    await saved(session(tap(1)))
    const before = await rowsOf()
    await refused(await put(day(tap(2))), 409, 'session_check_in_exists')
    expect(await rowsOf()).toEqual(before)
  })
})

describe('a stored check-in that no longer reads', () => {
  const broken = async (values: Partial<typeof checkIns.$inferInsert>): Promise<void> => {
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId,
      occurredAt: START,
      results: [{ itemId: 'plank', status: 'unknown' }] as never,
      ...values,
    })
  }

  it('answers an earlier tap the same each time, and keeps the row', async () => {
    await broken({ routeId: ROUTE, updatedAt: new Date(tap(2)) })
    const before = await rowsOf()
    for (let sent = 0; sent < 2; sent += 1) {
      expect(await saved(session(tap(1)))).toEqual({
        outcome: 'kept_newer',
        checkIn: {
          kind: 'session',
          answer: 'didnt',
          routeId: ROUTE,
          results: [],
          checkedInAt: tap(2),
        },
      })
    }
    expect(await rowsOf()).toEqual(before)
  })

  it.each([
    ['a session', ROUTE, session(tap(3))],
    ['a yes or no', null, day(tap(3))],
  ])('is written over by a later tap: %s', async (_, routeId, body) => {
    await broken({ routeId, updatedAt: new Date(tap(2)) })
    expect(await saved(body)).toMatchObject({ outcome: 'saved' })
    expect(await rowsOf()).toMatchObject([{ updatedAt: new Date(tap(3)) }])
    expect(await statusOf()).toBe('completed')
  })

  it('of a session is not written over by a later yes or no', async () => {
    await broken({ routeId: ROUTE, updatedAt: new Date(tap(2)) })
    const before = await rowsOf()
    await refused(await put(day(tap(3))), 409, 'session_check_in_exists')
    expect(await rowsOf()).toEqual(before)
  })
})

describe('text that cannot be stored', () => {
  it.each([
    ['U+0000', 'a\u0000b'],
    ['half a surrogate pair', 'a\ud83d'],
  ])('%s in a note is refused, not a fault', async (_, note) => {
    await refused(await put({ ...day(tap(1)), note }), 400, 'invalid_request')
    const [result] = session(tap(1)).results
    const noted = { ...session(tap(1)), results: [{ ...result!, note }] }
    await refused(await put(noted), 400, 'invalid_request')
    expect(await rowsOf()).toEqual([])
  })
})

describe('a phone whose clock is ahead', () => {
  const ahead = (minutes: number): string =>
    new Date(Date.now() + minutes * MS_PER_MINUTE).toISOString()

  it('by a little: the tap counts as now', async () => {
    const answer = await saved(day(ahead(4)))
    expect(answer.outcome).toBe('saved')
    expect(Date.parse(answer.checkIn.checkedInAt)).toBeLessThanOrEqual(Date.now())
    expect(await rowsOf()).toMatchObject([{ updatedAt: new Date(answer.checkIn.checkedInAt) }])
  })

  it('by more than 5 minutes: refused, and what is stored stays', async () => {
    await refused(await put(day(ahead(6))), 400, 'clock_ahead')
    expect(await rowsOf()).toEqual([])
    await saved(day(tap(1)))
    const before = await rowsOf()
    await refused(await put(session(ahead(6))), 400, 'clock_ahead')
    expect(await rowsOf()).toEqual(before)
  })
})

describe('the event', () => {
  it('moved since the tap still takes its check-in, on its new time', async () => {
    const moved = new Date(START.getTime() + 2 * MS_PER_HOUR)
    await db.update(events).set({ startAt: moved }).where(eq(events.id, eventId))
    expect(await saved(session(tap(1)))).toMatchObject({ outcome: 'saved' })
    expect(await rowsOf()).toMatchObject([{ occurredAt: moved }])
  })

  it.each([
    ['a first check-in', false],
    ['one over an older check-in', true],
  ])('moved between the read and the write: %s is on its new time', async (_, older) => {
    if (older) await saved(day(tap(0)))
    const moved = new Date(START.getTime() + 2 * MS_PER_HOUR)
    const ran = justBefore('select "id" from "event_series"', () =>
      db.update(events).set({ startAt: moved }).where(eq(events.id, eventId)),
    )
    expect(await saved(day(tap(1), 'didnt'))).toMatchObject({ outcome: 'saved' })
    expect(ran()).toBe(true)
    expect(await rowsOf()).toMatchObject([{ occurredAt: moved }])
  })

  it('fixed takes a check-in and stays fixed, its sharing as it was', async () => {
    const id = await seedEvent({ fixed: true, visibility: 'private' })
    await db.update(events).set({ status: 'pending' }).where(eq(events.id, id))
    expect((await put(day(tap(1)), id)).status).toBe(200)
    const [row] = await db.select().from(events).where(eq(events.id, id))
    expect(row).toMatchObject({ fixed: true, visibility: 'private', status: 'completed' })
  })

  it('deleted, never there, or another person’s: the same Not found, nothing written', async () => {
    const theirs = await seedEvent({ userId: OTHER })
    await db.delete(events).where(eq(events.id, eventId))
    const answers = await Promise.all(
      [eventId, randomUUID(), theirs, 'no-id'].map(async (id) => {
        const answer = await put(day(tap(1)), id)
        return [answer.status, await answer.json()] as const
      }),
    )
    expect(answers[0]).toMatchObject([404, { error: { code: 'not_found' } }])
    for (const answer of answers) expect(answer).toEqual(answers[0])
    expect(await db.select().from(checkIns)).toEqual([])
    expect(await statusOf(theirs)).toBe('pending')
  })

  it('deleted between the read and the write is not found, and nothing is written', async () => {
    const ran = justBefore('select "id" from "event_series"', () =>
      db.delete(events).where(eq(events.id, eventId)),
    )
    const answer = await put(day(tap(1)))
    expect(ran()).toBe(true)
    await refused(answer, 404, 'not_found')
    expect(await db.select().from(checkIns)).toEqual([])
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('given to another person between the read and the write is not found, and takes nothing', async () => {
    const ran = justBefore('select "id" from "event_series"', () =>
      db.update(events).set({ userId: OTHER, seriesId: null }).where(eq(events.id, eventId)),
    )
    const answer = await put(day(tap(1)))
    expect(ran()).toBe(true)
    await refused(answer, 404, 'not_found')
    expect(await db.select().from(checkIns)).toEqual([])
    expect(await statusOf()).toBe('pending')
  })

  it.each([
    ['a first check-in', false],
    ['one over an older check-in', true],
  ])('that leaves its series between the read and the write: %s is in none', async (_, older) => {
    if (older) await saved(day(tap(0)))
    const ran = justBefore('select "id" from "event_series"', () =>
      db.update(events).set({ seriesId: null }).where(eq(events.id, eventId)),
    )
    expect(await saved(day(tap(1), 'didnt'))).toMatchObject({ outcome: 'saved' })
    expect(ran()).toBe(true)
    expect(await rowsOf()).toMatchObject([{ seriesId: null, updatedAt: new Date(tap(1)) }])
  })

  it('that loses its time between the read and the write is refused', async () => {
    justBefore('select "id" from "event_series"', () =>
      db.update(events).set({ startAt: null, endAt: null }).where(eq(events.id, eventId)),
    )
    await refused(await put(day(tap(1))), 409, 'no_start_time')
    expect(await rowsOf()).toEqual([])
  })

  it('without a start, or with another plan, is refused', async () => {
    const untimed = await seedEvent({ startAt: null })
    await refused(await put(day(tap(1)), untimed), 409, 'no_start_time')
    const bare = await seedEvent({ details: [] })
    await refused(await put(session(tap(1)), bare), 409, 'plan_mismatch')
    expect(await db.select().from(checkIns)).toEqual([])
  })
})

describe('who is asking', () => {
  it('another person’s token finds no event, and touches nothing', async () => {
    await saved(day(tap(1)))
    const before = await rowsOf()
    const theirs = (await tokenFor(OTHER)).token
    await refused(await put(day(tap(2), 'didnt'), eventId, theirs), 404, 'not_found')
    expect(await rowsOf()).toEqual(before)
    expect(await statusOf()).toBe('completed')
  })

  it('no token, an unknown, expired, revoked or another kind of one: 401, nothing written', async () => {
    const revoked = await tokenFor(OWNER)
    const dead: (string | null)[] = [
      null,
      mintAccessToken(),
      (await tokenFor(OWNER, { expiresInMs: -MS_PER_MINUTE })).token,
      revoked.token,
    ]
    await revokeConnection(OWNER, revoked.grantId)
    for (const [, kind] of NOT_THE_APPS) dead.push((await tokenFor(OWNER, kind)).token)
    for (const bearer of dead) {
      await refused(await put(day(tap(1)), eventId, bearer), 401, 'unauthorized')
    }
    expect(await rowsOf()).toEqual([])
  })
})
