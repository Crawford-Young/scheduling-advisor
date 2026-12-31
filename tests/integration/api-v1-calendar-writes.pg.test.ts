import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The phone app's calendar writes on a real Postgres (cybond-specs#69,
// docs/agents/api-v1.md), from the Authorization header to the rows: every
// write in both scopes with each of its refusals, a request sent twice, and
// the races Postgres decides. Invented fixtures only.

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
    apiIpRatelimit: open,
    apiBearerRatelimit: open,
    apiReadRatelimit: open,
    apiWriteRatelimit: open,
  }
})

import { randomUUID } from 'node:crypto'
import { asc, eq, inArray } from 'drizzle-orm'
import { DELETE, GET, PATCH } from '@/app/api/v1/events/[eventId]/route'
import { GET as GET_PREVIEW } from '@/app/api/v1/events/[eventId]/series-delete-preview/route'
import { POST } from '@/app/api/v1/events/route'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import {
  apiErrorSchema,
  createEventResponseSchema,
  deleteEventResponseSchema,
  editEventResponseSchema,
  seriesDeletePreviewSchema,
  type CreateEventRequest,
  type EditEventRequest,
} from '@/lib/api-v1/contract'
import { wholeEventResults } from '@/lib/day-check-in'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { resetDatabase } from '../e2e/support/database'
import { NOT_THE_APPS, seedTokenClients, tokenFor } from './support/app-token'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '69a00000-0000-4000-8000-00000000069a'
const OTHER = '69b00000-0000-4000-8000-00000000069b'
const ZONE = 'Europe/Paris'
const NINE = 540
const HOUR = 60
const MS_PER_HOUR = 3_600_000
const MONDAY = 1

/** An hour from `startAt`, as the app sends one. */
const hourAt = (startAt: string) => ({
  startAt,
  endAt: new Date(Date.parse(startAt) + MS_PER_HOUR).toISOString(),
})
// Mondays at 09:00 in Paris. The clock goes forward on Sunday 2031-03-30.
const PAST = '2026-01-05T08:00:00.000Z'
const FIRST = '2031-03-24T08:00:00.000Z'
const SECOND = '2031-03-31T07:00:00.000Z'
const THIRD = '2031-04-07T07:00:00.000Z'
const FIRST_TIME = { ...hourAt(FIRST), allDay: false }
/** The first session an hour later, and somewhere else that day. */
const LATER = hourAt('2031-03-24T09:00:00.000Z')
const ELSEWHERE = hourAt('2031-03-24T13:00:00.000Z')

const plan = (minutes: number): DetailBlock[] => [
  {
    id: 'ex',
    kind: 'exercise',
    shared: false,
    plan: {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: [{ id: 'run', name: 'Run', dose: { kind: 'duration', minutes }, cues: [] }],
        },
      ],
    },
  },
]

let token = ''
let otherToken = ''

interface Sent {
  readonly bearer?: string
  readonly body?: unknown
  readonly query?: string
}
function request(method: string, path: string, { bearer = token, body, query = '' }: Sent) {
  return new Request(`https://cybond.example.test/api/v1/events${path}${query}`, {
    method,
    headers: {
      authorization: `Bearer ${bearer}`,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
}
const at = (eventId: string) => ({ params: Promise.resolve({ eventId }) })

const post = (body: CreateEventRequest, bearer?: string) =>
  POST(request('POST', '', { body, bearer }))
const patch = (eventId: string, body: EditEventRequest, bearer?: string) =>
  PATCH(request('PATCH', `/${eventId}`, { body, bearer }), at(eventId))
const remove = (eventId: string, query: string, bearer?: string) =>
  DELETE(request('DELETE', `/${eventId}`, { query: `?${query}`, bearer }), at(eventId))
const preview = (eventId: string, bearer?: string) =>
  GET_PREVIEW(request('GET', `/${eventId}/series-delete-preview`, { bearer }), at(eventId))

async function read(eventId: string): Promise<unknown> {
  const answer = await GET(request('GET', `/${eventId}`, {}), at(eventId))
  return answer.json()
}

/** Reads the answer of an edit that went through; its event is the one a read answers. */
async function edited(eventId: string, answer: Response) {
  expect(answer.status).toBe(200)
  const data = editEventResponseSchema.parse(await answer.json())
  expect(data.event).toEqual(await read(eventId))
  return data.outcome
}

async function refused(answer: Response, status: number, code: string) {
  const body = apiErrorSchema.parse(await answer.json())
  expect([answer.status, body.error.code]).toEqual([status, code])
  return body
}

/** A refusal that carries the event as a read answers it now. */
async function refusedWithEvent(answer: Response, eventId: string, code: string): Promise<void> {
  const { event } = await refused(answer, 409, code)
  expect(event).toEqual(await read(eventId))
}

const rowOf = async (id: string) => (await db.select().from(events).where(eq(events.id, id)))[0]
const seriesOf = async (id: string) =>
  (await db.select().from(eventSeries).where(eq(eventSeries.id, id)))[0]
const everything = async () => ({
  events: await db.select().from(events).orderBy(asc(events.id)),
  series: await db.select().from(eventSeries).orderBy(asc(eventSeries.id)),
})

const seedEvent = async (values: Partial<typeof events.$inferInsert> = {}): Promise<string> => {
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      title: 'Core',
      startAt: new Date(FIRST_TIME.startAt),
      endAt: new Date(FIRST_TIME.endAt),
      ...values,
    })
    .returning({ id: events.id })
  return row!.id
}

interface SeededSeries {
  readonly id: string
  readonly past: string
  readonly first: string
  readonly second: string
  readonly third: string
}
async function seedSeries(
  values: Partial<typeof eventSeries.$inferInsert> = {},
): Promise<SeededSeries> {
  const [series] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Core',
      freq: 'weekly',
      weekdays: [MONDAY],
      startMinutes: NINE,
      durationMin: HOUR,
      timeZone: ZONE,
      details: plan(5),
      ...values,
    })
    .returning({ id: eventSeries.id })
  const id = series!.id
  const seed = (startAt: string) => {
    const time = hourAt(startAt)
    return seedEvent({
      seriesId: id,
      details: plan(5),
      fixed: values.fixed ?? false,
      startAt: new Date(time.startAt),
      endAt: new Date(time.endAt),
    })
  }
  return {
    id,
    past: await seed(PAST),
    first: await seed(FIRST),
    second: await seed(SECOND),
    third: await seed(THIRD),
  }
}

const startsOf = async (ids: readonly string[]) =>
  Promise.all(ids.map(async (id) => (await rowOf(id))?.startAt?.toISOString()))

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-69-owner@example.test', name: 'Owner', timezone: ZONE },
    { id: OTHER, email: 'pg-69-other@example.test', name: 'Other', timezone: 'Asia/Tokyo' },
  ])
  await seedTokenClients()
})

beforeEach(async () => {
  await db.delete(checkIns)
  await db.delete(events)
  await db.delete(eventSeries)
  // Fresh ones: a grant given again with other scopes ends the tokens before it.
  token = (await tokenFor(OWNER)).token
  otherToken = (await tokenFor(OTHER)).token
})

afterEach(() => restoreFetch())

const EDIT: EditEventRequest = { scope: 'event', timeSeen: FIRST_TIME, title: 'Core and more' }
const MOVE: EditEventRequest = { scope: 'event', timeSeen: FIRST_TIME, ...LATER }

describe('creating an event', () => {
  const asked = (more: Partial<CreateEventRequest> = {}): CreateEventRequest => ({
    id: randomUUID(),
    title: 'Swim',
    ...hourAt(FIRST),
    ...more,
  })

  it('stores what was sent and answers it as a read does', async () => {
    const body = asked({ location: 'Pool', description: 'Easy', color: 'teal', fixed: true })
    const answer = await post(body)
    expect(answer.status).toBe(200)
    const { event } = createEventResponseSchema.parse(await answer.json())
    expect(event).toMatchObject({ ...body, allDay: false, seriesId: null, status: 'pending' })
    expect(event).toEqual(await read(body.id))
    expect(await rowOf(body.id)).toMatchObject({
      userId: OWNER,
      visibility: 'private',
      seriesId: null,
      remindMinutesBefore: null,
      details: [],
    })
  })

  it('stores the first year a request may hold, and nothing in one before it', async () => {
    const first = asked(hourAt('1900-01-01T00:00:00.000Z'))
    const answer = createEventResponseSchema.parse(await (await post(first)).json())
    expect(answer.event).toMatchObject(first)
    const before = await everything()
    for (const startAt of ['0050-01-04T15:00:00.000Z', '1899-12-31T22:00:00.000Z']) {
      await refused(await post(asked(hourAt(startAt))), 400, 'invalid_request')
    }
    expect(await everything()).toEqual(before)
  })

  it("refuses the id of another person's event without telling that there is one", async () => {
    const theirs = await seedEvent({ userId: OTHER, title: 'Private matter', location: 'Hidden' })
    const before = await everything()
    const answer = await post(asked({ id: theirs }))
    const body = await refused(answer, 409, 'not_saved')
    expect(Object.keys(body)).toEqual(['error'])
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message'])
    expect(body.error.message).toBe('The event could not be saved; send it with a new id')
    expect(await everything()).toEqual(before)
  })

  it("refuses the id of the person's own event with other content, and overwrites nothing", async () => {
    const own = await seedEvent({ title: 'Already here' })
    const before = await everything()
    await refusedWithEvent(await post(asked({ id: own })), own, 'already_exists')
    expect(await everything()).toEqual(before)
  })

  it('makes one event of a request sent twice, and answers both as saved', async () => {
    const body = asked()
    const first = await post(body)
    const second = await post(body)
    expect([first.status, second.status]).toEqual([200, 200])
    expect(await second.json()).toEqual(await first.json())
    expect((await everything()).events).toHaveLength(1)
  })

  it('makes one event of a request sent several times at the same moment', async () => {
    const body = asked()
    const answers = await Promise.all(Array.from({ length: 5 }, () => post(body)))
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200])
    expect((await everything()).events).toHaveLength(1)
  })

  it('makes the event again when it is sent again after a delete', async () => {
    const body = asked()
    await post(body)
    await remove(body.id, 'scope=event')
    expect((await post(body)).status).toBe(200)
    expect(await rowOf(body.id)).toMatchObject({ title: 'Swim' })
  })
})

describe('whose token it is', () => {
  it.each(NOT_THE_APPS)('takes no write and no count from %s', async (_name, kind) => {
    const { first } = await seedSeries()
    const before = await everything()
    const { token: bearer } = await tokenFor(OWNER, kind)
    const created = { id: randomUUID(), title: 'Swim', ...hourAt(FIRST) }
    await refused(await post(created, bearer), 401, 'unauthorized')
    await refused(await patch(first, EDIT, bearer), 401, 'unauthorized')
    await refused(await remove(first, 'scope=event', bearer), 401, 'unauthorized')
    await refused(await preview(first, bearer), 401, 'unauthorized')
    expect(await everything()).toEqual(before)
  })

  it("finds nothing of the owner's with another person's token", async () => {
    const { id, first } = await seedSeries()
    const before = await everything()
    const inSeries = { ...EDIT, scope: 'series', seriesSeen: id } as const
    await refused(await patch(first, EDIT, otherToken), 404, 'not_found')
    await refused(await patch(first, inSeries, otherToken), 404, 'not_found')
    await refused(await remove(first, 'scope=event', otherToken), 404, 'not_found')
    const all = `scope=series&seriesSeen=${id}&allowFixed=true`
    await refused(await remove(first, all, otherToken), 404, 'not_found')
    await refused(await preview(first, otherToken), 404, 'not_found')
    expect(await everything()).toEqual(before)
  })
})

describe('changing one event', () => {
  it('changes only the fields that were sent', async () => {
    const id = await seedEvent({ location: 'Hall', description: 'Mat', details: plan(5) })
    const before = await rowOf(id)
    const body = { ...EDIT, color: 'red', location: null } as const
    expect(await edited(id, await patch(id, body))).toBe('saved')
    expect(await rowOf(id)).toEqual({
      ...before,
      title: EDIT.title,
      color: 'red',
      location: null,
      updatedAt: expect.any(Date),
    })
  })

  it('moves a session alone, and reminds again', async () => {
    const { first, second } = await seedSeries()
    await db
      .update(events)
      .set({ remindMinutesBefore: 10, reminderSentAt: new Date() })
      .where(eq(events.id, first))
    expect(await edited(first, await patch(first, MOVE))).toBe('saved')
    expect(await rowOf(first)).toMatchObject({
      startAt: new Date(LATER.startAt),
      endAt: new Date(LATER.endAt),
      reminderSentAt: null,
      movedFromAt: new Date(FIRST),
      details: plan(5),
    })
    expect(await startsOf([second])).toEqual([SECOND])
  })

  it('answers the calendar colour of an imported event, until it has its own', async () => {
    const calendarId = 'swim@group.calendar.google.test'
    const id = await seedEvent()
    await db.insert(googleImportCalendars).values({
      userId: OWNER,
      calendarId,
      summary: 'Swim',
      accessRole: 'owner',
      backgroundColor: '#0b8043',
    })
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId,
      googleEventId: 'swim',
      etag: '"1"',
      kind: 'event',
      eventId: id,
    })
    const answerOf = async (answer: Response) => (await answer.json()) as unknown
    expect(await answerOf(await patch(id, EDIT))).toMatchObject({
      outcome: 'saved',
      event: { color: null, colorHex: '#0b8043' },
    })
    const old = { ...FIRST_TIME, ...ELSEWHERE }
    expect(await answerOf(await patch(id, { ...EDIT, ...LATER, timeSeen: old }))).toMatchObject({
      error: { code: 'event_changed' },
      event: { color: null, colorHex: '#0b8043' },
    })
    expect(await answerOf(await patch(id, { ...EDIT, color: 'red' }))).toMatchObject({
      outcome: 'saved',
      event: { color: 'red', colorHex: null },
    })
  })

  it('takes a move sent twice as done, and writes nothing the second time', async () => {
    const id = await seedEvent()
    await patch(id, MOVE)
    const after = await everything()
    expect(await edited(id, await patch(id, MOVE))).toBe('unchanged')
    expect(await everything()).toEqual(after)
  })

  it('answers the event as it is now when it moved elsewhere since', async () => {
    const id = await seedEvent({
      startAt: new Date(ELSEWHERE.startAt),
      endAt: new Date(ELSEWHERE.endAt),
    })
    const before = await everything()
    await refusedWithEvent(await patch(id, MOVE), id, 'event_changed')
    await refusedWithEvent(await patch(id, EDIT), id, 'event_changed')
    expect(await everything()).toEqual(before)
  })

  it('leaves a fixed event alone until the person confirmed it', async () => {
    const id = await seedEvent({ fixed: true })
    const before = await everything()
    await refused(await patch(id, MOVE), 409, 'event_fixed')
    await refused(await patch(id, EDIT), 409, 'event_fixed')
    expect(await everything()).toEqual(before)
    expect(await edited(id, await patch(id, { ...MOVE, allowFixed: true }))).toBe('saved')
    expect(await rowOf(id)).toMatchObject({ fixed: true, startAt: new Date(LATER.startAt) })
    const unlock = { scope: 'event', timeSeen: { ...LATER, allDay: false }, fixed: false } as const
    expect(await edited(id, await patch(id, unlock))).toBe('saved')
    expect(await rowOf(id)).toMatchObject({ fixed: false })
  })

  it('gives an event without a time its first one', async () => {
    const id = await seedEvent({ startAt: null, endAt: null })
    const timeSeen = { startAt: null, endAt: null, allDay: false }
    expect(await edited(id, await patch(id, { ...MOVE, timeSeen }))).toBe('saved')
    expect(await startsOf([id])).toEqual([LATER.startAt])
  })

  it('answers not_found for an event that is gone', async () => {
    await refused(await patch(randomUUID(), MOVE), 404, 'not_found')
  })

  it('refuses a move that finds another one just before its write', async () => {
    const id = await seedEvent()
    const ran = justBefore('update "events"', () => patch(id, { ...MOVE, ...ELSEWHERE }))
    const answer = await patch(id, MOVE)
    expect(ran()).toBe(true)
    await refusedWithEvent(answer, id, 'event_changed')
    expect(await startsOf([id])).toEqual([ELSEWHERE.startAt])
  })

  it('refuses a change that finds the event fixed just before its write', async () => {
    const id = await seedEvent()
    const ran = justBefore('update "events"', () =>
      db.update(events).set({ fixed: true }).where(eq(events.id, id)),
    )
    const answer = await patch(id, EDIT)
    expect(ran()).toBe(true)
    await refused(answer, 409, 'event_fixed')
    expect(await rowOf(id)).toMatchObject({ title: 'Core' })
  })

  it('lets one of two different moves at the same moment through', async () => {
    const id = await seedEvent()
    const answers = await Promise.all([patch(id, MOVE), patch(id, { ...MOVE, ...ELSEWHERE })])
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409])
    const winner = answers[0]!.status === 200 ? LATER : ELSEWHERE
    expect(await startsOf([id])).toEqual([winner.startAt])
  })
})

describe('the reminder lead time in a write answer', () => {
  it.each([null, 0, 15])('is the stored one, which the write leaves: %s', async (lead) => {
    const id = await seedEvent({ remindMinutesBefore: lead })
    const answer = await patch(id, EDIT)
    expect(answer.status).toBe(200)
    expect(await answer.json()).toMatchObject({ event: { remindMinutesBefore: lead } })
    const stale = await patch(id, { ...MOVE, timeSeen: { ...FIRST_TIME, ...LATER } })
    expect(await stale.json()).toMatchObject({ event: { remindMinutesBefore: lead } })
    expect(await rowOf(id)).toMatchObject({ remindMinutesBefore: lead })
  })

  it('refuses a write that sends it, or the switch', async () => {
    const id = await seedEvent({})
    const before = await everything()
    for (const extra of [{ remindMinutesBefore: 5 }, { remindersEnabled: true }]) {
      await refused(await patch(id, { ...EDIT, ...extra }), 400, 'invalid_request')
    }
    expect(await everything()).toEqual(before)
  })
})

describe('changing all in series', () => {
  const inSeries = (id: string, body: EditEventRequest): EditEventRequest => ({
    ...body,
    scope: 'series',
    seriesSeen: id,
  })

  it('moves the upcoming sessions and the rule on the wall clock, over a clock change', async () => {
    const { id, past, first, second, third } = await seedSeries()
    expect(await edited(first, await patch(first, inSeries(id, MOVE)))).toBe('saved')
    expect(await startsOf([past, first, second, third])).toEqual([
      PAST,
      LATER.startAt,
      '2031-03-31T08:00:00.000Z',
      '2031-04-07T08:00:00.000Z',
    ])
    expect(await seriesOf(id)).toMatchObject({ startMinutes: NINE + HOUR, durationMin: HOUR })
  })

  it('takes a repeat as done, after the answer was lost or at the same moment', async () => {
    const { id, first, second } = await seedSeries()
    const move = inSeries(id, { ...MOVE, title: 'Core and more' })
    const answers = await Promise.all([patch(first, move), patch(first, move)])
    const outcomes = [await edited(first, answers[0]!), await edited(first, answers[1]!)]
    expect(outcomes.sort()).toEqual(['saved', 'unchanged'])
    const after = await everything()
    expect(await edited(first, await patch(first, move))).toBe('unchanged')
    expect(await everything()).toEqual(after)
    expect(await startsOf([second])).toEqual(['2031-03-31T08:00:00.000Z'])
  })

  it('resizes every session', async () => {
    const { id, first, second } = await seedSeries()
    const resize = inSeries(id, { scope: 'series', timeSeen: FIRST_TIME, endAt: LATER.endAt })
    expect(await edited(first, await patch(first, resize))).toBe('saved')
    expect((await rowOf(second))?.endAt?.toISOString()).toBe('2031-03-31T09:00:00.000Z')
    expect(await seriesOf(id)).toMatchObject({ startMinutes: NINE, durationMin: 2 * HOUR })
    expect(await edited(first, await patch(first, resize))).toBe('unchanged')
  })

  it('changes only the fields that were sent, and keeps each plan', async () => {
    const { id, past, first, second } = await seedSeries()
    await db
      .update(events)
      .set({ details: plan(20) })
      .where(eq(events.id, second))
    const fields = inSeries(id, { ...EDIT, color: 'green' })
    expect(await edited(first, await patch(first, fields))).toBe('saved')
    const changed = { title: EDIT.title, color: 'green' }
    expect(await seriesOf(id)).toMatchObject({ ...changed, startMinutes: NINE, details: plan(5) })
    expect(await rowOf(first)).toMatchObject({ ...changed, details: plan(5) })
    expect(await rowOf(second)).toMatchObject({ ...changed, details: plan(20) })
    expect(await rowOf(past)).toMatchObject({ title: 'Core', color: null })
  })

  it('answers the event as it is now when it moved, or is in another series', async () => {
    const { id, first } = await seedSeries()
    const other = await seedSeries()
    await refusedWithEvent(await patch(first, inSeries(other.id, EDIT)), first, 'event_changed')
    await patch(first, { ...MOVE, ...ELSEWHERE })
    const before = await everything()
    await refusedWithEvent(await patch(first, inSeries(id, MOVE)), first, 'event_changed')
    expect(await everything()).toEqual(before)
  })

  it('does not take one event moved by itself as the series moved', async () => {
    const { id, first } = await seedSeries()
    await patch(first, MOVE)
    await refusedWithEvent(await patch(first, inSeries(id, MOVE)), first, 'event_changed')
    expect(await seriesOf(id)).toMatchObject({ startMinutes: NINE })
  })

  it('asks about a fixed event, and stops at another fixed session', async () => {
    const { id, first, second } = await seedSeries()
    await db.update(events).set({ fixed: true }).where(eq(events.id, second))
    const before = await everything()
    await refused(await patch(first, inSeries(id, MOVE)), 409, 'series_has_fixed')
    await refused(
      await patch(first, inSeries(id, { ...MOVE, allowFixed: true })),
      409,
      'series_has_fixed',
    )
    const secondMove = inSeries(id, {
      scope: 'series',
      timeSeen: { ...hourAt(SECOND), allDay: false },
      ...hourAt('2031-03-31T08:00:00.000Z'),
    })
    await refused(await patch(second, secondMove), 409, 'event_fixed')
    expect(await everything()).toEqual(before)
    const confirmed = await patch(second, { ...secondMove, allowFixed: true })
    expect(await edited(second, confirmed)).toBe('saved')
    expect(await startsOf([first])).toEqual([LATER.startAt])
  })

  it('moves the series from a confirmed fixed session, and leaves another fixed one', async () => {
    const { id, first, second } = await seedSeries()
    await db
      .update(events)
      .set({ fixed: true })
      .where(inArray(events.id, [first, second]))
    const before = await rowOf(second)
    expect(before).toBeDefined()
    const confirmed = await patch(first, inSeries(id, { ...MOVE, allowFixed: true }))
    expect(await edited(first, confirmed)).toBe('saved')
    expect(await startsOf([first])).toEqual([LATER.startAt])
    expect(await seriesOf(id)).toMatchObject({ startMinutes: NINE + 60 })
    expect(await rowOf(second)).toMatchObject({
      startAt: before?.startAt,
      endAt: before?.endAt,
      fixed: true,
    })
  })

  it('stops at another fixed session when `fixed: false` is what this event already is', async () => {
    const { id, first, second } = await seedSeries()
    await db.update(events).set({ fixed: true }).where(eq(events.id, second))
    const before = await everything()
    const move = inSeries(id, { ...MOVE, fixed: false })
    await refused(await patch(first, move), 409, 'series_has_fixed')
    expect(await everything()).toEqual(before)

    const rename = inSeries(id, { ...EDIT, fixed: false })
    expect(await edited(first, await patch(first, rename))).toBe('saved')
    expect(await rowOf(second)).toMatchObject({ title: EDIT.title, fixed: true })
  })

  it('stops at the fixed sessions of a fixed series, moved from one that is not', async () => {
    const { id, first } = await seedSeries({ fixed: true })
    await db.update(events).set({ fixed: false }).where(eq(events.id, first))
    const before = await everything()
    const move = inSeries(id, { ...MOVE, fixed: false })
    await refused(await patch(first, move), 409, 'series_has_fixed')
    expect(await everything()).toEqual(before)
  })

  it('unfixes and moves a fixed series from a fixed session, once confirmed', async () => {
    const { id, first, second } = await seedSeries({ fixed: true })
    const move = inSeries(id, { ...MOVE, fixed: false, allowFixed: true })
    expect(await edited(first, await patch(first, move))).toBe('saved')
    expect(await rowOf(second)).toMatchObject({ fixed: false })
    expect(await startsOf([first, second])).toEqual([LATER.startAt, '2031-03-31T08:00:00.000Z'])
  })

  it.each([
    [
      'series_repeats_by_date',
      { freq: 'monthly', weekdays: null, dayOfMonth: 24 },
      hourAt('2031-03-25T08:00:00.000Z'),
    ],
    [
      'series_days_differ',
      { dayVariants: [{ weekday: MONDAY, startMinutes: NINE + 1 }] },
      hourAt('2031-03-25T08:00:00.000Z'),
    ],
    [
      'series_past_midnight',
      { weekdays: [MONDAY, 2], dayVariants: [{ weekday: 2, startMinutes: 23 * HOUR }] },
      hourAt('2031-03-24T10:00:00.000Z'),
    ],
  ] as const)('answers %s and moves nothing', async (code, series, time) => {
    const { id, first } = await seedSeries(series as Partial<typeof eventSeries.$inferInsert>)
    const before = await everything()
    await refused(await patch(first, inSeries(id, { ...MOVE, ...time })), 409, code)
    expect(await everything()).toEqual(before)
  })

  it('answers no_start_time for a session without one', async () => {
    const { id } = await seedSeries()
    const event = await seedEvent({ seriesId: id, startAt: null, endAt: null })
    const timeSeen = { startAt: null, endAt: null, allDay: false }
    const answer = await patch(event, inSeries(id, { ...MOVE, timeSeen }))
    await refused(answer, 409, 'no_start_time')
  })

  it('answers series_merged, not_in_series and not_found', async () => {
    const { id } = await seedSeries()
    const merged = await seedSeries({ mergedIntoId: id })
    await refused(await patch(merged.first, inSeries(merged.id, EDIT)), 409, 'series_merged')
    const alone = await seedEvent()
    await refused(await patch(alone, inSeries(id, EDIT)), 409, 'not_in_series')
    await refused(await patch(randomUUID(), inSeries(id, EDIT)), 404, 'not_found')
  })
})

describe('deleting', () => {
  const allOf = (id: string, more = '') => `scope=series&seriesSeen=${id}${more}`
  async function deleted(answer: Response): Promise<void> {
    expect(answer.status).toBe(200)
    expect(deleteEventResponseSchema.parse(await answer.json())).toEqual({ outcome: 'deleted' })
  }

  it('deletes one session alone; a repeat finds nothing', async () => {
    const { id, first, second } = await seedSeries()
    await deleted(await remove(first, 'scope=event'))
    expect(await rowOf(first)).toBeUndefined()
    expect(await rowOf(second)).toBeDefined()
    expect(await seriesOf(id)).toBeDefined()
    await refused(await remove(first, 'scope=event'), 404, 'not_found')
  })

  it('asks before it deletes a fixed event, one fixed just before too', async () => {
    const id = await seedEvent({ fixed: true })
    await refused(await remove(id, 'scope=event'), 409, 'event_fixed')
    expect(await rowOf(id)).toBeDefined()
    await deleted(await remove(id, 'scope=event&allowFixed=true'))
    expect(await rowOf(id)).toBeUndefined()

    const loose = await seedEvent()
    const ran = justBefore('delete from "events"', () =>
      db.update(events).set({ fixed: true }).where(eq(events.id, loose)),
    )
    const answer = await remove(loose, 'scope=event')
    expect(ran()).toBe(true)
    await refused(answer, 409, 'event_fixed')
  })

  it('says what stays, then deletes the series and leaves just that', async () => {
    const { id, past, first, second, third } = await seedSeries()
    await db.update(events).set({ fixed: true }).where(eq(events.id, second))
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: third,
      results: wholeEventResults('did', undefined),
      occurredAt: new Date(THIRD),
    })
    const answer = await preview(first)
    expect(answer.status).toBe(200)
    expect(seriesDeletePreviewSchema.parse(await answer.json())).toEqual({
      seriesId: id,
      title: 'Core',
      fixed: false,
      keptSessions: 2,
      keptAddedEvents: 0,
    })
    await deleted(await remove(first, allOf(id)))
    expect(await seriesOf(id)).toBeUndefined()
    expect(await rowOf(first)).toBeUndefined()
    for (const kept of [past, second, third]) {
      expect(await rowOf(kept)).toMatchObject({ seriesId: null })
    }
    await refused(await remove(first, allOf(id)), 404, 'not_found')
    await refused(await remove(past, allOf(id)), 409, 'not_in_series')
  })

  it('asks before it deletes a fixed series, whose sessions go with it', async () => {
    const { id, first, second } = await seedSeries({ fixed: true })
    const before = await everything()
    await refused(await remove(first, allOf(id)), 409, 'event_fixed')
    expect(await everything()).toEqual(before)
    expect(await (await preview(first)).json()).toMatchObject({ fixed: true, keptSessions: 0 })
    await deleted(await remove(first, allOf(id, '&allowFixed=true')))
    expect(await startsOf([first, second])).toEqual([undefined, undefined])
  })

  it('never deletes a series that was not the one shown', async () => {
    const { id, first } = await seedSeries()
    const other = await seedSeries()
    const alone = await seedEvent()
    const merged = await seedSeries({ mergedIntoId: other.id })
    const before = await everything()
    await refusedWithEvent(await remove(first, allOf(other.id)), first, 'event_changed')
    await refused(await remove(alone, allOf(id)), 409, 'not_in_series')
    await refused(await preview(alone), 409, 'not_in_series')
    await refused(await remove(merged.first, allOf(merged.id)), 409, 'series_merged')
    await refused(await preview(merged.first), 409, 'series_merged')
    expect(await everything()).toEqual(before)
  })
})
