import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The phone app's read routes on a real Postgres (cybond-specs#67,
// docs/agents/api-v1.md), from the Authorization header to the JSON: the token
// row, the queries and the shapes are all the real ones. Another person's rows
// sit where only an owner condition keeps them out, and are seeded first, so a
// read that takes the first row it finds answers theirs.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: vi.fn(),
}))
vi.mock('@/server/google-import/on-read', () => ({ syncAfterRead: vi.fn() }))
vi.mock('@/lib/redis', async (importOriginal) => {
  const open = {
    limit: () => Promise.resolve({ success: true }),
    getRemaining: () => Promise.resolve({ remaining: 1 }),
  }
  return {
    ...(await importOriginal<typeof import('@/lib/redis')>()),
    apiIpRatelimit: open,
    apiBearerRatelimit: open,
    apiReadRatelimit: open,
  }
})

import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import {
  calendarPrefs,
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  oauthTokens,
  users,
} from '@/db/schema'
import { GET as getEvent } from '@/app/api/v1/events/[eventId]/route'
import { GET as getHabits } from '@/app/api/v1/habits/route'
import { GET as getProfile } from '@/app/api/v1/profile/route'
import { GET as getSchedule } from '@/app/api/v1/schedule/route'
import {
  eventSchema,
  habitsSchema,
  profileSchema,
  scheduleSchema,
  type ApiEvent,
  type ApiHabits,
  type ApiProfile,
  type ApiSchedule,
} from '@/lib/api-v1/contract'
import { wholeEventResults } from '@/lib/day-check-in'
import { hashSecret, mintAccessToken } from '@/server/oauth/crypto'
import { revokeConnection } from '@/server/oauth/store'
import { resetDatabase } from '../e2e/support/database'
import { NOT_THE_APPS, seedTokenClients, tokenFor } from './support/app-token'

const OWNER = '1a000000-0000-4000-8000-00000000001a'
const OTHER = '1b000000-0000-4000-8000-00000000001b'
const DAY = '2027-05-10'
const DAY_START = new Date(`${DAY}T09:00:00Z`)
const DAY_END = new Date(`${DAY}T10:00:00Z`)
const MS_PER_HOUR = 3_600_000
const CHECKED_AT = new Date('2027-05-10T10:30:00.250Z')

function request(path: string, token?: string): Request {
  return new Request(`https://cybond.example.test/api/v1${path}`, {
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  })
}

async function askEvent(eventId: string, token?: string): Promise<Response> {
  return getEvent(request(`/events/${eventId}`, token), { params: Promise.resolve({ eventId }) })
}

type NewEvent = Partial<typeof events.$inferInsert>
async function seedEvent(userId: string, values: NewEvent = {}): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({ userId, title: 'Seeded', startAt: DAY_START, endAt: DAY_END, ...values })
    .returning({ id: events.id })
  return row!.id
}

let mine = ''
let theirs = ''
let mySeries = ''
let myToken = ''
let theirToken = ''

/** Every read route, asked with one token. */
const ROUTES: readonly (readonly [string, (token?: string) => Promise<Response>])[] = [
  ['profile', (token) => getProfile(request('/profile', token))],
  ['schedule', (token) => getSchedule(request(`/schedule?from=${DAY}&to=${DAY}`, token))],
  ['habits', (token) => getHabits(request('/habits', token))],
  ['events/{eventId}', (token) => askEvent(mine, token)],
]

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OTHER, email: 'pg-api-other@example.test', name: 'Other', timezone: 'Asia/Tokyo' },
    { id: OWNER, email: 'pg-api-owner@example.test', name: 'Owner', timezone: 'Europe/Paris' },
  ])
  await seedTokenClients()
  const series = async (userId: string, title: string): Promise<string> => {
    const [row] = await db
      .insert(eventSeries)
      .values({ userId, title, freq: 'weekly', startMinutes: 600, durationMin: 60, tracked: true })
      .returning({ id: eventSeries.id })
    return row!.id
  }
  await series(OTHER, 'Their habit')
  mySeries = await series(OWNER, 'My habit')
  theirs = await seedEvent(OTHER, { title: 'Theirs' })
  mine = await seedEvent(OWNER, {
    title: 'Mine\n<b>typed</b>',
    visibility: 'private',
    fixed: true,
    color: 'teal',
  })
  // Theirs, planted on MY event's series: only the owner condition keeps it out of my count.
  const now = new Date()
  await seedEvent(OTHER, { seriesId: mySeries, startAt: now, status: 'completed' })
  await seedEvent(OWNER, { seriesId: mySeries, startAt: now, status: 'completed' })
  const answer = { occurredAt: CHECKED_AT, updatedAt: CHECKED_AT }
  await db.insert(checkIns).values([
    { ...answer, userId: OTHER, eventId: theirs, results: wholeEventResults('didnt', 'Theirs') },
    { ...answer, userId: OWNER, eventId: mine, results: wholeEventResults('did', 'Mine') },
  ])
})

beforeEach(async () => {
  myToken = (await tokenFor(OWNER)).token
  theirToken = (await tokenFor(OTHER)).token
})

describe('the reminder fields', () => {
  const profileOf = async (token: string): Promise<ApiProfile> => {
    const answer = await getProfile(request('/profile', token))
    return profileSchema.strict().parse(await answer.json()) as ApiProfile
  }

  afterAll(async () => {
    await db.delete(calendarPrefs)
  })

  it('has reminders off for a person with no preferences row, whatever another chose', async () => {
    await db.insert(calendarPrefs).values({ userId: OTHER, remindersEnabled: true, use24h: true })
    await expect(profileOf(myToken)).resolves.toMatchObject({
      remindersEnabled: false,
      use24h: false,
    })
    await expect(profileOf(theirToken)).resolves.toMatchObject({
      remindersEnabled: true,
      use24h: true,
    })
  })

  it.each([true, false])('answers the person’s own switch: %s', async (remindersEnabled) => {
    await db
      .insert(calendarPrefs)
      .values({ userId: OWNER, remindersEnabled })
      .onConflictDoUpdate({ target: calendarPrefs.userId, set: { remindersEnabled } })
    await expect(profileOf(myToken)).resolves.toMatchObject({ remindersEnabled })
  })

  it.each([
    ['none', null, false],
    ['at the start', 0, false],
    ['ahead', 15, false],
    ['on an all-day event', 30, true],
  ])('answers the lead time as stored: %s', async (_, remindMinutesBefore, allDay) => {
    const day = '2027-07-01'
    const id = await seedEvent(OWNER, {
      startAt: new Date(`${day}T09:00:00Z`),
      endAt: new Date(`${day}T10:00:00Z`),
      remindMinutesBefore,
      allDay,
    })
    const one = eventSchema.strict().parse(await (await askEvent(id, myToken)).json())
    expect(one).toMatchObject({ remindMinutesBefore, allDay })
    const answer = await getSchedule(request(`/schedule?from=${day}&to=${day}`, myToken))
    const { events: found } = scheduleSchema.strict().parse(await answer.json())
    expect(found).toMatchObject([{ id, remindMinutesBefore, allDay }])
    await db.delete(events).where(eq(events.id, id))
  })
})

describe('the reads answer the token’s person and nobody else', () => {
  it('profile', async () => {
    const answer = await getProfile(request('/profile', myToken))
    expect(answer.status).toBe(200)
    const profile = profileSchema.strict().parse(await answer.json()) as ApiProfile
    expect(profile).toMatchObject({ name: 'Owner', timeZone: 'Europe/Paris', use24h: false })
    const other = await getProfile(request('/profile', theirToken))
    expect(await other.json()).toMatchObject({ name: 'Other', timeZone: 'Asia/Tokyo' })
  })

  it('profile, with one id for each person at every sign-in', async () => {
    const idFor = async (token: string): Promise<string> => {
      const answer = await getProfile(request('/profile', token))
      return profileSchema.parse(await answer.json()).id
    }
    const again = (await tokenFor(OWNER)).token
    expect(again).not.toBe(myToken)
    const [mine, mineAgain, theirs] = await Promise.all([myToken, again, theirToken].map(idFor))
    expect(mineAgain).toBe(mine)
    expect(theirs).not.toBe(mine)
    for (const id of [mine, theirs]) {
      expect(id).not.toContain(OWNER)
      expect(id).not.toContain(OTHER)
    }
    const asked = await getProfile(request(`/profile?id=${OTHER}`, myToken))
    expect(asked.status).toBe(400)
  })

  it('schedule, with my check-in to the millisecond and my title as typed', async () => {
    const answer = await getSchedule(request(`/schedule?from=${DAY}&to=${DAY}`, myToken))
    const schedule = scheduleSchema.strict().parse(await answer.json()) as ApiSchedule
    expect(schedule).toMatchObject({ timeZone: 'Europe/Paris', truncated: false })
    expect(schedule.events).toHaveLength(1)
    expect(schedule.events[0]).toMatchObject({
      id: mine,
      title: 'Mine\n<b>typed</b>',
      localDate: DAY,
      fixed: true,
      color: 'teal',
      checkIn: { kind: 'day', answer: 'did', note: 'Mine', checkedInAt: CHECKED_AT.toISOString() },
    })
  })

  it('one event, and nothing that tells a viewer how it is shared', async () => {
    const answer = await askEvent(mine, myToken)
    const event = eventSchema.strict().parse(await answer.json()) as ApiEvent
    expect(event).toMatchObject({ id: mine, color: 'teal', plan: null, checkIn: { note: 'Mine' } })
    expect(Object.keys(event)).not.toContain('visibility')
  })

  it('habits: my series, counting my occurrences only', async () => {
    const answer = await getHabits(request('/habits', myToken))
    const { habits } = habitsSchema.strict().parse(await answer.json()) as ApiHabits
    expect(habits).toHaveLength(1)
    expect(habits[0]).toMatchObject({ id: mySeries, title: 'My habit', completedThisWeek: 1 })
  })

  it('another person’s event answers exactly like a missing one', async () => {
    const foreign = await askEvent(theirs, myToken)
    const missing = await askEvent(randomUUID(), myToken)
    expect(foreign.status).toBe(404)
    expect(missing.status).toBe(404)
    expect(await foreign.json()).toEqual(await missing.json())
    expect([...foreign.headers]).toEqual([...missing.headers])
  })
})

describe('the colour of an imported event’s Google calendar', () => {
  const IMPORT_DAY = '2027-06-14'
  const CALENDAR = 'shared@group.calendar.google.test'
  const MINE_HEX = '#0b8043'
  const THEIR_HEX = '#d50000'
  const at = (hour: number): { startAt: Date; endAt: Date } => ({
    startAt: new Date(`${IMPORT_DAY}T${String(hour).padStart(2, '0')}:00:00Z`),
    endAt: new Date(`${IMPORT_DAY}T${String(hour + 1).padStart(2, '0')}:00:00Z`),
  })
  let expected: (readonly [string, string | null, string | null])[] = []

  async function link(
    userId: string,
    googleEventId: string,
    target: { readonly eventId: string } | { readonly seriesId: string },
  ): Promise<void> {
    await db.insert(googleEventLinks).values({
      userId,
      calendarId: CALENDAR,
      googleEventId,
      etag: '"1"',
      kind: 'eventId' in target ? 'event' : 'series',
      ...target,
    })
  }

  beforeAll(async () => {
    // One calendar id in two colours, one per person.
    await db.insert(googleImportCalendars).values(
      [
        { userId: OTHER, backgroundColor: THEIR_HEX },
        { userId: OWNER, backgroundColor: MINE_HEX },
      ].map((row) => ({
        ...row,
        calendarId: CALENDAR,
        summary: 'Shared',
        accessRole: 'owner' as const,
      })),
    )
    const [series] = await db
      .insert(eventSeries)
      .values({
        userId: OWNER,
        title: 'Standup',
        freq: 'weekly',
        startMinutes: 600,
        durationMin: 60,
      })
      .returning({ id: eventSeries.id })
    const oneOff = await seedEvent(OWNER, at(8))
    const session = await seedEvent(OWNER, { ...at(9), seriesId: series!.id })
    const own = await seedEvent(OWNER, { ...at(10), color: 'teal' })
    const allDay = await seedEvent(OWNER, { ...at(11), allDay: true })
    const ordinary = await seedEvent(OWNER, at(12))
    const linkedByThem = await seedEvent(OWNER, at(13))
    await link(OWNER, 'one-off', { eventId: oneOff })
    await link(OWNER, 'master', { seriesId: series!.id })
    await link(OWNER, 'own', { eventId: own })
    await link(OWNER, 'all-day', { eventId: allDay })
    // Theirs, naming MY event: only the owner condition keeps their colour off it.
    await link(OTHER, 'planted', { eventId: linkedByThem })
    expected = [
      [oneOff, null, MINE_HEX],
      [session, null, MINE_HEX],
      [own, 'teal', null],
      [allDay, null, MINE_HEX],
      [ordinary, null, null],
      [linkedByThem, null, null],
    ]
  })

  it('is answered in the schedule and on each event, from my calendars only', async () => {
    const path = `/schedule?from=${IMPORT_DAY}&to=${IMPORT_DAY}`
    const answer = await getSchedule(request(path, myToken))
    const { events: found } = scheduleSchema.strict().parse(await answer.json()) as ApiSchedule
    expect(found.map(({ id, color, colorHex }) => [id, color, colorHex])).toEqual(expected)
    for (const [id, color, colorHex] of expected) {
      const one = await askEvent(id, myToken)
      expect(await one.json()).toMatchObject({ id, color, colorHex })
    }
  })
})

describe.each(ROUTES)('%s: whose token opens it', (_, ask) => {
  it('refuses no token, an unknown, an expired and a revoked one, all alike', async () => {
    const expired = await tokenFor(OWNER, { expiresInMs: -MS_PER_HOUR })
    const revoked = await tokenFor(OWNER)
    await db
      .update(oauthTokens)
      .set({ revokedAt: new Date(), revokedReason: 'client_revoked' })
      .where(eq(oauthTokens.tokenHash, hashSecret(revoked.token)))
    for (const token of [undefined, mintAccessToken(), expired.token, revoked.token]) {
      const answer = await ask(token)
      expect(answer.status).toBe(401)
      expect(answer.headers.get('Location')).toBeNull()
      expect(await answer.json()).toEqual({
        error: { code: 'unauthorized', message: 'Sign in again' },
      })
    }
  })

  it.each(NOT_THE_APPS)('refuses %s like an unknown one', async (_name, kind) => {
    const answer = await ask((await tokenFor(OWNER, kind)).token)
    const unknown = await ask(mintAccessToken())
    expect(answer.status).toBe(401)
    expect([...answer.headers]).toEqual([...unknown.headers])
    expect(await answer.json()).toEqual(await unknown.json())
  })

  it('closes to a token when its connection is disconnected', async () => {
    const { token, grantId } = await tokenFor(OWNER)
    expect((await ask(token)).status).toBe(200)
    expect(await revokeConnection(OWNER, grantId)).toBe(true)
    expect((await ask(token)).status).toBe(401)
  })
})
