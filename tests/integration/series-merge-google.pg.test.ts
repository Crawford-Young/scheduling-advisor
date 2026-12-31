import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Merging a series the Google Calendar import made (cybond-specs#90) against a
// real Postgres: the merge takes it off the import, no later sync brings it
// back, overwrites or doubles it, and Undo puts it back as it was. The real
// sync, merge, sweep and calendar writes run; only the Google read client,
// `next/cache` and `server-only` are mocked. Every title here is invented.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, asc, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  conversations,
  events,
  eventSeries,
  goals,
  goalSeriesLinks,
  googleEventLinks,
  googleImportCalendars,
  messages,
  seriesMerges,
  users,
} from '@/db/schema'
import { importedRowIds } from '@/server/google-import/links'
import { MERGED_ETAG } from '@/lib/google-import'
import { updateEventFor } from '@/server/core/events'
import { countOpenedSessionsFor } from '@/server/core/series-opened-count'
import { createSeriesFor, deleteSeriesFor, updateSeriesFor } from '@/server/core/series'
import {
  mergeSeriesFor,
  previewSeriesMergeFor,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'
import {
  disconnectImport,
  restoreImport,
  setImportCalendarSelected,
} from '@/server/google-import/manage'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { createTurnRefs } from '@/lib/chat/turn-refs'
import { savedProposal } from '@/server/chat-retry-guard'
import { proposeChatSeriesChanges } from '@/server/chat-series-changes'
import { readTurnInputs } from '@/server/chat-turn-inputs'
import { readChangesSince, savedEventSince, savedSeriesSince } from '@/server/queries/chat-retry'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '90000000-0000-4000-8000-000000000090'
const CAL = 'person@example.com'
const MASTER = 'walk0001'
const MS_PER_DAY = 86_400_000
const HOUR = 60
const TODAY = new Date(new Date().setUTCHours(0, 0, 0, 0)).getTime()

/** 06:00 UTC, `days` from today, moved by `minutes`. */
const at = (days: number, minutes = 0): Date =>
  new Date(TODAY + days * MS_PER_DAY + (6 * HOUR + minutes) * 60_000)
const googleTime = (when: Date) => ({ dateTime: when.toISOString(), timeZone: 'UTC' })

function item(fields: Record<string, unknown>, start = at(-7), length = 30): GoogleEvent {
  return {
    id: MASTER,
    status: 'confirmed',
    etag: `"${JSON.stringify(fields).length}-${start.getTime()}"`,
    updated: new Date().toISOString(),
    summary: 'Walk',
    iCalUID: `${MASTER}@google.com`,
    start: googleTime(start),
    end: googleTime(new Date(start.getTime() + length * 60_000)),
    eventType: 'default',
    ...fields,
  } as unknown as GoogleEvent
}

const DAILY = { recurrence: ['RRULE:FREQ=DAILY'] }
const child = (days: number, fields: Record<string, unknown>, start = at(days)): GoogleEvent => {
  const id = `${MASTER}_${at(days)
    .toISOString()
    .replace(/[-:]|\.\d+/g, '')}`
  return item(
    { id, recurringEventId: MASTER, originalStartTime: googleTime(at(days)), ...fields },
    start,
  )
}
const walk = item(DAILY)
const cancelled = child(4, { status: 'cancelled' })
const moved = child(6, { summary: 'Walk far' }, at(6, 2 * HOUR))
const LISTED = [walk, cancelled, moved]

/** One sync that reads `listed`, on a delta or a full list as the stored token says. */
async function sync(listed: readonly GoogleEvent[]): Promise<void> {
  read.listGoogleEvents.mockResolvedValue({
    kind: 'events',
    events: listed,
    nextSyncToken: `token-${Math.random()}`,
  })
  const outcome = await syncGoogleCalendar(OWNER, CAL, new Date())
  expect(JSON.stringify(outcome)).not.toMatch(/error|failed/i)
}

/** Everything the person has: what a later sync has to leave as it is. */
async function standing() {
  const [rows, series] = await Promise.all([
    db.select().from(events).where(eq(events.userId, OWNER)).orderBy(asc(events.id)),
    db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER)).orderBy(asc(eventSeries.id)),
  ])
  return { rows, series }
}

const linksNow = () =>
  db
    .select({ link: googleEventLinks, stamp: sql<string>`${googleEventLinks.updatedAt}::text` })
    .from(googleEventLinks)
    .where(eq(googleEventLinks.userId, OWNER))
    .orderBy(asc(googleEventLinks.googleEventId))

/** What each event and rule is, without the stamps a merge and its Undo move. */
async function shape() {
  const { rows, series } = await standing()
  return {
    rows: rows.map((row) => ({ ...row, updatedAt: null })),
    series: series.map((row) => ({ ...row, updatedAt: null })),
  }
}

async function importedId(): Promise<string> {
  const [link] = await db
    .select({ id: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.googleEventId, MASTER)))
  return link!.id!
}

async function ownSeries(title = 'Stretch'): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'weekly',
    weekdays: [1],
    startMinutes: 20 * HOUR,
    durationMin: 30,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

async function merge(...seriesIds: string[]): Promise<{ seriesId: string; mergeId: string }> {
  const result = await mergeSeriesFor(OWNER, { seriesIds, title: 'Moving' })
  if (!('data' in result)) throw new Error(JSON.stringify(result))
  return result.data
}

const undo = (mergeId: string) => undoSeriesMergeFor(OWNER, { mergeId })
const upcomingOf = async (seriesId: string) =>
  (await standing()).rows.filter((row) => row.seriesId === seriesId && row.startAt! > new Date())
const selected = (on: boolean) => setImportCalendarSelected(OWNER, CAL, on, new Date())
const expireToken = () =>
  db
    .update(googleImportCalendars)
    .set({ syncToken: null })
    .where(eq(googleImportCalendars.userId, OWNER))

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'pg-90@example.test', name: 'Person' })
})

let google: string
let own: string

beforeEach(async () => {
  await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
  await db.delete(seriesMerges).where(eq(seriesMerges.userId, OWNER))
  await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.update(eventSeries).set({ mergedIntoId: null }).where(eq(eventSeries.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  await sync(LISTED)
  google = await importedId()
  own = await ownSeries()
})

describe('merging a series from Google Calendar', () => {
  it('says so first, without holding the merge back', async () => {
    const preview = await previewSeriesMergeFor(OWNER, { seriesIds: [google, own] })
    expect(preview).toMatchObject({
      data: {
        refusals: [],
        notices: [
          '“Walk” comes from Google Calendar. After this, Cybond is in charge of it, and later changes in Google no longer reach it. Marking it private in Google no longer makes it private here.',
        ],
      },
    })
  })

  it('moves its sessions over, lets go of their links and leaves the skipped day empty', async () => {
    const before = [...(await upcomingOf(google)), ...(await upcomingOf(own))]
    const { seriesId } = await merge(google, own)

    const after = await upcomingOf(seriesId)
    expect(after.map((row) => row.id).sort()).toEqual(before.map((row) => row.id).sort())
    const starts = after.map((row) => row.startAt!.getTime())
    expect(starts).not.toContain(at(4).getTime())
    expect(starts).not.toContain(at(6).getTime())
    // The moved one still counts as the session of the day it came from.
    const far = after.find((row) => row.startAt!.getTime() === at(6, 2 * HOUR).getTime())
    expect(far).toMatchObject({ title: 'Walk far', movedFromAt: at(6) })

    const links = (await linksNow()).map(({ link }) => link)
    expect(links).toHaveLength(3)
    expect(links.every((link) => link.state === 'detached' && link.etag === MERGED_ETAG)).toBe(true)
    expect(links.every((link) => link.eventId === null)).toBe(true)
    expect(await generateEvents(OWNER)).toBe(0)
  })

  it('keeps a day cancelled in Google empty when it makes the days a series was behind', async () => {
    const rows = await upcomingOf(google)
    const behind = rows.filter((row) => row.startAt! > at(3))
    for (const row of behind) await db.delete(events).where(eq(events.id, row.id))
    await db
      .update(eventSeries)
      .set({ generatedThrough: at(3) })
      .where(eq(eventSeries.id, google))
    const { seriesId } = await merge(google, own)
    const starts = (await upcomingOf(seriesId))
      .filter((row) => row.startAt!.getUTCHours() === 6)
      .map((row) => row.startAt!.getTime())
    expect(starts).toContain(at(5).getTime())
    expect(starts).not.toContain(at(4).getTime())
    expect(new Set(starts).size).toBe(starts.length)
  })

  it('leaves what was checked in, planned by hand or linked to a goal as any merge does', async () => {
    const [checked, planned, reminded] = await upcomingOf(google)
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checked!.id,
      seriesId: google,
      occurredAt: checked!.startAt!,
      results: [],
    })
    const details = [{ id: 'b1', kind: 'note', label: 'Bring', text: 'Water' }]
    await db.execute(
      sql`update events set details = ${JSON.stringify(details)}::jsonb where id = ${planned!.id}`,
    )
    await db.update(events).set({ remindMinutesBefore: 15 }).where(eq(events.id, reminded!.id))
    const [goal] = await db
      .insert(goals)
      .values({ userId: OWNER, title: 'Move', kind: 'ongoing', startedOn: '2026-01-01' })
      .returning({ id: goals.id })
    await db.insert(goalSeriesLinks).values({ goalId: goal!.id, userId: OWNER, seriesId: google })
    const goalsOf = async () =>
      (await db.select().from(goalSeriesLinks)).map((link) => link.seriesId).sort()
    const before = await shape()

    const { seriesId, mergeId } = await merge(google, own)

    const rows = new Map((await standing()).rows.map((row) => [row.id, row]))
    expect(rows.get(checked!.id)!.seriesId).toBe(google)
    expect(rows.get(planned!.id)).toMatchObject({ seriesId, details })
    expect(rows.get(reminded!.id)).toMatchObject({ seriesId, remindMinutesBefore: 15 })
    expect(await goalsOf()).toEqual([google, seriesId].sort())
    await sync(LISTED)
    expect(new Map((await standing()).rows.map((row) => [row.id, row]))).toEqual(rows)

    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
    expect(await goalsOf()).toEqual([google])
    expect(await db.select().from(checkIns)).toMatchObject([
      { eventId: checked!.id, seriesId: google },
    ])
    await db.delete(goals).where(eq(goals.id, goal!.id))
  })

  it('lets one of two merges at once through, whole', async () => {
    const other = await ownSeries('Read')
    const results = await Promise.all([
      mergeSeriesFor(OWNER, { seriesIds: [google, own], title: 'One' }),
      mergeSeriesFor(OWNER, { seriesIds: [google, other], title: 'Two' }),
    ])
    expect(results.filter((result) => 'data' in result)).toHaveLength(1)
    const { series } = await standing()
    expect(series.filter((row) => ['One', 'Two'].includes(row.title))).toHaveLength(1)
    expect(await db.select().from(seriesMerges)).toHaveLength(1)
  })

  it('merges two series from Google with each other', async () => {
    const second = item(
      { ...DAILY, id: 'swim0001', summary: 'Swim', iCalUID: 'swim@x' },
      at(-7, 300),
    )
    await sync([second])
    const [swim] = await db.select().from(eventSeries).where(eq(eventSeries.title, 'Swim'))
    await merge(google, swim!.id)
    const before = await standing()
    await expireToken()
    await sync([...LISTED, second])
    expect(await standing()).toEqual(before)
  })
})

describe('a series from Google that repeats every month', () => {
  const start = at(5)
  const monthly = (fields: Record<string, unknown> = {}): GoogleEvent =>
    item(
      {
        id: 'bills0001',
        iCalUID: 'bills@x',
        summary: 'Bills',
        recurrence: [`RRULE:FREQ=MONTHLY;BYMONTHDAY=${Math.min(28, start.getUTCDate())}`],
        ...fields,
      },
      start.getUTCDate() > 28 ? new Date(start.getTime() + 5 * MS_PER_DAY) : start,
    )
  const billsId = async (): Promise<string> =>
    (await db.select().from(eventSeries).where(eq(eventSeries.title, 'Bills')))[0]!.id

  it('leaves its sessions as they are through every later sync, and Undo restores all', async () => {
    await sync([monthly()])
    const bills = await billsId()
    const planned = await upcomingOf(bills)
    expect(planned.length).toBeGreaterThan(0)
    const [before, links] = [await shape(), await linksNow()]

    const { mergeId } = await merge(own, bills)
    const standingNow = await standing()
    const loose = standingNow.rows.filter((row) => row.seriesId === null)
    expect(loose.map((row) => row.id)).toEqual(planned.map((row) => row.id))
    const changed = [...LISTED, monthly({ summary: 'Rent' })]
    await sync(changed)
    await expireToken()
    await sync(changed)
    expect((await standing()).rows.filter((row) => row.seriesId !== google)).toEqual(
      standingNow.rows.filter((row) => row.seriesId !== google),
    )

    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
    expect(await linksNow()).toEqual(links)
    await sync(changed)
    expect((await upcomingOf(bills)).every((row) => row.title === 'Rent')).toBe(true)
    expect(await upcomingOf(bills)).toHaveLength(planned.length)
  })
})

const renamed = item({ ...DAILY, summary: 'Hike' })
const later = item({ ...DAILY }, at(-7, 90))
const weekdaysOnly = item({ recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU,TH'] })

describe('every sync after the merge', () => {
  it.each([
    ['nothing changed', LISTED],
    ['the title changed in Google', [renamed, cancelled, moved]],
    ['the time changed in Google', [later, cancelled, moved]],
    ['the rule changed in Google', [weekdaysOnly, cancelled, moved]],
    ['one occurrence moved in Google', [...LISTED, child(9, {}, at(9, 45))]],
    ['one occurrence was cancelled in Google', [...LISTED, child(9, { status: 'cancelled' })]],
    ['the series was deleted in Google', [item({ ...DAILY, status: 'cancelled' })]],
  ])('leaves everything as it is when %s', async (_, listed) => {
    await merge(google, own)
    const before = await standing()
    // A delta, then a full list (an expired token), then the sweep.
    await sync(listed)
    expect(await standing()).toEqual(before)
    await expireToken()
    await sync(listed.filter((event) => event.recurringEventId || event.status !== 'cancelled'))
    expect(await standing()).toEqual(before)
    expect(await generateEvents(OWNER)).toBe(0)
  })

  it('holds when the calendar is unpicked and picked again', async () => {
    await merge(google, own)
    const before = await standing()
    await selected(false)
    await selected(true)
    await sync([renamed, cancelled, moved])
    expect(await standing()).toEqual(before)
  })

  it.each(['keep', 'remove'] as const)(
    'holds through a disconnect that says %s, and a reconnect',
    async (mode) => {
      await merge(google, own)
      const before = await standing()
      await disconnectImport(OWNER, mode, new Date())
      expect(await standing()).toEqual(before)
      await selected(true)
      await sync(LISTED)
      expect(await standing()).toEqual(before)
    },
  )

  it('holds through Restore while the merged series stands', async () => {
    await merge(google, own)
    const before = await standing()
    await restoreImport(OWNER, CAL, new Date())
    await sync(LISTED)
    expect(await standing()).toEqual(before)
  })

  it('calls off a sync that read before the merge', async () => {
    let merged = false
    read.listGoogleEvents.mockImplementation(async () => {
      if (!merged) {
        merged = true
        await merge(google, own)
      }
      return { kind: 'events', events: [renamed, cancelled, moved], nextSyncToken: 'raced' }
    })
    await syncGoogleCalendar(OWNER, CAL, new Date())
    const { rows, series } = await standing()
    expect(series.map((row) => row.title).sort()).toEqual(['Moving', 'Stretch', 'Walk'])
    expect(rows.some((row) => row.title === 'Hike')).toBe(false)
    const starts = rows.map((row) => row.startAt!.getTime())
    expect(new Set(starts).size).toBe(starts.length)
  })
})

/** What Google makes of "this and following" on `days`: the new series' id, and its fields. */
const tailId = (days: number): string => `${MASTER}_R${compact(at(days))}`
const compact = (when: Date): string => when.toISOString().replace(/[-:]|\.\d+|Z/g, '')
const tail = (days: number, fields: Record<string, unknown> = {}): GoogleEvent =>
  item(
    {
      ...DAILY,
      id: tailId(days),
      iCalUID: `${tailId(days)}@google.com`,
      summary: 'Hike',
      ...fields,
    },
    at(days, 3 * HOUR),
  )
const endedAt = (days: number, master = walk): GoogleEvent => ({
  ...master,
  etag: `"ended-${days}"`,
  recurrence: [`RRULE:FREQ=DAILY;UNTIL=${compact(new Date(at(days).getTime() - 1000))}Z`],
})
const tailChild = (
  days: number,
  on: number,
  fields: Record<string, unknown>,
  start = at(on, 3 * HOUR),
): GoogleEvent =>
  item(
    {
      // Google names the instances of the later part by the first id.
      id: `${MASTER}_${compact(at(on, 3 * HOUR))}Z`,
      recurringEventId: tailId(days),
      iCalUID: `${tailId(days)}@google.com`,
      originalStartTime: googleTime(at(on, 3 * HOUR)),
      ...fields,
    },
    start,
  )

describe('"this and following" in Google after the merge', () => {
  const split = [endedAt(5), cancelled, tail(5)]

  it.each([
    ['the later part', split],
    ['a later part of the later part', [endedAt(5), endedAt(9, tail(5)), tail(9)]],
    ['a later part named after both', [tail(9, { id: `${tailId(5)}_R${compact(at(9))}` })]],
    ['a later part of all-day dates', [tail(5, { id: `${MASTER}_R20990101` })]],
    ['a changed occurrence of it', [tailChild(5, 8, { summary: 'Far' }, at(8, 5 * HOUR))]],
    ['a cancelled occurrence of it', [...split, tailChild(5, 8, { status: 'cancelled' })]],
  ])('holds %s, on a delta and on a full list', async (_, listed) => {
    await merge(google, own)
    const before = await standing()
    await sync(listed)
    expect(await standing()).toEqual(before)
    await expireToken()
    await sync(listed)
    expect(await standing()).toEqual(before)
  })

  it('follows it after Undo as if no merge had been', async () => {
    const { mergeId } = await merge(google, own)
    await sync(split)
    await undo(mergeId)
    await sync(split)
    const titles = (await standing()).series.map((row) => row.title).sort()
    expect(titles).toEqual(['Hike', 'Stretch', 'Walk'])
    const after = (await standing()).rows.filter((row) => row.startAt! > at(5))
    expect(after.some((row) => row.title === 'Hike')).toBe(true)
    expect(after.filter((row) => row.title === 'Walk')).toEqual([])
    const starts = (await standing()).rows.map((row) => `${row.title}${row.startAt!.getTime()}`)
    expect(new Set(starts).size).toBe(starts.length)
  })

  it('follows it in a series that is not merged', async () => {
    await sync(split)
    expect((await standing()).series.map((row) => row.title)).toContain('Hike')
  })

  it('goes by the part it was cut from when only another part is merged', async () => {
    await sync(split)
    await merge(google, own)
    await sync([tail(9, { summary: 'Climb' })])
    expect((await standing()).series.map((row) => row.title)).toContain('Climb')
  })
})

describe('Undo', () => {
  it('gives each series, session and link back as it was', async () => {
    const [before, links] = [await shape(), await linksNow()]
    const { mergeId } = await merge(google, own)
    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
    expect(await linksNow()).toEqual(links)

    await sync(LISTED)
    expect(await shape()).toEqual(before)
    expect(await generateEvents(OWNER)).toBe(0)
  })

  it('lets the next sync write what a sync in between passed over', async () => {
    const { mergeId } = await merge(google, own)
    const listed = [renamed, cancelled, moved, child(9, { status: 'cancelled' })]
    await sync(listed)
    expect(await undo(mergeId)).toHaveProperty('data')
    await sync(listed)

    const rows = await upcomingOf(google)
    expect(new Set(rows.map((row) => row.title))).toEqual(new Set(['Hike', 'Walk far']))
    const starts = rows.map((row) => row.startAt!.getTime())
    expect(starts).not.toContain(at(9).getTime())
    expect(new Set(starts).size).toBe(starts.length)
  })

  it('follows a deletion in Google again', async () => {
    const { mergeId } = await merge(google, own)
    await undo(mergeId)
    await sync([item({ ...DAILY, status: 'cancelled' })])
    expect(await upcomingOf(google)).toEqual([])
  })

  it('leaves it known but not followed when the calendar was unpicked meanwhile', async () => {
    const { mergeId } = await merge(google, own)
    await selected(false)
    expect(await undo(mergeId)).toHaveProperty('data')
    const before = await standing()
    await selected(true)
    await sync([renamed, cancelled, moved])
    expect(await standing()).toEqual(before)
  })
})

describe('what the merge never does', () => {
  it('sends nothing to Google, in the merge, a later sync or Undo', async () => {
    const sent = vi.spyOn(globalThis, 'fetch')
    const { mergeId } = await merge(google, own)
    await sync(LISTED)
    await undo(mergeId)
    const hosts = sent.mock.calls.map(([target]) =>
      String(target instanceof Request ? target.url : target),
    )
    sent.mockRestore()
    expect(hosts.filter((host) => host.includes('google'))).toEqual([])
  })

  it('leaves a merged series the person deleted deleted, until Restore', async () => {
    const { seriesId } = await merge(google, own)
    expect(await deleteSeriesFor(OWNER, { id: seriesId, mode: 'deleteFuture' })).toHaveProperty(
      'data',
    )
    await expireToken()
    await sync(LISTED)
    expect((await standing()).rows.filter((row) => row.startAt! > new Date())).toEqual([])

    await restoreImport(OWNER, CAL, new Date())
    await sync(LISTED)
    expect((await standing()).rows.some((row) => row.startAt! > new Date())).toBe(true)
  })
})

describe('Restore through a chain of merges', () => {
  const deleted = async (id: string): Promise<void> => {
    expect(await deleteSeriesFor(OWNER, { id, mode: 'deleteFuture' })).toHaveProperty('data')
  }
  const upcomingWalks = async () =>
    (await standing()).rows.filter((row) => row.title === 'Walk' && row.startAt! > new Date())
  const restored = async () => {
    await restoreImport(OWNER, CAL, new Date())
    await sync(LISTED)
    return upcomingWalks()
  }
  /** Google and a series in one, that in another, and so on. */
  async function chain(levels: number) {
    const made = [await merge(google, own)]
    for (let level = 1; level < levels; level += 1) {
      made.push(await merge(made[level - 1]!.seriesId, await ownSeries(`Other ${level}`)))
    }
    return made
  }

  it.each([2, 3])(
    'brings the series back once the last of %i merges is deleted',
    async (levels) => {
      const made = await chain(levels)
      await deleted(made.at(-1)!.seriesId)
      expect(await upcomingWalks()).toEqual([])
      expect((await restored()).length).toBeGreaterThan(0)
    },
  )

  it.each([2, 3])(
    'leaves everything as it is while the last of %i merges stands',
    async (levels) => {
      await chain(levels)
      const before = await standing()
      await restored()
      expect(await standing()).toEqual(before)
    },
  )

  it('leaves the merge an undone one gave back', async () => {
    const made = await chain(3)
    await undo(made[2]!.mergeId)
    await undo(made[1]!.mergeId)
    const before = await standing()
    await restored()
    expect(await standing()).toEqual(before)
  })

  it('goes past an undone merge in the middle', async () => {
    const [first, second] = await chain(2)
    await undo(second!.mergeId)
    const again = await merge(first!.seriesId, await ownSeries('Later'))
    const before = await standing()
    await restored()
    expect(await standing()).toEqual(before)
    await deleted(again.seriesId)
    expect((await restored()).length).toBeGreaterThan(0)
  })
})

describe('what counts as imported', () => {
  const upcomingOut = async (): Promise<string[]> => {
    const imported = await importedRowIds(OWNER)
    const { rows } = await standing()
    return rows
      .filter((row) => row.startAt! > new Date())
      .filter((row) => !imported.events.has(row.id) && !imported.series.has(row.seriesId ?? ''))
      .map((row) => row.title)
  }

  it('is a merged series that holds one from Google, at any depth, until Undo', async () => {
    const before = await importedRowIds(OWNER)
    const first = await merge(google, own)
    expect((await importedRowIds(OWNER)).series).toEqual(new Set([google, first.seriesId]))
    expect(await upcomingOut()).toEqual([])
    const second = await merge(first.seriesId, await ownSeries('Other'))
    expect((await importedRowIds(OWNER)).series).toContain(second.seriesId)
    expect(await upcomingOut()).toEqual([])
    await undo(second.mergeId)
    expect(new Set(await upcomingOut())).toEqual(new Set(['Other']))
    await undo(first.mergeId)
    expect(await importedRowIds(OWNER)).toEqual(before)
  })

  it('is each planned session it lists', async () => {
    await sync([item({ recurrence: ['RRULE:FREQ=MONTHLY'] }, at(3))])
    await merge(await importedId(), own)
    expect((await standing()).rows.some((row) => row.seriesId === null)).toBe(true)
    expect(await upcomingOut()).toEqual([])
  })

  it('is no merged series of the person alone', async () => {
    const { seriesId } = await merge(own, await ownSeries('Other'))
    expect((await importedRowIds(OWNER)).series).not.toContain(seriesId)
  })
})

describe('sharing', () => {
  it('keeps a session made private by hand private, through a new time and through Undo', async () => {
    const day = (row: { startAt: Date | null }) => row.startAt!.toISOString().slice(0, 10)
    await db.update(eventSeries).set({ visibility: 'friends' }).where(eq(eventSeries.userId, OWNER))
    await db.update(events).set({ visibility: 'friends' }).where(eq(events.userId, OWNER))
    const [, chosen] = await upcomingOf(google)
    await updateEventFor(OWNER, { id: chosen!.id, visibility: 'private' })
    const levels = async (seriesId: string) =>
      new Map(
        (await upcomingOf(seriesId))
          .filter((row) => day(row) === day(chosen!))
          .map((row) => [row.startAt!.getUTCHours(), row.visibility]),
      )

    const first = await merge(google, own)
    const rows = (await upcomingOf(first.seriesId)).map((row) => row.visibility)
    expect(rows.filter((level) => level === 'private')).toHaveLength(1)
    await undo(first.mergeId)
    // Google moves the series an hour on: its sessions are made anew, the choice holds.
    await sync([item(DAILY, at(-7, HOUR))])
    expect(await levels(google)).toEqual(new Map([[7, 'private']]))

    const second = await merge(google, own)
    const edited = await updateSeriesFor(OWNER, { id: second.seriesId, startMinutes: 9 * HOUR })
    expect(edited).toHaveProperty('data')
    expect((await levels(second.seriesId)).get(9)).toBe('private')
  })

  it('holds every session to the stricter of the two, and Undo gives each its own back', async () => {
    await db.update(eventSeries).set({ visibility: 'friends' }).where(eq(eventSeries.id, google))
    await db.update(events).set({ visibility: 'friends' }).where(eq(events.seriesId, google))
    await db.update(eventSeries).set({ visibility: 'busy' }).where(eq(eventSeries.id, own))
    await db.update(events).set({ visibility: 'busy' }).where(eq(events.seriesId, own))
    const [first] = await upcomingOf(google)
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, first!.id))
    const before = await shape()

    const { seriesId, mergeId } = await merge(google, own)
    const levels = new Map((await upcomingOf(seriesId)).map((row) => [row.id, row.visibility]))
    expect(levels.get(first!.id)).toBe('private')
    expect(new Set(levels.values())).toEqual(new Set(['private', 'busy']))

    await sync([renamed])
    expect((await upcomingOf(seriesId)).every((row) => row.visibility !== 'friends')).toBe(true)
    await undo(mergeId)
    expect(await shape()).toEqual(before)
  })
})

describe('what a Retry reads as changed since the question', () => {
  const HOUR_MS = 3_600_000
  const question = (): Date => new Date(Date.now() - HOUR_MS)
  /** Everything there is was made before the question, and changed since. */
  const madeBefore = async (): Promise<void> => {
    const createdAt = new Date(Date.now() - 2 * HOUR_MS)
    await db.update(events).set({ createdAt }).where(eq(events.userId, OWNER))
    await db.update(eventSeries).set({ createdAt }).where(eq(eventSeries.userId, OWNER))
  }
  const changedTitles = async (): Promise<Set<string>> => {
    const { events: changed, series } = await readChangesSince(OWNER, question())
    return new Set([...changed, ...series].map(({ title }) => title))
  }
  const monthly = item(
    { id: 'bills0001', summary: 'Bills', recurrence: ['RRULE:FREQ=MONTHLY'] },
    at(3),
  )
  const monthlyId = async (): Promise<string> =>
    (await standing()).series.find(({ title }) => title === 'Bills')!.id

  it('leaves out each session of a merge that holds one from Google, at any depth', async () => {
    await sync([...LISTED, monthly])
    const alone = await ownSeries('Alone')
    const first = await merge(google, await monthlyId(), own)
    await madeBefore()
    expect(await changedTitles()).toEqual(new Set(['Alone']))
    await merge(first.seriesId, await ownSeries('Other'))
    await madeBefore()
    expect(await changedTitles()).toEqual(new Set(['Alone']))
    expect((await upcomingOf(alone)).length).toBeGreaterThan(0)
  })

  it('leaves out a merged series made since, and lists the person own series it took in', async () => {
    await merge(google, own)
    expect(await changedTitles()).toEqual(new Set(['Stretch']))
  })

  it('finds no saved copy in it, and still finds the person own', async () => {
    const alone = await ownSeries('Alone')
    const { seriesId } = await merge(google, own)
    await db
      .update(eventSeries)
      .set({ startsAt: at(-1) })
      .where(eq(eventSeries.userId, OWNER))
    const { rows, series } = await standing()
    const savedSession = ({ title, startAt }: (typeof rows)[number]) =>
      savedEventSince(OWNER, question(), { title, startAt: startAt! })
    const savedRule = (id: string) => {
      const row = series.find((each) => each.id === id)!
      return savedSeriesSince(OWNER, question(), {
        ...row,
        startsAt: row.startsAt!,
        dayOfMonth: null,
      })
    }
    const inMerge = rows.filter((row) => row.seriesId === seriesId)
    expect(inMerge.length).toBeGreaterThan(0)
    for (const row of inMerge) expect(await savedSession(row)).toBeNull()
    expect(await savedRule(seriesId)).toBeNull()
    expect(await savedSession(rows.find((row) => row.seriesId === alone)!)).not.toBeNull()
    expect((await savedRule(alone))?.id).toBe(alone)
  })
})

describe('which later part goes by a merge', () => {
  /** Whether the series `id` is on the calendar after a sync that lists it. */
  const comesIn = async (id: string, iCalUID: string): Promise<boolean> => {
    await sync([walk, item({ ...DAILY, id, iCalUID, summary: 'Later' }, at(1, 30))])
    return (await standing()).series.some(({ title }) => title === 'Later')
  }

  it('is told by the id Google gives it, never by its iCalUID', async () => {
    await merge(google, own)
    expect(await comesIn('other0001', `${MASTER}_R20990101@google.com`)).toBe(true)
  })

  it('is no other series whose iCalUID looks like a part of the merged one', async () => {
    await sync([item({ ...DAILY, id: 'class0001', iCalUID: 'class_R10000001@vendor.example' })])
    const classId = (
      await db
        .select({ id: googleEventLinks.seriesId })
        .from(googleEventLinks)
        .where(eq(googleEventLinks.googleEventId, 'class0001'))
    )[0]!.id!
    await merge(classId, own)
    expect(await comesIn('class0002', 'class_R10000002@vendor.example')).toBe(true)
  })

  it('still is the one with the id of the merged series', async () => {
    await merge(google, own)
    expect(await comesIn(`${MASTER}_R20990101`, 'any@vendor.example')).toBe(false)
  })
})

describe('what a chat turn is built from on its own', () => {
  const HOUR_MS = 3_600_000
  const GOOGLE_TITLES = /Walk|Bills/
  const agoBy = (hours: number): Date => new Date(Date.now() - hours * HOUR_MS)
  const monthly = item(
    { id: 'bills0001', summary: 'Bills', recurrence: ['RRULE:FREQ=MONTHLY'] },
    at(3),
  )

  /** Moved, listed and generated sessions of a merge in a merge, and rows of the person's own. */
  async function nested(): Promise<string> {
    await sync([...LISTED, monthly])
    await ownSeries('Reading')
    await db.insert(events).values({ userId: OWNER, title: 'Dentist', startAt: at(0, 60) })
    const billsId = (await standing()).series.find(({ title }) => title === 'Bills')!.id
    const first = await mergeSeriesFor(OWNER, {
      seriesIds: [google, billsId, own],
      title: 'Walk and stretch',
    })
    if (!('data' in first)) throw new Error(JSON.stringify(first))
    const top = await mergeSeriesFor(OWNER, {
      seriesIds: [first.data.seriesId, await ownSeries('Other')],
      title: 'Walk, stretch and other',
    })
    if (!('data' in top)) throw new Error(JSON.stringify(top))
    const { rows } = await standing()
    const upcoming = rows.filter((row) => row.startAt! > new Date())
    expect(upcoming.some((row) => row.title === 'Bills' && row.seriesId === null)).toBe(true)
    expect(upcoming.some((row) => row.seriesId === top.data.seriesId)).toBe(true)
    // One the sweep makes later stands in the merged series, with no record of its own.
    await db.insert(events).values({
      userId: OWNER,
      title: 'Walk',
      seriesId: top.data.seriesId,
      startAt: at(0, 90),
      endAt: at(0, 120),
    })
    return top.data.seriesId
  }

  /** The messages and the system prompt of a Retry of a question asked `hours` ago. */
  async function turnText(hours: number): Promise<string> {
    const [chat] = await db.insert(conversations).values({ userId: OWNER }).returning()
    const message = 'Plan my week'
    await db.insert(messages).values({
      conversationId: chat!.id,
      role: 'user',
      content: message,
      createdAt: agoBy(hours),
    })
    const inputs = await readTurnInputs({
      userId: OWNER,
      conversationId: chat!.id,
      sessionEventId: null,
      message,
      retrying: true,
      requestStartedAt: Date.now(),
      readTimeZone: async () => 'UTC',
    })
    return JSON.stringify([inputs.messages, inputs.instructions])
  }

  it.each([
    ['made', 1, 0],
    ['changed', 1, 2],
  ])('names only rows of the person own: all %s since the question', async (_, asked, made) => {
    await nested()
    const createdAt = agoBy(made)
    await db.update(events).set({ createdAt }).where(eq(events.userId, OWNER))
    await db.update(eventSeries).set({ createdAt }).where(eq(eventSeries.userId, OWNER))

    const text = await turnText(asked)
    expect(text).toContain('Changed on the calendar since this question')
    expect(text).toContain('Dentist')
    expect(text).toContain('Reading')
    expect(text).not.toMatch(GOOGLE_TITLES)
  })

  it('answers no proposal with a row of the merge, and still with one of the person own', async () => {
    await nested()
    const turn = { userId: OWNER, since: agoBy(1), timeZone: 'UTC', refs: createTurnRefs() }
    const asked = ({ title, startAt }: { title: string; startAt: Date | null }) => {
      const [date, time] = startAt!.toISOString().split('T')
      return savedProposal(turn, { title, date: date!, start: time!.slice(0, 5) })
    }
    const { rows } = await standing()
    const fromGoogle = rows.filter(({ title }) => GOOGLE_TITLES.test(title))
    expect(fromGoogle.length).toBeGreaterThan(2)
    for (const row of fromGoogle) expect(await asked(row)).toBeNull()
    const dentist = rows.find(({ title }) => title === 'Dentist')!
    expect(JSON.stringify(await asked(dentist))).toContain('Already on the calendar')
  })

  it('puts no note about the import on a card for the merged series', async () => {
    const card = async (id: string, expectedTitle: string): Promise<string> => {
      const refs = createTurnRefs()
      const changes = [{ ref: refs.series.refFor(id), expectedTitle, title: 'Evening' }]
      const options = { refs, timeZone: 'UTC', now: new Date(), confirmed: [], drawn: new Set('') }
      const proposal = await proposeChatSeriesChanges(OWNER, { changes }, options)
      expect(proposal).toHaveProperty('cards')
      return JSON.stringify(proposal)
    }
    expect(await card(google, 'Walk')).toContain('Google')
    expect(await card(await nested(), 'Walk, stretch and other')).not.toContain('Google')
  })
})

describe('a private session a Google link names', () => {
  const SHARED = { visibility: 'friends', upcomingSharing: 'share' } as const
  const farId = async (): Promise<string> =>
    (await standing()).rows.find(({ title }) => title === 'Walk far')!.id
  const row = async (id: string) => {
    const [found] = await db.select().from(events).where(eq(events.id, id))
    return found!
  }
  const levels = async (seriesId: string): Promise<Set<string>> =>
    new Set(
      (await upcomingOf(seriesId))
        .filter(({ title }) => title !== 'Walk far')
        .map(({ visibility }) => visibility),
    )
  const openedCount = async (seriesId: string): Promise<number> => {
    const result = await countOpenedSessionsFor(OWNER, { seriesId, visibility: 'friends' })
    if (!('data' in result)) throw new Error(JSON.stringify(result))
    return result.data.count
  }
  const open = async (id: string): Promise<void> => {
    expect(await updateSeriesFor(OWNER, { id, ...SHARED })).toHaveProperty('data')
  }
  let far: string

  beforeEach(async () => {
    far = await farId()
    await db.update(eventSeries).set({ visibility: 'busy' }).where(eq(eventSeries.userId, OWNER))
    await db
      .update(events)
      .set({ visibility: 'busy', sharingByHand: false })
      .where(eq(events.userId, OWNER))
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, far))
  })

  it('stays as it is when the merged series is opened, once or twice merged', async () => {
    const first = await merge(google, own)
    expect(await openedCount(first.seriesId)).toBe((await upcomingOf(first.seriesId)).length - 1)
    await open(first.seriesId)
    expect((await row(far)).visibility).toBe('private')
    expect(await levels(first.seriesId)).toEqual(new Set(['friends']))
    const second = await merge(first.seriesId, await ownSeries('Other'))
    await open(second.seriesId)
    expect((await row(far)).visibility).toBe('private')
  })

  it.each([null, false, true])('has its mark from before after Undo: %s', async (mark) => {
    await db.update(events).set({ sharingByHand: mark }).where(eq(events.id, far))
    const before = await row(far)
    const first = await merge(google, own)
    const second = await merge(first.seriesId, await ownSeries('Other'))
    expect((await row(far)).sharingByHand).toBe(true)
    await undo(second.mergeId)
    expect((await row(far)).sharingByHand).toBe(true)
    await undo(first.mergeId)
    expect(await row(far)).toEqual(before)
  })

  it('keeps the mark after Undo when it was edited since', async () => {
    const { mergeId } = await merge(google, own)
    await updateEventFor(OWNER, { id: far, visibility: 'private', title: 'Walk farther' })
    await undo(mergeId)
    expect(await row(far)).toMatchObject({ visibility: 'private', sharingByHand: true })
  })

  it('marks no other session', async () => {
    const { seriesId } = await merge(google, own)
    const marked = (await upcomingOf(seriesId)).filter(({ sharingByHand }) => sharingByHand)
    expect(marked.map(({ id }) => id)).toEqual([far])
  })

  it('hands its level on when a save makes the sessions anew', async () => {
    const { seriesId } = await merge(google, own)
    const [series] = (await standing()).series.filter(({ id }) => id === seriesId)
    const save = { id: seriesId, durationMin: series!.durationMin + 5, ...SHARED }
    expect(await updateSeriesFor(OWNER, save)).toHaveProperty('data')
    const thatDay = (await upcomingOf(seriesId)).filter(
      ({ startAt }) => startAt! >= at(6, -6 * HOUR) && startAt! < at(6, 10 * HOUR),
    )
    expect(thatDay.map(({ visibility }) => visibility)).toContain('private')
    expect(thatDay.map(({ visibility }) => visibility)).not.toContain('friends')
  })

  it('is still there to be made private with the rest', async () => {
    const { seriesId } = await merge(google, own)
    await open(seriesId)
    const save = { id: seriesId, visibility: 'private', upcomingSharing: 'share' }
    expect(await updateSeriesFor(OWNER, save)).toHaveProperty('data')
    expect(await levels(seriesId)).toEqual(new Set(['private']))
    expect((await row(far)).visibility).toBe('private')
  })
})

describe('Restore after a merged series was deleted with its listed sessions kept', () => {
  const start = at(5, 4 * HOUR)
  const rule = `RRULE:FREQ=MONTHLY;BYMONTHDAY=${start.getUTCDate()}`
  const monthly = item({ id: 'bills0001', summary: 'Bills', recurrence: [rule] }, start)
  const bills = async () => (await standing()).rows.filter(({ title }) => title === 'Bills')

  it.each([1, 2])('brings none of them in twice: merged %s deep', async (depth) => {
    await sync([walk, monthly])
    const billsId = (await standing()).series.find(({ title }) => title === 'Bills')!.id
    let { seriesId } = await merge(own, billsId)
    if (depth === 2) seriesId = (await merge(seriesId, await ownSeries('Other'))).seriesId
    const kept = await bills()
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.every((row) => row.seriesId === null)).toBe(true)

    await deleteSeriesFor(OWNER, { id: seriesId, mode: 'deleteFuture' })
    expect((await bills()).map(({ id }) => id)).toEqual(kept.map(({ id }) => id))
    await restoreImport(OWNER, CAL, new Date())
    await sync([walk, monthly])
    await generateEvents(OWNER)

    const after = await bills()
    const starts = after.map(({ startAt }) => startAt!.getTime())
    expect(new Set(starts).size).toBe(starts.length)
    expect(after.map(({ id }) => id)).toEqual(expect.arrayContaining(kept.map(({ id }) => id)))
    // The series itself is back, for the months past the kept ones.
    expect((await standing()).series.filter(({ title }) => title === 'Bills')).toHaveLength(2)
  })

  const keptAlone = async (listed: readonly GoogleEvent[]) => {
    await sync(listed)
    const billsId = (await standing()).series.find(({ title }) => title === 'Bills')!.id
    const { seriesId } = await merge(own, billsId)
    await deleteSeriesFor(OWNER, { id: seriesId, mode: 'deleteFuture' })
  }
  const restoreWith = async (listed: readonly GoogleEvent[]) => {
    await restoreImport(OWNER, CAL, new Date())
    await sync(listed)
    await generateEvents(OWNER)
  }

  it('holds the day of one that was moved in Google', async () => {
    const day = start.toISOString().replace(/[-:]|\.\d+/g, '')
    const far = item(
      {
        id: `bills0001_${day}`,
        recurringEventId: 'bills0001',
        originalStartTime: googleTime(start),
        summary: 'Bills',
      },
      at(6, 4 * HOUR),
    )
    await keptAlone([walk, monthly, far])
    await restoreWith([walk, monthly, far])
    const near = (await bills()).filter(({ startAt }) => startAt! < at(10))
    expect(near.map(({ startAt }) => startAt)).toEqual([at(6, 4 * HOUR)])
  })

  it('brings back one the person deleted since', async () => {
    await keptAlone([walk, monthly])
    await db.delete(events).where(and(eq(events.userId, OWNER), eq(events.title, 'Bills')))
    await restoreWith([walk, monthly])
    expect((await bills()).map(({ startAt }) => startAt)).toContainEqual(start)
  })

  it('leaves them to the person when the calendar goes, rows and all', async () => {
    await keptAlone([walk, monthly])
    const kept = await bills()
    await disconnectImport(OWNER, 'remove', new Date())
    expect((await bills()).map(({ id }) => id)).toEqual(kept.map(({ id }) => id))
  })
})
