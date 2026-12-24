import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

// A Duplicate on a real Postgres (docs/agents/calendar.md, "Duplicate keeps
// the source's sharing"). The page sent the sharing it saw when it loaded; the
// source was made stricter since. Each create path (createEvent, createEvents,
// createDaySeries) reads the source by id and the session user, and stores the
// copy no looser than the source is now. A source under another user, or one
// that is gone, stores the copy private with both switches off. Only the
// session (auth()), the limiter, `server-only` and `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { and, eq, inArray, ne } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { createEvents } from '@/server/actions/chat-mutations'
import { createEvent } from '@/server/actions/events'
import { createDaySeries } from '@/server/actions/series'
import type { ResolvedSharing } from '@/server/sharing-defaults'
import { resetDatabase } from '../e2e/support/database'

const OWNER = 'd0b10000-0000-4000-8000-000000000001'
const OTHER = 'd0b10000-0000-4000-8000-000000000002'
const MS_PER_HOUR = 60 * 60 * 1000
const START = new Date('2027-02-01T09:00:00.000Z')
const END = new Date(START.getTime() + MS_PER_HOUR)
const NINE_AM_MINUTES = 540
const DURATION_MIN = 60
const SOURCE_TITLE = 'Morning swim'
const PLACE = 'Riverside pool'

/** What the page saw when it loaded, and what the Duplicate asks for: everything shared. */
const PUBLIC_WITH_PLACE = {
  visibility: 'public',
  locationVisible: true,
  descriptionVisible: true,
} as const
const SHARES_NOTHING = {
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
} as const

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-dup@example.test', name: 'Owner', username: 'pg_dup' },
    { id: OTHER, email: 'pg-dup-2@example.test', name: 'Other', username: 'pg_dup_2' },
  ])
})

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
})

afterEach(async () => {
  await db.delete(events).where(inArray(events.userId, [OWNER, OTHER]))
  await db.delete(eventSeries).where(inArray(eventSeries.userId, [OWNER, OTHER]))
})

/** A source shared in full, as the page loaded it. */
async function seedSource(userId = OWNER): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({
      userId,
      title: SOURCE_TITLE,
      location: PLACE,
      description: 'Lanes 3 and 4',
      startAt: START,
      endAt: END,
      ...PUBLIC_WITH_PLACE,
    })
    .returning({ id: events.id })
  return row!.id
}

/** The source made stricter after the page loaded (another tab, or with the Duplicate open). */
async function tighten(
  id: string,
  sharing: Partial<ResolvedSharing> = SHARES_NOTHING,
): Promise<void> {
  await db.update(events).set(sharing).where(eq(events.id, id))
}

/** The duplicate request: the page's stale sharing, the source's id, the place. */
function copyOf(sourceId: string, startAt = START) {
  return {
    title: SOURCE_TITLE,
    location: PLACE,
    startAt: startAt.toISOString(),
    endAt: new Date(startAt.getTime() + MS_PER_HOUR).toISOString(),
    ...PUBLIC_WITH_PLACE,
    duplicateOf: sourceId,
  }
}

/** The owner's stored copies: every row but the source, with their sharing. */
async function storedCopies(sourceId: string) {
  return db
    .select({
      location: events.location,
      visibility: events.visibility,
      locationVisible: events.locationVisible,
      descriptionVisible: events.descriptionVisible,
    })
    .from(events)
    .where(and(eq(events.userId, OWNER), ne(events.id, sourceId)))
}

describe('a Duplicate is stored no looser than its source is now', () => {
  it('createEvent: a source tightened after the page loaded stores a private copy', async () => {
    const sourceId = await seedSource()
    await tighten(sourceId)

    const result = await createEvent(copyOf(sourceId))

    expect('data' in result).toBe(true)
    expect(await storedCopies(sourceId)).toEqual([{ location: PLACE, ...SHARES_NOTHING }])
  })

  it('createEvent: each field takes the stricter of the request and the source', async () => {
    const sourceId = await seedSource()
    await tighten(sourceId, { visibility: 'friends', descriptionVisible: false })

    await createEvent(copyOf(sourceId))

    expect(await storedCopies(sourceId)).toEqual([
      { location: PLACE, visibility: 'friends', locationVisible: true, descriptionVisible: false },
    ])
  })

  it('createEvents: every copy over several days is private after the source was', async () => {
    const sourceId = await seedSource()
    await tighten(sourceId)

    const nextDay = new Date(START.getTime() + 24 * MS_PER_HOUR)
    const result = await createEvents({ events: [copyOf(sourceId), copyOf(sourceId, nextDay)] })

    expect('data' in result).toBe(true)
    const copies = await storedCopies(sourceId)
    expect(copies).toHaveLength(2)
    for (const copy of copies) expect(copy).toEqual({ location: PLACE, ...SHARES_NOTHING })
  })

  it('createEvents: one batch caps each copy by its own source, or not at all', async () => {
    const ownId = await seedSource()
    await tighten(ownId, { visibility: 'private', descriptionVisible: false })
    const foreignId = await seedSource(OTHER)
    const theirRow = () => db.select().from(events).where(eq(events.id, foreignId))
    const before = await theirRow()

    const hourAfter = (hours: number): Date => new Date(START.getTime() + hours * MS_PER_HOUR)
    const asSent = {
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: false,
    } as const
    const result = await createEvents({
      events: [
        copyOf(ownId, hourAfter(1)),
        copyOf(foreignId, hourAfter(2)),
        { ...copyOf(ownId, hourAfter(3)), duplicateOf: undefined, ...asSent },
      ],
    })

    expect('data' in result).toBe(true)
    const copies = await db
      .select({
        location: events.location,
        visibility: events.visibility,
        locationVisible: events.locationVisible,
        descriptionVisible: events.descriptionVisible,
      })
      .from(events)
      .where(and(eq(events.userId, OWNER), ne(events.id, ownId)))
      .orderBy(events.startAt)
    expect(copies).toEqual([
      { location: PLACE, visibility: 'private', locationVisible: true, descriptionVisible: false },
      { location: PLACE, ...SHARES_NOTHING },
      { location: PLACE, ...asSent },
    ])
    expect(await theirRow()).toEqual(before)
  })

  it('createDaySeries: the series and its occurrences are private after the source was', async () => {
    const sourceId = await seedSource()
    await tighten(sourceId)

    const result = await createDaySeries({
      title: SOURCE_TITLE,
      location: PLACE,
      ...PUBLIC_WITH_PLACE,
      duplicateOf: sourceId,
      startMinutes: NINE_AM_MINUTES,
      durationMin: DURATION_MIN,
      weekdays: [1, 3],
      timeZone: 'UTC',
      anchorStartAt: START.toISOString(),
      until: '2027-02-03T23:59:00.000Z',
    })

    expect('data' in result).toBe(true)
    const [series] = await db
      .select({
        visibility: eventSeries.visibility,
        locationVisible: eventSeries.locationVisible,
        descriptionVisible: eventSeries.descriptionVisible,
      })
      .from(eventSeries)
      .where(eq(eventSeries.userId, OWNER))
    expect(series).toEqual(SHARES_NOTHING)
    const copies = await storedCopies(sourceId)
    expect(copies).toHaveLength(2)
    for (const copy of copies) expect(copy).toEqual({ location: PLACE, ...SHARES_NOTHING })
  })

  it("another user's event as the source stores a private copy and leaves theirs as it was", async () => {
    const foreignId = await seedSource(OTHER)

    const result = await createEvent(copyOf(foreignId))

    expect('data' in result).toBe(true)
    expect(await storedCopies(foreignId)).toEqual([{ location: PLACE, ...SHARES_NOTHING }])
    const [theirs] = await db
      .select({ visibility: events.visibility, locationVisible: events.locationVisible })
      .from(events)
      .where(eq(events.id, foreignId))
    expect(theirs).toEqual({ visibility: 'public', locationVisible: true })
  })

  it('a source deleted since the page loaded stores a private copy', async () => {
    const sourceId = await seedSource()
    await db.delete(events).where(eq(events.id, sourceId))

    const result = await createEvent(copyOf(sourceId))

    expect('data' in result).toBe(true)
    expect(await storedCopies(sourceId)).toEqual([{ location: PLACE, ...SHARES_NOTHING }])
  })
})
