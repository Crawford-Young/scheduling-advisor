import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The phone app's friends routes on a real Postgres (docs/agents/api-v1.md),
// from the Authorization header to the rows: what a friend's week holds, that
// every id which names no friend of the caller answers the same, and which rows
// each write reaches. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: vi.fn(),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }))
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
    apiWriteRatelimit: open,
  }
})

import { randomUUID } from 'node:crypto'
import { POST as accept } from '@/app/api/v1/friends/[friendshipId]/accept/route'
import { POST as decline } from '@/app/api/v1/friends/[friendshipId]/decline/route'
import { DELETE as remove } from '@/app/api/v1/friends/[friendshipId]/route'
import { GET as week } from '@/app/api/v1/friends/[friendshipId]/week/route'
import { GET as list } from '@/app/api/v1/friends/route'
import { db } from '@/db'
import { events, friendships, users } from '@/db/schema'
import { friendWeekSchema, friendsSchema, type ApiFriendWeek } from '@/lib/api-v1/contract'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { API_RESOURCE } from '@/server/oauth/config'
import { getProfileWeekEvents } from '@/server/queries/profile'
import { resetDatabase } from '../e2e/support/database'
import { NOT_THE_APPS, seedTokenClients, tokenFor } from './support/app-token'

const VIEWER = '71000000-0000-4000-8000-000000000071'
const FRIEND = '72000000-0000-4000-8000-000000000072'
const THIRD = '73000000-0000-4000-8000-000000000073'
const FRIENDSHIP = '74000000-0000-4000-8000-000000000074'
const ZONE = 'America/Chicago'
const SUNDAY = '2027-01-10'
const WEDNESDAY = '2027-01-13'
const SUNDAY_BEFORE = '2027-01-03'
const SATURDAY_BEFORE = '2027-01-09'
const HTTP_OK = 200
const HTTP_NOT_FOUND = 404
const HTTP_UNAUTHORIZED = 401

type Status = 'pending' | 'accepted'
type FriendRoute = (
  req: Request,
  context: { readonly params: Promise<{ readonly friendshipId: string }> },
) => Promise<Response>

let token = ''

function request(path: string, method = 'GET', bearer = token): Request {
  return new Request(`${API_RESOURCE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${bearer}` },
  })
}

function ask(
  route: FriendRoute,
  friendshipId: string,
  segment: string,
  method: string,
  bearer = token,
): Promise<Response> {
  return route(request(`/friends/${friendshipId}${segment}`, method, bearer), {
    params: Promise.resolve({ friendshipId }),
  })
}

const askWeek = (id: string, date = WEDNESDAY, zone = ZONE, bearer = token): Promise<Response> =>
  ask(week, id, `/week?week=${date}&timeZone=${zone}`, 'GET', bearer)
const askAccept = (id: string): Promise<Response> => ask(accept, id, '/accept', 'POST')
const askDecline = (id: string): Promise<Response> => ask(decline, id, '/decline', 'POST')
const askRemove = (id: string): Promise<Response> => ask(remove, id, '', 'DELETE')

async function befriend(
  requesterId: string,
  addresseeId: string,
  status: Status,
  id: string = randomUUID(),
): Promise<string> {
  await db.insert(friendships).values({ id, requesterId, addresseeId, status })
  return id
}

async function readWeek(answer: Response): Promise<ApiFriendWeek> {
  expect(answer.status).toBe(HTTP_OK)
  return friendWeekSchema.parse(await answer.json())
}

/** All of an answer a client can tell from another. */
async function whole(answer: Response): Promise<object> {
  return {
    status: answer.status,
    headers: Object.fromEntries(answer.headers),
    body: await answer.text(),
  }
}

/** The website's week as JSON would carry it, in start order. */
async function websiteWeek(zone = ZONE, start = SUNDAY): Promise<unknown[]> {
  const rows = [...(await getProfileWeekEvents(VIEWER, FRIEND, start, zone))]
  rows.sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
  return JSON.parse(JSON.stringify(rows)) as unknown[]
}

/** Kind and times of each event, in an order equal starts cannot change. */
function timesOf(week: readonly unknown[]): string[] {
  return (week as ApiFriendWeek['events'])
    .map(({ kind, startAt, endAt }) => `${startAt} ${endAt} ${kind}`)
    .sort()
}

const iso = (time: string): string => new Date(time).toISOString()

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: VIEWER, email: 'pg-fr-1@example.test', name: 'Viewer', username: 'pg_fr_1' },
    { id: FRIEND, email: 'pg-fr-2@example.test', name: 'Friend', username: 'pg_fr_2' },
    { id: THIRD, email: 'pg-fr-3@example.test', name: 'Third', username: null },
  ])
  await seedTokenClients()
  token = (await tokenFor(VIEWER)).token
})

beforeEach(async () => {
  await db.delete(events)
  await db.delete(friendships)
})

const LEVELS = ['public', 'friends', 'busy', 'private'] as const

function blocks(level: string, shared: boolean): DetailBlock[] {
  const mark = shared ? 'shared' : 'kept'
  return [{ id: `${level}-${mark}`, kind: 'note', text: `${level} ${mark} note`, shared }]
}

/** One event for each sharing level, once with every part shared and once with none. */
async function addEveryLevel(): Promise<void> {
  const rows = LEVELS.flatMap((visibility, index) =>
    [true, false].map((shared) => {
      const mark = shared ? 'shared' : 'kept'
      const hour = String(10 + index).padStart(2, '0')
      return {
        userId: FRIEND,
        title: `${visibility} ${mark} title`,
        visibility,
        startAt: new Date(`2027-01-1${shared ? 2 : 3}T${hour}:00:00Z`),
        endAt: new Date(`2027-01-1${shared ? 2 : 3}T${hour}:30:00Z`),
        location: `${visibility} ${mark} place`,
        locationVisible: shared,
        description: `${visibility} ${mark} text`,
        descriptionVisible: shared,
        details: [...blocks(visibility, true), ...blocks(visibility, false)],
      }
    }),
  )
  await db.insert(events).values(rows)
}

describe('a friend’s week', () => {
  beforeEach(async () => {
    await befriend(FRIEND, VIEWER, 'accepted', FRIENDSHIP)
  })

  it('is what the website’s query gives this viewer, less the id of a busy time', async () => {
    await addEveryLevel()

    const body = await readWeek(await askWeek(FRIENDSHIP))

    const website = (await websiteWeek()) as { kind: string; id?: string }[]
    expect(website).toHaveLength(6)
    expect(body).toEqual({
      friend: { friendshipId: FRIENDSHIP, username: 'pg_fr_2', name: 'Friend', image: null },
      timeZone: ZONE,
      weekStart: SUNDAY,
      weekEnd: '2027-01-16',
      events: website.map(({ id, ...event }) => (event.kind === 'busy' ? event : { id, ...event })),
    })
  })

  it('sends nothing that is not shared, anywhere in the body', async () => {
    await addEveryLevel()

    const raw = await (await askWeek(FRIENDSHIP)).text()

    expect(raw).toContain('friends shared title')
    expect(raw).toContain('friends kept title')
    expect(raw).toContain('friends shared place')
    expect(raw).toContain('friends shared text')
    expect(raw).toContain('friends shared note')
    for (const part of ['kept place', 'kept text', 'kept note']) expect(raw).not.toContain(part)
    for (const word of ['busy shared', 'busy kept', 'private', FRIEND, 'example.test']) {
      expect(raw).not.toContain(word)
    }
    const answered = friendWeekSchema.parse(JSON.parse(raw))
    const busy = answered.events.filter(({ kind }) => kind === 'busy')
    expect(busy).toHaveLength(2)
    for (const event of busy)
      expect(Object.keys(event).sort()).toEqual(['endAt', 'kind', 'startAt'])
  })

  it('is never cached, as every other answer', async () => {
    expect((await askWeek(FRIENDSHIP)).headers.get('Cache-Control')).toBe('no-store')
    expect((await list(request('/friends'))).headers.get('Cache-Control')).toBe('no-store')
  })

  it.each([
    ['west', 'America/Los_Angeles', '2027-01-10T08:00:00.000Z', '2027-01-11T07:59:00.000Z'],
    ['east', 'Asia/Tokyo', '2027-01-09T15:00:00.000Z', '2027-01-10T14:59:00.000Z'],
  ])('puts an all-day event on its own day %s of UTC', async (_, zone, startAt, endAt) => {
    // Sunday the 10th in UTC: the first day of the week in both zones.
    await db.insert(events).values({
      userId: FRIEND,
      title: 'Trip',
      visibility: 'friends',
      allDay: true,
      startAt: new Date('2027-01-10T00:00:00Z'),
      endAt: new Date('2027-01-10T23:59:00Z'),
    })

    const body = await readWeek(await askWeek(FRIENDSHIP, WEDNESDAY, zone))

    expect(body.events).toEqual(await websiteWeek(zone))
    expect(body.events).toMatchObject([{ kind: 'public', allDay: true, startAt, endAt }])
    const before = await readWeek(await askWeek(FRIENDSHIP, SATURDAY_BEFORE, zone))
    expect(before.events).toEqual(await websiteWeek(zone, SUNDAY_BEFORE))
  })

  it('holds what the website’s query holds of events that cross either end of the week', async () => {
    const crossing = [
      ['2027-01-10T05:00:00Z', '2027-01-10T08:00:00Z'],
      ['2027-01-17T05:00:00Z', '2027-01-17T08:00:00Z'],
    ] as const
    await db.insert(events).values(
      crossing.flatMap(([startAt, endAt]) =>
        (['friends', 'busy'] as const).map((visibility) => ({
          userId: FRIEND,
          title: 'Night shift',
          visibility,
          startAt: new Date(startAt),
          endAt: new Date(endAt),
        })),
      ),
    )

    for (const [day, start] of [
      [SATURDAY_BEFORE, SUNDAY_BEFORE],
      [WEDNESDAY, SUNDAY],
    ] as const) {
      const body = await readWeek(await askWeek(FRIENDSHIP, day))
      const website = await websiteWeek(ZONE, start)
      expect(website.length).toBeGreaterThan(0)
      expect(timesOf(body.events)).toEqual(timesOf(website))
    }
    // Running in from the week before: a time that is shown in full, and one that is only busy.
    const { events: middle } = await readWeek(await askWeek(FRIENDSHIP))
    expect(timesOf(middle.filter(({ startAt }) => startAt === iso(crossing[0][0])))).toEqual(
      ['busy', 'public'].map((kind) => `${iso(crossing[0][0])} ${iso(crossing[0][1])} ${kind}`),
    )
  })
})

describe('an id that names no friend of the caller', () => {
  it('answers one and the same 404, whatever is behind it', async () => {
    await addEveryLevel()
    const others = await befriend(FRIEND, THIRD, 'accepted')
    const answers = new Map<string, object>()
    answers.set('never was', await whole(await askWeek(randomUUID())))
    answers.set('someone else’s', await whole(await askWeek(others)))
    answers.set('malformed', await whole(await askWeek('nope')))
    const sent = await befriend(VIEWER, FRIEND, 'pending')
    answers.set('pending, sent', await whole(await askWeek(sent)))
    await db.delete(friendships)
    const received = await befriend(FRIEND, VIEWER, 'pending')
    answers.set('pending, received', await whole(await askWeek(received)))
    expect((await askAccept(received)).status).toBe(HTTP_OK)
    expect((await askWeek(received)).status).toBe(HTTP_OK)
    expect((await askRemove(received)).status).toBe(HTTP_OK)
    answers.set('ended', await whole(await askWeek(received)))
    const nameless = await befriend(VIEWER, THIRD, 'accepted')
    answers.set('no username, so no profile page', await whole(await askWeek(nameless)))

    const [first] = answers.values()
    expect(first).toMatchObject({
      status: HTTP_NOT_FOUND,
      headers: { 'cache-control': 'no-store' },
    })
    for (const [name, answer] of answers) expect(answer, name).toEqual(first)
  })

  it.each([
    ['accept', askAccept],
    ['decline', askDecline],
    ['remove', askRemove],
  ])('%s answers that 404 too, and changes no row', async (name, write) => {
    const missing = await whole(await write(randomUUID()))
    expect(missing).toEqual(await whole(await askWeek(randomUUID())))
    const wrong: [string, string, Status][] = [
      [FRIEND, THIRD, 'pending'],
      [FRIEND, THIRD, 'accepted'],
      [VIEWER, FRIEND, 'pending'],
    ]
    if (name === 'accept') wrong.push([VIEWER, FRIEND, 'accepted'])
    if (name === 'decline') wrong.push([FRIEND, VIEWER, 'accepted'])
    if (name === 'remove') wrong.push([FRIEND, VIEWER, 'pending'])
    for (const [from, to, status] of wrong) {
      await db.delete(friendships)
      const id = await befriend(from, to, status)
      const before = await db.select().from(friendships)
      expect(await whole(await write(id)), `${status} from ${from}`).toEqual(missing)
      expect(await db.select().from(friendships)).toEqual(before)
    }
    expect(await whole(await write('nope'))).toEqual(missing)
  })
})

describe('the writes', () => {
  it('accepts a request once, and says `unchanged` to the same one again', async () => {
    const id = await befriend(FRIEND, VIEWER, 'pending')

    expect(await (await askAccept(id)).json()).toEqual({ outcome: 'accepted' })
    const [row] = await db.select().from(friendships)
    expect(row).toMatchObject({ id, status: 'accepted', respondedAt: expect.any(Date) as Date })
    expect(await (await askAccept(id)).json()).toEqual({ outcome: 'unchanged' })
    expect(await db.select().from(friendships)).toEqual([row])
  })

  it('declines a request, then answers 404', async () => {
    const id = await befriend(FRIEND, VIEWER, 'pending')

    expect(await (await askDecline(id)).json()).toEqual({ outcome: 'declined' })
    expect(await db.select().from(friendships)).toEqual([])
    expect((await askDecline(id)).status).toBe(HTTP_NOT_FOUND)
  })

  it.each([
    ['asked for', VIEWER, FRIEND],
    ['were asked for', FRIEND, VIEWER],
  ])('removes a friendship they %s, then answers 404', async (_, from, to) => {
    const id = await befriend(from, to, 'accepted')

    expect(await (await askRemove(id)).json()).toEqual({ outcome: 'removed' })
    expect(await db.select().from(friendships)).toEqual([])
    expect((await askRemove(id)).status).toBe(HTTP_NOT_FOUND)
  })
})

describe('the list', () => {
  it('holds the caller’s own friends and requests, and no user id or email', async () => {
    const friend = await befriend(FRIEND, VIEWER, 'accepted')
    const incoming = await befriend(THIRD, VIEWER, 'pending')
    await befriend(FRIEND, THIRD, 'accepted')

    const raw = await (await list(request('/friends'))).text()

    expect(friendsSchema.parse(JSON.parse(raw))).toEqual({
      friends: [{ friendshipId: friend, username: 'pg_fr_2', name: 'Friend', image: null }],
      incoming: [
        {
          friendshipId: incoming,
          username: null,
          name: 'Third',
          image: null,
          requestedAt: expect.any(String) as string,
        },
      ],
      outgoing: [],
    })
    for (const hidden of [VIEWER, FRIEND, THIRD, 'example.test']) expect(raw).not.toContain(hidden)
    const { token: theirs } = await tokenFor(THIRD)
    expect(await (await list(request('/friends', 'GET', theirs))).json()).toMatchObject({
      friends: [{ name: 'Friend' }],
      incoming: [],
      outgoing: [{ friendshipId: incoming, name: 'Viewer' }],
    })
  })
})

it.each(NOT_THE_APPS)('%s opens none of them', async (_, kind) => {
  const id = await befriend(FRIEND, VIEWER, 'accepted', FRIENDSHIP)
  const { token: other } = await tokenFor(VIEWER, kind)
  const answers = await Promise.all([
    list(request('/friends', 'GET', other)),
    askWeek(id, WEDNESDAY, ZONE, other),
    ask(accept, id, '/accept', 'POST', other),
    ask(decline, id, '/decline', 'POST', other),
    ask(remove, id, '', 'DELETE', other),
  ])
  expect(answers.map(({ status }) => status)).toEqual(answers.map(() => HTTP_UNAUTHORIZED))
  expect(await db.select().from(friendships)).toHaveLength(1)
})
