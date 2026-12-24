import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// #377 PR 2b: the collapse of duplicate imports already stored, in LOG mode,
// against a real Postgres (docs/agents/google-import.md, "Collapsing stored
// duplicates"). It plants one person's links in three calendars, runs the
// collapse and reads every table back: log mode writes nothing, and its one
// log line carries counts and row ids only.

vi.mock('server-only', () => ({}))
vi.mock('@/lib/redis', () => ({ noteReminderActivity: async () => {} }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const logger = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger }))
// Google itself, for the cases that run the real sync before the collapse.
const google = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => google)

import { and, asc, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  goalSeriesLinks,
  goals,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import type { GoogleLinkKind, GoogleLinkState } from '@/lib/google-import'
import { COLLAPSE_MODE, collapseDuplicates } from '@/server/google-import/collapse'
import { setImportCalendarSelected } from '@/server/google-import/manage'
import { syncIfStale } from '@/server/google-import/runs'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '6b000000-0000-4000-8000-00000000006b'
const OTHER = '6b000000-0000-4000-8000-00000000006c'
const CAL_A = 'robin.quill@example.test'
const CAL_B = 'team-b@example.test'
const CAL_C = 'team-c@example.test'
const TITLE = 'Quill standup'
const UID_ONE_OFF = 'one-off-uid@google.com'
const UID_HELD = 'held-uid@google.com'
const UID_FIXED = 'fixed-uid@google.com'
const UID_SERIES = 'series-uid@google.com'
const UID_RECURRING = 'recurring-uid@google.com'
const UID_ALONE = 'alone-uid@google.com'
const SECRETS = [CAL_A, CAL_B, CAL_C, TITLE, 'uid@google.com']
const T1 = new Date('2027-01-01T09:00:00Z')
const T2 = new Date('2027-01-02T09:00:00Z')
const T3 = new Date('2027-01-03T09:00:00Z')
const START = new Date('2027-02-01T15:00:00Z')
const SLOT_1 = new Date('2027-02-08T15:00:00Z')
const SLOT_2 = new Date('2027-02-15T15:00:00Z')
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
/** The MCP route's `maxDuration`, in seconds: the on-read round here is its read. */
const MCP_MAX_DURATION_S = 30
/** One reference instant for the file, so every derived day comes from the same date. */
const REFERENCE_NOW = Date.now()

interface Planted {
  readonly link: string
  readonly event: string | null
  readonly series: string | null
}

interface LinkSeed {
  readonly userId?: string
  readonly calendarId: string
  readonly googleEventId: string
  readonly icalUid: string
  readonly createdAt: Date
  readonly kind?: GoogleLinkKind
  readonly state?: GoogleLinkState
  readonly releasedAt?: Date
  readonly originalStartAt?: Date
  readonly event?: Partial<typeof events.$inferInsert>
  readonly checkIns?: number
  /** An active link whose row the person deleted (its event_id SET NULL). */
  readonly noTarget?: boolean
}

/** A link and its own Cybond row, as an import would have left them. */
async function plant(seed: LinkSeed): Promise<Planted> {
  const userId = seed.userId ?? OWNER
  const kind = seed.kind ?? 'event'
  const suppressed = seed.state === 'suppressed'
  let eventId: string | null = null
  let seriesId: string | null = null
  if (kind === 'series' || kind === 'cancelled') {
    const [series] = await db
      .insert(eventSeries)
      .values({ userId, title: TITLE, freq: 'daily', startMinutes: 540, durationMin: 30 })
      .returning({ id: eventSeries.id })
    seriesId = series!.id
  } else if (!suppressed && kind !== 'fallback' && seed.noTarget !== true) {
    const [event] = await db
      .insert(events)
      .values({
        userId,
        title: TITLE,
        startAt: START,
        endAt: new Date(START.getTime() + HOUR_MS),
        ...seed.event,
      })
      .returning({ id: events.id })
    eventId = event!.id
  }
  const recurring = kind === 'instance' || kind === 'override' || kind === 'cancelled'
  const [link] = await db
    .insert(googleEventLinks)
    .values({
      userId,
      calendarId: seed.calendarId,
      googleEventId: seed.googleEventId,
      kind,
      state: seed.state ?? 'active',
      eventId,
      seriesId,
      recurringEventId: recurring ? `master-${seed.calendarId}` : null,
      originalStartAt: recurring ? (seed.originalStartAt ?? SLOT_1) : null,
      etag: '"1"',
      icalUid: seed.icalUid,
      releasedAt: seed.releasedAt ?? null,
      createdAt: seed.createdAt,
    })
    .returning({ id: googleEventLinks.id })
  for (let i = 0; i < (seed.checkIns ?? 0); i += 1) {
    const [row] =
      seriesId === null
        ? [{ id: eventId }]
        : await db
            .insert(events)
            .values({ userId, seriesId, title: TITLE, startAt: new Date(START.getTime() + i) })
            .returning({ id: events.id })
    await db
      .insert(checkIns)
      .values({ userId, eventId: row!.id, seriesId, occurredAt: START, results: [] })
  }
  return { link: link!.id, event: eventId, series: seriesId }
}

/** Every row the collapse could touch, both people's, in a stable order. */
async function everything() {
  return Promise.all([
    db.select().from(googleEventLinks).orderBy(asc(googleEventLinks.id)),
    db.select().from(events).orderBy(asc(events.id)),
    db.select().from(eventSeries).orderBy(asc(eventSeries.id)),
    db.select().from(checkIns).orderBy(asc(checkIns.id)),
    db
      .select()
      .from(googleImportCalendars)
      .orderBy(asc(googleImportCalendars.userId), asc(googleImportCalendars.calendarId)),
  ])
}

const ids = (links: readonly { readonly id: string }[]): string[] => links.map((l) => l.id)

const GOAL_TITLE = 'Quill river race'

/** A milestone goal of `userId`'s whose done event is `eventId`; returns its id. */
async function milestone(userId: string, eventId: string): Promise<string> {
  const [goal] = await db
    .insert(goals)
    .values({
      userId,
      title: GOAL_TITLE,
      kind: 'milestone',
      startedOn: '2026-01-01',
      targetDate: '2027-12-01',
      doneEventId: eventId,
    })
    .returning({ id: goals.id })
  return goal!.id
}

/** An ongoing goal of `userId`'s linked to the series `seriesId`; returns its id. */
async function goalLinkedTo(userId: string, seriesId: string): Promise<string> {
  const [goal] = await db
    .insert(goals)
    .values({ userId, title: GOAL_TITLE, kind: 'ongoing', startedOn: '2026-01-01' })
    .returning({ id: goals.id })
  await db.insert(goalSeriesLinks).values({ goalId: goal!.id, userId, seriesId })
  return goal!.id
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    {
      id: OWNER,
      email: 'collapse-owner@example.test',
      name: 'Robin Quill',
      username: 'pg_collapse',
    },
    { id: OTHER, email: 'collapse-other@example.test', name: 'Other', username: 'pg_collapse_2' },
  ])
})

beforeEach(async () => {
  vi.clearAllMocks()
  await db.delete(goals)
  await db.delete(googleImportCalendars)
  await db.delete(checkIns)
  await db.delete(events)
  await db.delete(eventSeries)
  for (const calendarId of [CAL_A, CAL_B, CAL_C]) {
    await db.insert(googleImportCalendars).values({
      userId: OWNER,
      calendarId,
      summary: TITLE,
      timeZone: 'UTC',
      accessRole: 'owner',
      selected: true,
    })
  }
  await db
    .insert(googleImportCalendars)
    .values({ userId: OTHER, calendarId: CAL_B, summary: TITLE, accessRole: 'owner' })
})

describe('collapseDuplicates on Postgres (log mode)', () => {
  it('plans every group, writes nothing, and logs counts and row ids only', async () => {
    // A one-off in A (first, no data) and B (later, tracked): B keeps, A would retire.
    const plainA = await plant({
      calendarId: CAL_A,
      googleEventId: 'g-one-off',
      icalUid: UID_ONE_OFF,
      createdAt: T1,
    })
    const trackedB = await plant({
      calendarId: CAL_B,
      googleEventId: 'g-one-off-b',
      icalUid: UID_ONE_OFF,
      createdAt: T2,
      event: { tracked: true },
    })
    // Released in C: owns nothing, so it takes no part.
    await plant({
      calendarId: CAL_C,
      googleEventId: 'g-one-off-c',
      icalUid: UID_ONE_OFF,
      createdAt: T1,
      releasedAt: T2,
    })
    // Check-ins on both copies: held, both kept, nothing merged.
    const heldA = await plant({
      calendarId: CAL_A,
      googleEventId: 'g-held',
      icalUid: UID_HELD,
      createdAt: T1,
      checkIns: 1,
    })
    const heldC = await plant({
      calendarId: CAL_C,
      googleEventId: 'g-held-c',
      icalUid: UID_HELD,
      createdAt: T2,
      checkIns: 1,
    })
    // Both fixed: the later one is a loser, detached, never retired.
    const fixedA = await plant({
      calendarId: CAL_A,
      googleEventId: 'g-fixed',
      icalUid: UID_FIXED,
      createdAt: T1,
      event: { fixed: true },
    })
    const fixedB = await plant({
      calendarId: CAL_B,
      googleEventId: 'g-fixed-b',
      icalUid: UID_FIXED,
      createdAt: T2,
      event: { fixed: true },
    })
    // A series whose occurrence has a check-in beats an earlier data-less copy.
    const seriesA = await plant({
      calendarId: CAL_A,
      googleEventId: 'g-series',
      icalUid: UID_SERIES,
      createdAt: T1,
      kind: 'series',
    })
    const seriesB = await plant({
      calendarId: CAL_B,
      googleEventId: 'g-series-b',
      icalUid: UID_SERIES,
      createdAt: T3,
      kind: 'series',
      checkIns: 1,
    })
    // Two instances of one meeting at different original starts: no group.
    await plant({
      calendarId: CAL_A,
      googleEventId: 'g-recurring_1',
      icalUid: UID_RECURRING,
      createdAt: T1,
      kind: 'instance',
      originalStartAt: SLOT_1,
    })
    await plant({
      calendarId: CAL_B,
      googleEventId: 'g-recurring_2',
      icalUid: UID_RECURRING,
      createdAt: T1,
      kind: 'instance',
      originalStartAt: SLOT_2,
    })
    // One copy live, the other suppressed (no row): no group.
    await plant({ calendarId: CAL_A, googleEventId: 'g-alone', icalUid: UID_ALONE, createdAt: T1 })
    await plant({
      calendarId: CAL_B,
      googleEventId: 'g-alone-b',
      icalUid: UID_ALONE,
      createdAt: T2,
      state: 'suppressed',
    })
    // Another person's copy of the owner's lone meeting: never grouped with it.
    await plant({
      userId: OTHER,
      calendarId: CAL_B,
      googleEventId: 'g-alone-other',
      icalUid: UID_ALONE,
      createdAt: T1,
    })

    const before = await everything()
    const plan = await collapseDuplicates(OWNER)
    expect(await everything()).toEqual(before)

    expect(plan).not.toBeNull()
    const byKeeper = new Map(plan!.groups.map((group) => [ids(group.keep).join(','), group]))
    expect([...byKeeper.keys()].sort()).toEqual(
      [trackedB.link, [heldA.link, heldC.link].join(','), fixedA.link, seriesB.link].sort(),
    )
    const actions = (keeper: string) =>
      byKeeper.get(keeper)!.losers.map(({ link, action }) => [link.id, action])
    expect(actions(trackedB.link)).toEqual([[plainA.link, 'retire']])
    expect(actions(fixedA.link)).toEqual([[fixedB.link, 'detach']])
    expect(actions(seriesB.link)).toEqual([[seriesA.link, 'retire']])

    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledTimes(1)
    const [payload, message] = logger.info.mock.calls[0]!
    expect(message).toBe('Google import duplicates planned (log only)')
    expect(payload).toEqual({
      userId: OWNER,
      mode: COLLAPSE_MODE,
      links: 8,
      groups: 4,
      held: 1,
      truncated: false,
      keep: 5,
      retire: 2,
      detach: 1,
      alreadyDetached: 0,
      keptBothDetachedData: 0,
      retireIds: expect.arrayContaining([
        { linkId: plainA.link, eventId: plainA.event, seriesId: null },
        { linkId: seriesA.link, eventId: null, seriesId: seriesA.series },
      ]),
      detachIds: [{ linkId: fixedB.link, eventId: fixedB.event, seriesId: null }],
    })
    const logged = JSON.stringify(logger.info.mock.calls)
    for (const secret of SECRETS) expect(logged).not.toContain(secret)
  })

  it('reads an edit the import never writes, on a row or on a series occurrence', async () => {
    const plainA = await plant({
      calendarId: CAL_A,
      googleEventId: 'g-a',
      icalUid: UID_ONE_OFF,
      createdAt: T1,
    })
    const completedB = await plant({
      calendarId: CAL_B,
      googleEventId: 'g-b',
      icalUid: UID_ONE_OFF,
      createdAt: T2,
      event: { status: 'completed' },
    })
    const seriesA = await plant({
      calendarId: CAL_A,
      googleEventId: 'g-s',
      icalUid: UID_SERIES,
      createdAt: T1,
      kind: 'series',
    })
    const seriesC = await plant({
      calendarId: CAL_C,
      googleEventId: 'g-s-c',
      icalUid: UID_SERIES,
      createdAt: T2,
      kind: 'series',
    })
    await db.insert(events).values({
      userId: OWNER,
      seriesId: seriesC.series,
      title: TITLE,
      startAt: START,
      details: [{ kind: 'note', text: 'planted' }] as never,
    })

    const plan = await collapseDuplicates(OWNER)
    const keepers = plan!.groups.map((group) => ids(group.keep)[0]).sort()
    expect(keepers).toEqual([completedB.link, seriesC.link].sort())
    const losers = plan!.groups.flatMap((group) => group.losers.map((l) => l.link.id)).sort()
    expect(losers).toEqual([plainA.link, seriesA.link].sort())
  })

  // review 3, SERIES-CHECKIN-NO-SERIESID: a check-in on a series' row may carry no series id.
  it('counts a check-in on a series row that carries no series id', async () => {
    const seriesA = await plant({
      calendarId: CAL_A,
      googleEventId: 'g-s',
      icalUid: UID_SERIES,
      createdAt: T1,
      kind: 'series',
    })
    const seriesB = await plant({
      calendarId: CAL_B,
      googleEventId: 'g-s-b',
      icalUid: UID_SERIES,
      createdAt: T2,
      kind: 'series',
    })
    const [row] = await db
      .insert(events)
      .values({ userId: OWNER, seriesId: seriesB.series, title: TITLE, startAt: START })
      .returning({ id: events.id })
    await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId: row!.id, seriesId: null, occurredAt: START, results: [] })

    const plan = await collapseDuplicates(OWNER)
    expect(ids(plan!.groups[0]!.keep)).toEqual([seriesB.link])
    expect(plan!.groups[0]!.losers.map(({ link, action }) => [link.id, action])).toEqual([
      [seriesA.link, 'retire'],
    ])
  })

  it('logs nothing and plans nothing when every meeting is imported once', async () => {
    await plant({ calendarId: CAL_A, googleEventId: 'g-a', icalUid: UID_ONE_OFF, createdAt: T1 })
    await plant({ calendarId: CAL_B, googleEventId: 'g-b', icalUid: UID_HELD, createdAt: T1 })
    expect(await collapseDuplicates(OWNER)).toEqual({ groups: [], held: 0, truncated: false })
    expect(logger.info).not.toHaveBeenCalled()
  })
})

describe('collapseDuplicates on Postgres: the keeper rule (#377 PR 2b review)', () => {
  const keeperOf = async (): Promise<string[]> => {
    const plan = await collapseDuplicates(OWNER)
    return plan!.groups.map((group) => ids(group.keep).join(','))
  }

  it('groups the same instance across two calendars by its original start', async () => {
    const a = await plant({
      calendarId: CAL_A,
      googleEventId: 'i-a',
      icalUid: UID_RECURRING,
      createdAt: T1,
      kind: 'instance',
    })
    await plant({
      calendarId: CAL_B,
      googleEventId: 'i-b',
      icalUid: UID_RECURRING,
      createdAt: T2,
      kind: 'instance',
    })
    expect(await keeperOf()).toEqual([a.link])
  })

  it('leaves out a cancelled slot, and takes part with a detached link', async () => {
    await plant({
      calendarId: CAL_A,
      googleEventId: 'c-a',
      icalUid: UID_RECURRING,
      createdAt: T1,
      kind: 'cancelled',
    })
    await plant({
      calendarId: CAL_B,
      googleEventId: 'c-b',
      icalUid: UID_RECURRING,
      createdAt: T1,
      kind: 'cancelled',
    })
    const detached = await plant({
      calendarId: CAL_A,
      googleEventId: 'd-a',
      icalUid: UID_ONE_OFF,
      createdAt: T1,
      state: 'detached',
      event: { tracked: true },
    })
    const active = await plant({
      calendarId: CAL_B,
      googleEventId: 'd-b',
      icalUid: UID_ONE_OFF,
      createdAt: T2,
    })
    // Director ruling, 16:23Z (Q1): the live active copy wins; the detached one stays as it is.
    expect(await keeperOf()).toEqual([active.link])
    expect(logger.info.mock.calls[0]![0]).toMatchObject({
      alreadyDetached: 1,
      keptBothDetachedData: 1,
    })
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(detached.link)
  })

  it('never keeps a link whose row was deleted over a live copy (PROBE1)', async () => {
    await plant({
      calendarId: CAL_A,
      googleEventId: 'p1-a',
      icalUid: UID_ONE_OFF,
      createdAt: T1,
      noTarget: true,
    })
    const live = await plant({
      calendarId: CAL_B,
      googleEventId: 'p1-b',
      icalUid: UID_ONE_OFF,
      createdAt: T2,
    })
    expect(await keeperOf()).toEqual([live.link])
  })

  it('keeps an active copy over an earlier detached one with no data (PROBE2)', async () => {
    await plant({
      calendarId: CAL_A,
      googleEventId: 'p2-a',
      icalUid: UID_ONE_OFF,
      createdAt: T1,
      state: 'detached',
    })
    const active = await plant({
      calendarId: CAL_B,
      googleEventId: 'p2-b',
      icalUid: UID_ONE_OFF,
      createdAt: T2,
    })
    expect(await keeperOf()).toEqual([active.link])
  })

  it('never keeps a fallback master over a series (PROBE3)', async () => {
    await plant({
      calendarId: CAL_A,
      googleEventId: 'p3-a',
      icalUid: UID_SERIES,
      createdAt: T1,
      kind: 'fallback',
    })
    const series = await plant({
      calendarId: CAL_B,
      googleEventId: 'p3-b',
      icalUid: UID_SERIES,
      createdAt: T2,
      kind: 'series',
    })
    expect(await keeperOf()).toEqual([series.link])
  })

  // A retitle is read from no stamp (system writers stamp rows too, below), and
  // the plan leaves an already-detached loser's row as it is: the edit stays.
  it('keeps the active copy over a retitled detached one, whose row it leaves alone', async () => {
    const detached = await plant({
      calendarId: CAL_A,
      googleEventId: 'e-a',
      icalUid: UID_ONE_OFF,
      createdAt: T1,
      state: 'detached',
    })
    const active = await plant({
      calendarId: CAL_B,
      googleEventId: 'e-b',
      icalUid: UID_ONE_OFF,
      createdAt: T2,
    })
    await db
      .update(events)
      .set({ title: 'Retitled', updatedAt: new Date(Date.now() + HOUR_MS) })
      .where(eq(events.id, detached.event!))
    const plan = await collapseDuplicates(OWNER)
    expect(ids(plan!.groups[0]!.keep)).toEqual([active.link])
    expect(plan!.groups[0]!.losers.map(({ link, action }) => [link.id, action])).toEqual([
      [detached.link, 'already-detached'],
    ])
  })
})

describe('collapseDuplicates on Postgres: system stamps are not edits (#377 PR 2b review 2)', () => {
  const UID_WEEKLY = 'weekly-uid@google.com'

  /** A weekly Google master, starting two days from now at 10:00 UTC. */
  function weekly(id: string) {
    const start = new Date(REFERENCE_NOW + 2 * DAY_MS)
    start.setUTCHours(10, 0, 0, 0)
    const end = new Date(start.getTime() + HOUR_MS / 2)
    return {
      id,
      etag: `"${id}-1"`,
      status: 'confirmed',
      summary: TITLE,
      start: { dateTime: start.toISOString(), timeZone: 'UTC' },
      end: { dateTime: end.toISOString(), timeZone: 'UTC' },
      recurrence: ['RRULE:FREQ=WEEKLY'],
    }
  }

  function listed(items: readonly unknown[], token: string) {
    return { kind: 'events', events: items, nextSyncToken: token } as const
  }

  async function linkIn(calendarId: string) {
    const [link] = await db
      .select()
      .from(googleEventLinks)
      .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.calendarId, calendarId)))
    return link!
  }

  async function seriesOf(seriesId: string) {
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
    return series!
  }

  /** One weekly meeting imported by the real sync into A and then B (before #377). */
  async function importedTwice(): Promise<void> {
    google.listGoogleEvents.mockResolvedValueOnce(listed([weekly('m-a')], 'token-a1'))
    expect(await syncGoogleCalendar(OWNER, CAL_A, new Date())).toMatchObject({ kind: 'synced' })
    google.listGoogleEvents.mockResolvedValueOnce(listed([weekly('m-b')], 'token-b1'))
    expect(await syncGoogleCalendar(OWNER, CAL_B, new Date())).toMatchObject({ kind: 'synced' })
    // As the backfill's `uidFills` does: the iCalUID alone, `updated_at` left as it was.
    await db
      .update(googleEventLinks)
      .set({ icalUid: UID_WEEKLY })
      .where(eq(googleEventLinks.userId, OWNER))
  }

  /** The keeper's calendar and each loser's calendar and action. */
  async function planned() {
    const plan = await collapseDuplicates(OWNER)
    const calendarOf = new Map((await db.select().from(googleEventLinks)).map((l) => [l.id, l]))
    return plan!.groups.map((group) => ({
      keep: group.keep.map((l) => calendarOf.get(l.id)!.calendarId),
      losers: group.losers.map(({ link, action }) => [calendarOf.get(link.id)!.calendarId, action]),
    }))
  }

  beforeEach(() => {
    google.listGoogleCalendars.mockResolvedValue([])
    google.listGoogleInstances.mockResolvedValue([])
  })

  it('keeps the live copy when Google deleted the master in the other calendar', async () => {
    await importedTwice()
    google.listGoogleEvents.mockResolvedValueOnce(
      listed([{ id: 'm-a', etag: '"m-a-2"', status: 'cancelled' }], 'token-a2'),
    )
    expect(await syncGoogleCalendar(OWNER, CAL_A, new Date())).toMatchObject({ kind: 'synced' })
    // The trap: the sync ended A's series after it stamped A's (now detached) link.
    const a = await linkIn(CAL_A)
    expect(a.state).toBe('detached')
    expect((await seriesOf(a.seriesId!)).updatedAt.getTime()).toBeGreaterThan(a.updatedAt.getTime())
    // Google's delete released A's link, so it owns nothing and is no duplicate: B's live copy
    // stands alone and nothing is planned (a released link is left out of the collapse read).
    expect(a.releasedAt).not.toBeNull()
    expect(await planned()).toEqual([])
  })

  it('keeps the live copy when the generation sweep extended a detached one', async () => {
    await importedTwice()
    // A deselect releases A's link (#377 PR3), which takes it out of the collapse; the reselect
    // un-releases it, leaving the detached, unreleased link this case is about.
    await setImportCalendarSelected(OWNER, CAL_A, false, new Date())
    expect((await linkIn(CAL_A)).releasedAt).not.toBeNull()
    expect(await planned()).toEqual([])
    await setImportCalendarSelected(OWNER, CAL_A, true, new Date())
    const a = await linkIn(CAL_A)
    expect(a.state).toBe('detached')
    expect(a.releasedAt).toBeNull()
    // Time passes: the window moves on, so the sweep has occurrences to add.
    await db
      .update(eventSeries)
      .set({ generatedThrough: sql`${eventSeries.generatedThrough} - interval '21 days'` })
      .where(eq(eventSeries.id, a.seriesId!))
    await db
      .delete(events)
      .where(
        and(eq(events.seriesId, a.seriesId!), sql`${events.startAt} > now() + interval '7 days'`),
      )
    expect(await generateEvents(OWNER)).toBeGreaterThan(0)
    expect((await seriesOf(a.seriesId!)).updatedAt.getTime()).toBeGreaterThan(
      (await linkIn(CAL_A)).updatedAt.getTime(),
    )
    expect(await planned()).toEqual([{ keep: [CAL_B], losers: [[CAL_A, 'already-detached']] }])
  })

  // #377 goal ties through the on-read round (syncIfStale -> syncEach ->
  // collapseDuplicates): the ties decide the plan, and reach neither the
  // round's result nor any log line.
  it('puts no goal field or id in the on-read result or its logs', async () => {
    await importedTwice()
    const a = await linkIn(CAL_A)
    const b = await linkIn(CAL_B)
    const [row] = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.seriesId, b.seriesId!))
      .limit(1)
    const done = await milestone(OWNER, row!.id)
    const linked = await goalLinkedTo(OWNER, a.seriesId!)
    // Stale, so the read runs a round; Google has nothing new in A or B, and C is empty.
    await db
      .update(googleImportCalendars)
      .set({ lastSyncedAt: new Date(Date.now() - DAY_MS) })
      .where(eq(googleImportCalendars.userId, OWNER))
    google.listGoogleEvents.mockResolvedValue(listed([], 'token-next'))
    const outcome = await syncIfStale(OWNER, {
      startedMs: Date.now(),
      maxDurationS: MCP_MAX_DURATION_S,
    })
    expect(outcome).toMatchObject({ kind: 'ran', deferred: 0 })
    const collapse = logger.info.mock.calls.find(
      ([, message]) => message === 'Google import duplicates planned (log only)',
    )
    // Both copies are tied: the first imported (A) is kept, B detached, none retired.
    expect(collapse![0]).toMatchObject({ groups: 1, keep: 1, retire: 0, detach: 1 })
    expect(collapse![0].detachIds).toEqual([{ linkId: b.id, eventId: null, seriesId: b.seriesId }])
    for (const text of [JSON.stringify(outcome), JSON.stringify(logger.info.mock.calls)]) {
      expect(text).not.toMatch(/goal/i)
      for (const secret of [done, linked, GOAL_TITLE]) expect(text).not.toContain(secret)
    }
  })
})

describe('collapseDuplicates on Postgres: a fallback master’s instance rows (#377 PR 2b review 2)', () => {
  const MASTER_ID = 'fallback-a'

  interface InstanceSeed {
    readonly event?: Partial<typeof events.$inferInsert>
    readonly checkIns?: number
    /** An `override` is one a series-to-fallback change left active (plan.ts `retire`). */
    readonly kind?: 'instance' | 'override'
  }

  /** A fallback master in A with one instance link and row, and a series copy in B. */
  async function fallbackAndSeries(instance: InstanceSeed, seriesCheckIns = 0) {
    const master = await plant({
      calendarId: CAL_A,
      googleEventId: MASTER_ID,
      icalUid: UID_SERIES,
      createdAt: T1,
      kind: 'fallback',
    })
    const [row] = await db
      .insert(events)
      .values({
        userId: OWNER,
        title: TITLE,
        startAt: SLOT_1,
        endAt: new Date(SLOT_1.getTime() + HOUR_MS),
        ...instance.event,
      })
      .returning({ id: events.id })
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL_A,
      googleEventId: `${MASTER_ID}_20270208`,
      kind: instance.kind ?? 'instance',
      state: 'active',
      eventId: row!.id,
      recurringEventId: MASTER_ID,
      originalStartAt: SLOT_1,
      etag: '"1"',
      icalUid: UID_SERIES,
      createdAt: T1,
    })
    for (let i = 0; i < (instance.checkIns ?? 0); i += 1) {
      await db
        .insert(checkIns)
        .values({ userId: OWNER, eventId: row!.id, occurredAt: SLOT_1, results: [] })
    }
    const series = await plant({
      calendarId: CAL_B,
      googleEventId: 'series-b',
      icalUid: UID_SERIES,
      createdAt: T2,
      kind: 'series',
      checkIns: seriesCheckIns,
    })
    return { master, series }
  }

  const actions = (plan: Awaited<ReturnType<typeof collapseDuplicates>>) =>
    plan!.groups[0]!.losers.map(({ link, action }) => [link.id, action])

  it('detaches, never retires, a fallback whose instance holds an edit and a check-in', async () => {
    const { master, series } = await fallbackAndSeries({
      event: { tracked: true, details: [{ kind: 'note', text: 'planted' }] as never },
      checkIns: 1,
    })
    const plan = await collapseDuplicates(OWNER)
    expect(ids(plan!.groups[0]!.keep)).toEqual([series.link])
    expect(actions(plan)).toEqual([[master.link, 'detach']])
  })

  it('detaches a fallback whose instance is fixed', async () => {
    const { master } = await fallbackAndSeries({ event: { fixed: true } })
    expect(actions(await collapseDuplicates(OWNER))).toEqual([[master.link, 'detach']])
  })

  it('retires a fallback whose instance rows hold nothing of the person’s', async () => {
    const { master } = await fallbackAndSeries({})
    expect(actions(await collapseDuplicates(OWNER))).toEqual([[master.link, 'retire']])
  })

  // review 3, FALLBACK-OVERRIDE: `applyDelete` retires a fallback's overrides too.
  it('detaches, never retires, a fallback whose override holds an edit', async () => {
    const { master } = await fallbackAndSeries({
      kind: 'override',
      event: { tracked: true, remindMinutesBefore: 10 },
    })
    expect(actions(await collapseDuplicates(OWNER))).toEqual([[master.link, 'detach']])
  })

  // #377 goal ties: deleting the fallback master retires its instance rows,
  // which would null a goal's done event (ON DELETE SET NULL).
  it('detaches, never retires, a fallback whose instance row is a goal’s done event', async () => {
    const { master } = await fallbackAndSeries({})
    const [instance] = await db
      .select({ eventId: googleEventLinks.eventId })
      .from(googleEventLinks)
      .where(eq(googleEventLinks.kind, 'instance'))
    await milestone(OWNER, instance!.eventId!)
    const before = await everything()
    expect(actions(await collapseDuplicates(OWNER))).toEqual([[master.link, 'detach']])
    expect(await everything()).toEqual(before)
  })

  it('counts the check-ins on a fallback master’s override row', async () => {
    const { master, series } = await fallbackAndSeries({ kind: 'override', checkIns: 1 }, 1)
    const plan = await collapseDuplicates(OWNER)
    expect(plan!.held).toBe(1)
    expect(ids(plan!.groups[0]!.keep)).toEqual([master.link, series.link])
  })

  it('holds the group when its instance and the series both have check-ins', async () => {
    const { master, series } = await fallbackAndSeries({ checkIns: 1 }, 1)
    const plan = await collapseDuplicates(OWNER)
    expect(plan!.held).toBe(1)
    expect(ids(plan!.groups[0]!.keep)).toEqual([master.link, series.link])
    expect(plan!.groups[0]!.losers).toEqual([])
    // The fallback master holds no row itself: the log counts the series alone.
    expect(logger.info.mock.calls[0]![0]).toMatchObject({ held: 1, keep: 1, retire: 0 })
  })
})

// #377 goal ties, read under the director's ruling (the shape of #667): a row
// that is one of the person's goals' done event, or a series linked to one of
// their goals, is data of the person, so its copy is kept or detached, never
// retired. Only a boolean is read, folded into the one data bit.
describe('collapseDuplicates on Postgres: goal ties (#377 ruling)', () => {
  const actionsOf = (plan: Awaited<ReturnType<typeof collapseDuplicates>>) => ({
    keep: ids(plan!.groups[0]!.keep),
    losers: plan!.groups[0]!.losers.map(({ link, action }) => [link.id, action]),
  })

  /** A one-off in A (first imported) and in B (later), neither with data yet. */
  async function oneOffTwice(aCheckIns = 0) {
    const a = await plant({
      calendarId: CAL_A,
      googleEventId: 'goal-a',
      icalUid: UID_ONE_OFF,
      createdAt: T1,
      checkIns: aCheckIns,
    })
    const b = await plant({
      calendarId: CAL_B,
      googleEventId: 'goal-b',
      icalUid: UID_ONE_OFF,
      createdAt: T2,
    })
    return { a, b }
  }

  /** A series in A (first imported) and in B (later). */
  async function seriesTwice(aCheckIns = 0) {
    const a = await plant({
      calendarId: CAL_A,
      googleEventId: 'goal-s-a',
      icalUid: UID_SERIES,
      createdAt: T1,
      kind: 'series',
      checkIns: aCheckIns,
    })
    const b = await plant({
      calendarId: CAL_B,
      googleEventId: 'goal-s-b',
      icalUid: UID_SERIES,
      createdAt: T2,
      kind: 'series',
    })
    return { a, b }
  }

  it('keeps the copy whose row is a goal’s done event (GOAL-DONE)', async () => {
    const { a, b } = await oneOffTwice()
    await milestone(OWNER, b.event!)
    expect(actionsOf(await collapseDuplicates(OWNER))).toEqual({
      keep: [b.link],
      losers: [[a.link, 'retire']],
    })
  })

  it('detaches, never retires, a done-event copy behind one with check-ins', async () => {
    const { a, b } = await oneOffTwice(1)
    await milestone(OWNER, b.event!)
    expect(actionsOf(await collapseDuplicates(OWNER))).toEqual({
      keep: [a.link],
      losers: [[b.link, 'detach']],
    })
  })

  it('keeps the series linked to a goal (GOAL-SERIES)', async () => {
    const { a, b } = await seriesTwice()
    await goalLinkedTo(OWNER, b.series!)
    expect(actionsOf(await collapseDuplicates(OWNER))).toEqual({
      keep: [b.link],
      losers: [[a.link, 'retire']],
    })
  })

  it('detaches, never retires, a goal-linked series behind one with check-ins', async () => {
    const { a, b } = await seriesTwice(1)
    await goalLinkedTo(OWNER, b.series!)
    expect(actionsOf(await collapseDuplicates(OWNER))).toEqual({
      keep: [a.link],
      losers: [[b.link, 'detach']],
    })
  })

  it('detaches, never retires, a series one of whose rows is a goal’s done event', async () => {
    const { a, b } = await seriesTwice(1)
    const [row] = await db
      .insert(events)
      .values({ userId: OWNER, seriesId: b.series, title: TITLE, startAt: START })
      .returning({ id: events.id })
    await milestone(OWNER, row!.id)
    expect(actionsOf(await collapseDuplicates(OWNER))).toEqual({
      keep: [a.link],
      losers: [[b.link, 'detach']],
    })
  })

  it('leaves a detached goal-tied copy as it is, and counts it without naming the tie', async () => {
    const a = await plant({
      calendarId: CAL_A,
      googleEventId: 'goal-d-a',
      icalUid: UID_ONE_OFF,
      createdAt: T1,
      state: 'detached',
    })
    const b = await plant({
      calendarId: CAL_B,
      googleEventId: 'goal-d-b',
      icalUid: UID_ONE_OFF,
      createdAt: T2,
    })
    const goalId = await milestone(OWNER, a.event!)
    expect(actionsOf(await collapseDuplicates(OWNER))).toEqual({
      keep: [b.link],
      losers: [[a.link, 'already-detached']],
    })
    expect(logger.info.mock.calls[0]![0]).toMatchObject({ keptBothDetachedData: 1 })
    const logged = JSON.stringify(logger.info.mock.calls)
    expect(logged).not.toContain(goalId)
    expect(logged).not.toContain(GOAL_TITLE)
    expect(logged).not.toMatch(/goal/i)
  })

  it('reads only the person’s own goals: another person’s ties are no data of theirs', async () => {
    const { a, b } = await oneOffTwice()
    await milestone(OTHER, b.event!)
    const series = await seriesTwice()
    const [other] = await db
      .insert(events)
      .values({ userId: OTHER, title: TITLE, startAt: START })
      .returning({ id: events.id })
    await milestone(OTHER, other!.id)
    await goalLinkedTo(OTHER, series.b.series!)
    const plan = await collapseDuplicates(OWNER)
    const byKeeper = new Map(plan!.groups.map((group) => [ids(group.keep).join(','), group]))
    expect([...byKeeper.keys()].sort()).toEqual([a.link, series.a.link].sort())
    expect(byKeeper.get(a.link)!.losers.map((l) => l.action)).toEqual(['retire'])
    expect(byKeeper.get(series.a.link)!.losers.map((l) => l.action)).toEqual(['retire'])
  })

  it('writes nothing, and puts no goal field or id in the plan or the log', async () => {
    const { b } = await oneOffTwice()
    const series = await seriesTwice()
    const done = await milestone(OWNER, b.event!)
    const linked = await goalLinkedTo(OWNER, series.b.series!)
    const goalRows = () => Promise.all([db.select().from(goals), db.select().from(goalSeriesLinks)])
    const before = [await everything(), await goalRows()]
    const plan = await collapseDuplicates(OWNER)
    expect([await everything(), await goalRows()]).toEqual(before)
    for (const text of [JSON.stringify(plan), JSON.stringify(logger.info.mock.calls)]) {
      expect(text).not.toMatch(/goal/i)
      for (const secret of [done, linked, GOAL_TITLE]) expect(text).not.toContain(secret)
    }
  })

  // The reviewer's CHILD-RULE2 under the director's ruling, 16:23Z (Q1, Q2):
  // master B detached with a past check-in, master A active with no data, and
  // both overrides with no data. A and its override are kept; B and its
  // override are already detached, B counted as a detached copy with data.
  it('keeps the active master and its override over detached ones (CHILD-RULE2)', async () => {
    const masterA = await plant({
      calendarId: CAL_A,
      googleEventId: 'm-a',
      icalUid: UID_RECURRING,
      createdAt: T1,
      kind: 'series',
    })
    const masterB = await plant({
      calendarId: CAL_B,
      googleEventId: 'm-b',
      icalUid: UID_RECURRING,
      createdAt: T2,
      kind: 'series',
      state: 'detached',
      checkIns: 1,
    })
    const overrideA = await plant({
      calendarId: CAL_A,
      googleEventId: 'm-a_1',
      icalUid: UID_RECURRING,
      createdAt: T1,
      kind: 'override',
    })
    const overrideB = await plant({
      calendarId: CAL_B,
      googleEventId: 'm-b_1',
      icalUid: UID_RECURRING,
      createdAt: T2,
      kind: 'override',
      state: 'detached',
    })
    const plan = await collapseDuplicates(OWNER)
    const byKeeper = new Map(plan!.groups.map((group) => [ids(group.keep).join(','), group]))
    expect([...byKeeper.keys()].sort()).toEqual([masterA.link, overrideA.link].sort())
    expect(byKeeper.get(masterA.link)!.losers.map(({ link, action }) => [link.id, action])).toEqual(
      [[masterB.link, 'already-detached']],
    )
    expect(
      byKeeper.get(overrideA.link)!.losers.map(({ link, action }) => [link.id, action]),
    ).toEqual([[overrideB.link, 'already-detached']])
    expect(logger.info.mock.calls[0]![0]).toMatchObject({
      held: 0,
      keep: 2,
      retire: 0,
      detach: 0,
      alreadyDetached: 2,
      keptBothDetachedData: 1,
    })
  })
})
