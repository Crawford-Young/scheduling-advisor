// The sharing chosen for one session, read back by the nightly fill and by the
// person's own rule changes (cybond-specs#64), against a real Postgres
// (`just integration`). January 2027's Tuesdays are the 5th, 12th, 19th and 26th.
import { eq } from 'drizzle-orm'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { db } from '@/db'
import { checkIns, events, googleEventLinks, sessionSharingChoices } from '@/db/schema'
import type { HeldDate } from '@/lib/session-sharing'
import { updateEventFor } from '@/server/core/events'
import {
  beforeRequest,
  clock,
  closed,
  createOwner,
  dates,
  edit,
  fill,
  hide,
  importShared,
  instant,
  NEW_YORK,
  OWNER,
  remove,
  restoreDeleted,
  restoreFetch,
  rowOn,
  RULE,
  saveSeries,
  seriesRow,
  TU,
  upcoming,
  WE,
  WEEK,
} from './session-sharing-fixture'

const TIMEOUT_MS = 60_000
const HIDDEN = '2027-01-19'
/** The first Tuesday past the eight weeks the import made, and the ones around it. */
const FAR = '2027-03-09'
const MINUTES_PER_HOUR = 60
const MORNING = RULE.hour * MINUTES_PER_HOUR
const AFTERNOON = 14 * MINUTES_PER_HOUR
const PUBLIC = {
  visibility: 'public',
  locationVisible: true,
  descriptionVisible: true,
  sharedBlockIds: ['n1'],
}
const at = (date: string, hour = RULE.hour): Date => new Date(instant(NEW_YORK, date, hour))
const entry = (date: string, base: unknown = PUBLIC, hour = RULE.hour) => ({
  startAt: at(date, hour).toISOString(),
  timeZone: NEW_YORK,
  base,
})

async function held(): Promise<readonly (readonly HeldDate[])[]> {
  const rows = await db
    .select({ heldDates: sessionSharingChoices.heldDates })
    .from(sessionSharingChoices)
    .orderBy(sessionSharingChoices.originalStartAt)
  return rows.map(({ heldDates }) => heldDates)
}

async function choose(date: string, onRule = true): Promise<void> {
  await db.insert(sessionSharingChoices).values({
    userId: OWNER,
    seriesId: (await seriesRow()).id,
    originalStartAt: at(date),
    timeZone: NEW_YORK,
    onRule,
    visibility: 'private',
    locationHidden: true,
  })
}

beforeAll(createOwner, TIMEOUT_MS)
afterEach(restoreFetch)

describe('the person’s own rule change', { timeout: TIMEOUT_MS }, () => {
  it('holds the sessions around a deleted one, and those again once restored', async () => {
    await importShared(RULE, Date.parse('2027-01-14T12:00:00Z'))
    await hide(HIDDEN)
    await remove(HIDDEN)

    expect(await saveSeries({ weekdays: [WE] })).not.toHaveProperty('error')
    expect(await closed()).toEqual(['2027-01-20'])
    expect(await held()).toEqual([[entry('2027-01-13', null), entry('2027-01-20')]])
    await remove('2027-01-20')

    expect(await saveSeries({ weekdays: [TU, WE] })).not.toHaveProperty('error')
    expect(await dates()).not.toContain(HIDDEN)
    expect(await dates()).not.toContain('2027-01-20')
    await restoreDeleted()
    expect(await closed()).toEqual([HIDDEN, '2027-01-20'])
  })

  it('a session held as a neighbour does not close another one', async () => {
    await importShared(RULE)
    await hide(HIDDEN)
    await remove(HIDDEN)

    await saveSeries({ weekdays: [WE] })
    await saveSeries({ weekdays: [WE], startMinutes: 600 })

    expect(await closed()).toEqual(['2027-01-13', '2027-01-20'])
    const ten = ['2027-01-13', '2027-01-20'].map((date) => entry(date, PUBLIC, 10))
    expect(await held()).toEqual([[entry('2027-01-13'), entry('2027-01-20'), ...ten]])
  })

  it('holds nothing else for an extra date', async () => {
    await importShared(RULE)
    await choose('2027-01-20', false)

    expect(await saveSeries({ startMinutes: 600 })).not.toHaveProperty('error')

    expect(await closed()).toEqual([])
    expect(await held()).toEqual([[]])
  })

  // The base time and the added one trade places, so each start has the other's number.
  it('holds the session at its own start when its time takes another number', async () => {
    await importShared(RULE)
    await hide(HIDDEN)
    await remove(HIDDEN)
    await db.update(googleEventLinks).set({ state: 'detached' })
    const added = (startMinutes: number) => [
      { slot: 1, startMinutes, durationMin: MINUTES_PER_HOUR },
    ]
    const slots = added(AFTERNOON)
    await saveSeries({ slots, expectedSlots: [] })
    expect(await closed()).toEqual([])

    const traded = { startMinutes: AFTERNOON, slots: added(MORNING), expectedSlots: slots }
    expect(await saveSeries(traded)).not.toHaveProperty('error')
    expect(await closed()).toEqual([HIDDEN])
    const slotAt = async (hour: number) => {
      const [row] = await db
        .select()
        .from(events)
        .where(eq(events.startAt, at(HIDDEN, hour)))
      return row!.seriesSlot
    }
    expect([await slotAt(RULE.hour), await slotAt(14)]).toEqual([1, 0])

    const later = { slots: added(MORNING + MINUTES_PER_HOUR), expectedSlots: added(MORNING) }
    expect(await saveSeries(later)).not.toHaveProperty('error')
    expect(await closed()).toEqual([HIDDEN])
  })

  it('that opens the series still holds the sessions it makes', async () => {
    await importShared(RULE, undefined, 'busy')
    await hide(HIDDEN)
    await remove(HIDDEN)

    const saved = await saveSeries({
      weekdays: [WE],
      visibility: 'public',
      upcomingSharing: 'share',
    })

    expect(saved).not.toHaveProperty('error')
    expect(await closed()).toEqual(['2027-01-13', '2027-01-20'])
    expect(await held()).toEqual([[entry('2027-01-13'), entry('2027-01-20')]])
  })

  it('that opens a session it keeps stores the choice’s new parts and dates together', async () => {
    await importShared(RULE, undefined, 'busy')
    const { id } = await rowOn(HIDDEN)
    await edit(id, { visibility: 'busy', locationVisible: false })
    await db.update(events).set({ sharingByHand: false }).where(eq(events.id, id))
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: id,
      seriesId: (await seriesRow()).id,
      occurredAt: at(HIDDEN),
      results: [],
    })

    const saved = await saveSeries({
      weekdays: [WE],
      visibility: 'public',
      upcomingSharing: 'share',
    })

    expect(saved).not.toHaveProperty('error')
    const [choice] = await db.select().from(sessionSharingChoices)
    expect(choice).toMatchObject({ visibility: null, locationHidden: true })
    expect(choice!.heldDates).toEqual([entry('2027-01-13'), entry('2027-01-20')])
  })
})

describe('the nightly fill', { timeout: TIMEOUT_MS }, () => {
  it('holds a session it makes to the choice stored for it', async () => {
    await importShared(RULE)
    await choose(FAR)
    clock.now += 2 * WEEK

    await fill()

    expect(await closed()).toEqual([FAR])
    expect(await held()).toEqual([[]])
  })

  it('holds the sessions either side of a date the rule does not have, each once its week is made', async () => {
    await importShared(RULE)
    await choose('2027-03-10')
    clock.now += 2 * WEEK

    await fill()

    expect(await closed()).toEqual([FAR])
    expect(await held()).toEqual([[entry(FAR), entry('2027-03-16', null)]])

    clock.now += WEEK
    await fill()

    expect(await closed()).toEqual([FAR, '2027-03-16'])
    expect(await held()).toEqual([[entry(FAR), entry('2027-03-16')]])
  })

  it('holds nothing else for an extra date', async () => {
    await importShared(RULE)
    await choose('2027-03-10', false)
    clock.now += 2 * WEEK

    await fill()

    expect(await closed()).toEqual([])
    expect(await held()).toEqual([[]])
  })

  it('stores the level of a session already there, with none to make', async () => {
    await importShared(RULE)
    await fill()
    const count = (await upcoming()).length
    await choose('2027-01-20')

    expect(await fill()).toBe(0)

    expect(await upcoming()).toHaveLength(count)
    expect(await held()).toEqual([[entry(HIDDEN), entry('2027-01-26')]])
  })

  it.each(['private', 'public'] as const)(
    'writes nothing once a session was saved as %s since the read, and all of it the next time',
    async (visibility) => {
      await importShared(RULE)
      await hide('2027-01-26')
      await choose('2027-03-10')
      clock.now += 2 * WEEK
      const { id } = await rowOn(visibility === 'public' ? '2027-01-26' : '2027-02-02')
      const ran = beforeRequest(
        (statements) => statements.some((one) => /^\s*with claimed/i.test(one)),
        () => updateEventFor(OWNER, { id, visibility }),
      )

      expect(await fill()).toBe(0)
      restoreFetch()
      expect(ran()).toBe(true)
      expect((await held()).flat()).toEqual([])

      expect(await fill()).toBeGreaterThan(0)
      expect(await closed()).toContain(FAR)
      expect((await held()).at(-1)).toEqual([entry(FAR), entry('2027-03-16', null)])
    },
  )
})
