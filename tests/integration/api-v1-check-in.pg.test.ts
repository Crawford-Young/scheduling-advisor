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
import { checkIns, events, eventSeries, oauthClients, oauthTokens, users } from '@/db/schema'
import {
  saveCheckInResponseSchema,
  type SaveCheckInRequest,
  type SaveDayCheckInRequest,
  type SaveSessionCheckInRequest,
} from '@/lib/api-v1/contract'
import { logger } from '@/lib/logger'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { saveCheckIn } from '@/server/actions/check-ins'
import { API_RESOURCE, MCP_RESOURCE } from '@/server/oauth/config'
import { hashSecret, mintAccessToken } from '@/server/oauth/crypto'
import { revokeConnection, upsertGrant } from '@/server/oauth/store'
import { resetDatabase } from '../e2e/support/database'
import { holdAfter, justBefore, recordSql, restoreFetch } from './support/race'

const OWNER = '67a00000-0000-4000-8000-00000000067a'
const OTHER = '67b00000-0000-4000-8000-00000000067b'
const CLIENT = 'dcr_pg-api-check-in'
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

async function tokenFor(
  userId: string,
  { resource = API_RESOURCE, expiresInMs = MS_PER_HOUR } = {},
): Promise<{ readonly token: string; readonly grantId: string }> {
  const grantId = await upsertGrant({
    userId,
    clientId: CLIENT,
    clientName: 'PG app',
    redirectHost: 'app.example.test',
    scopes: ['cybond.read'],
  })
  const token = mintAccessToken()
  await db.insert(oauthTokens).values({
    id: randomUUID(),
    tokenHash: hashSecret(token),
    kind: 'access',
    grantId,
    userId,
    clientId: CLIENT,
    familyId: randomUUID(),
    scopes: ['cybond.read'],
    resource,
    expiresAt: new Date(Date.now() + expiresInMs),
    familyExpiresAt: new Date(Date.now() + MS_PER_HOUR),
  })
  return { token, grantId }
}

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
  await db
    .insert(oauthClients)
    .values({ id: CLIENT, kind: 'dcr', clientName: 'PG app', redirectUris: ['app.test:/cb'] })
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

describe('against another check-in', () => {
  it('a late tap changes nothing after a newer web check-in, and answers the stored one', async () => {
    const { routeId, results } = session(tap(0), EARNED_HOLD_SEC)
    expect(await saveCheckIn({ eventId, routeId, results })).toHaveProperty('data')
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
      saveCheckIn({ eventId, routeId, results }),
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
    const web = saveCheckIn({ eventId, routeId, results })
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

describe('the event', () => {
  it('moved since the tap still takes its check-in, on its new time', async () => {
    const moved = new Date(START.getTime() + 2 * MS_PER_HOUR)
    await db.update(events).set({ startAt: moved }).where(eq(events.id, eventId))
    expect(await saved(session(tap(1)))).toMatchObject({ outcome: 'saved' })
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

  it('deleted between the read and the write writes nothing', async () => {
    const ran = justBefore('select "id" from "event_series"', () =>
      db.delete(events).where(eq(events.id, eventId)),
    )
    const answer = await put(day(tap(1)))
    expect(ran()).toBe(true)
    expect(answer.ok).toBe(false)
    expect(await db.select().from(checkIns)).toEqual([])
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

  it('no token, an unknown, expired, MCP or revoked one: 401, nothing written', async () => {
    const revoked = await tokenFor(OWNER)
    const dead: readonly (string | null)[] = [
      null,
      mintAccessToken(),
      (await tokenFor(OWNER, { expiresInMs: -MS_PER_MINUTE })).token,
      (await tokenFor(OWNER, { resource: MCP_RESOURCE })).token,
      revoked.token,
    ]
    await revokeConnection(OWNER, revoked.grantId)
    for (const bearer of dead) {
      await refused(await put(day(tap(1)), eventId, bearer), 401, 'unauthorized')
    }
    expect(await rowsOf()).toEqual([])
  })
})
