// @vitest-environment node
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The phone app's calendar writes (docs/agents/api-v1.md): what they decide
// from what is stored, what they ask of the web app's own core functions, and
// the code each refusal of those becomes. That the writes hold on real rows,
// races included, is tests/integration/api-v1-calendar-writes.pg.test.ts.
// Invented fixtures only.

const stubs = vi.hoisted(() => ({
  /** The row each read finds, in turn; the last one stays. */
  rows: [] as unknown[],
  wheres: [] as unknown[],
  readError: null as Error | null,
  createEventFor: vi.fn(),
  updateEventFor: vi.fn(),
  deleteEventFor: vi.fn(),
  updateSeriesOccurrencesFor: vi.fn(),
  deleteSeriesFor: vi.fn(),
  countKeptFixedOccurrencesFor: vi.fn(),
  addedAtDeleteFor: vi.fn(),
  getAppEventFor: vi.fn(),
  error: vi.fn(),
}))

vi.mock('@/db', () => {
  const limit = async (): Promise<unknown[]> => {
    if (stubs.readError !== null) throw stubs.readError
    const row = stubs.rows.length > 1 ? stubs.rows.shift() : stubs.rows[0]
    return row === undefined || row === null ? [] : [row]
  }
  const where = (condition: unknown) => {
    stubs.wheres.push(condition)
    return { limit }
  }
  return { db: { select: () => ({ from: () => ({ leftJoin: () => ({ where }) }) }) } }
})
vi.mock('@/lib/logger', () => ({ logger: { error: stubs.error, info: vi.fn() } }))
vi.mock('@/server/core/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/events')>()),
  createEventFor: stubs.createEventFor,
  updateEventFor: stubs.updateEventFor,
  deleteEventFor: stubs.deleteEventFor,
}))
vi.mock('@/server/core/series-edit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/series-edit')>()),
  updateSeriesOccurrencesFor: stubs.updateSeriesOccurrencesFor,
}))
vi.mock('@/server/core/series', () => ({
  deleteSeriesFor: stubs.deleteSeriesFor,
  countKeptFixedOccurrencesFor: stubs.countKeptFixedOccurrencesFor,
}))
vi.mock('@/server/core/series-added-delete', () => ({ addedAtDeleteFor: stubs.addedAtDeleteFor }))
vi.mock('@/server/core/app-reads', () => ({ getAppEventFor: stubs.getAppEventFor }))

import type { CreateEventRequest, EditEventRequest } from '@/lib/api-v1/contract'
import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import { NOT_FOUND, NO_TIME, SERIES_MERGED } from '@/lib/refusals'
import {
  SERIES_DAYS_ERROR,
  SERIES_DELETE_FAILED,
  SERIES_EDIT_FAILED,
  SERIES_FIXED_ERROR,
  SERIES_VARIANT_DAYS_ERROR,
  SERIES_VARIANT_SLOT_ERROR,
} from '@/lib/schemas/event-bulk'
import { TIME_CHANGED_ELSEWHERE } from '@/lib/time-changed'
import {
  createAppEventFor,
  deleteAppEventFor,
  editAppEventFor,
  getSeriesDeletePreviewFor,
} from '@/server/core/app-calendar-writes'
import { INSERT_FAILED } from '@/server/core/events'
import { NOT_IN_SERIES } from '@/server/core/series-edit'

const USER = 'user-a'
const EVENT = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const SERIES = '33333333-3333-4333-8333-aaaaaaaaaaaa'
const OTHER_SERIES = '33333333-3333-4333-8333-bbbbbbbbbbbb'
/** What the shared event reader answers: the writes pass it on as it is. */
const SHOWN = { id: EVENT, title: 'As stored now' }

// Tuesday 2027-01-05, 09:00 to 10:00 in New York, and the same an hour later.
const SEEN = {
  startAt: '2027-01-05T14:00:00.000Z',
  endAt: '2027-01-05T15:00:00.000Z',
  allDay: false,
}
const LATER = { startAt: '2027-01-05T15:00:00.000Z', endAt: '2027-01-05T16:00:00.000Z' }
const NINE = 540
const TEN = 600
const HOUR = 60

const SERIES_ROW = {
  title: 'Read',
  description: null,
  location: null,
  color: null,
  fixed: false,
  freq: 'weekly',
  weekdays: [2],
  startMinutes: NINE,
  durationMin: HOUR,
  timeZone: 'America/New_York',
  dayVariants: [],
  slots: [],
  mergedIntoId: null,
}
const ONE_OFF = {
  title: 'Read',
  startAt: new Date(SEEN.startAt),
  endAt: new Date(SEEN.endAt),
  allDay: false,
  description: null,
  location: null,
  color: null,
  fixed: false,
  seriesId: null,
  seriesSlot: 0,
  movedFromAt: null,
}
const LATER_ROW = { startAt: new Date(LATER.startAt), endAt: new Date(LATER.endAt) }

type Fields = Record<string, unknown>
const oneOff = (event: Fields = {}) => ({ event: { ...ONE_OFF, ...event }, series: null })
const session = (event: Fields = {}, series: Fields = {}) => ({
  event: { ...ONE_OFF, seriesId: SERIES, ...event },
  series: { ...SERIES_ROW, ...series },
})

beforeEach(() => {
  vi.resetAllMocks()
  stubs.rows = [oneOff()]
  stubs.wheres = []
  stubs.readError = null
  stubs.getAppEventFor.mockResolvedValue({ data: SHOWN })
  stubs.updateEventFor.mockResolvedValue({ data: {} })
  stubs.deleteEventFor.mockResolvedValue({ data: { success: true } })
  stubs.updateSeriesOccurrencesFor.mockResolvedValue({ data: {} })
  stubs.deleteSeriesFor.mockResolvedValue({ data: { success: true } })
})

/** The one row a read may find: that id, and the caller's. */
function expectOwnRead(): void {
  const { params } = new PgDialect().sqlToQuery(stubs.wheres[0] as SQL)
  expect(params).toEqual([EVENT, USER])
}

describe('createAppEventFor', () => {
  const ASKED: CreateEventRequest = { id: EVENT, title: 'Read', ...LATER }
  const MADE = { id: EVENT, ...ONE_OFF, ...LATER_ROW }
  const FULL = {
    ...ASKED,
    allDay: true,
    location: 'Library',
    description: 'Chapter one',
    color: 'teal',
    fixed: true,
  } as CreateEventRequest

  it('creates through the shared core and answers the event as the reads do', async () => {
    stubs.createEventFor.mockResolvedValue({ data: MADE })
    expect(await createAppEventFor(USER, ASKED)).toEqual({ data: { event: SHOWN } })
    expect(stubs.createEventFor).toHaveBeenCalledWith(USER, ASKED)
    expect(stubs.getAppEventFor).toHaveBeenCalledWith(USER, EVENT)
  })

  it('takes a stored event equal in every field as made', async () => {
    stubs.createEventFor.mockResolvedValue({ data: { ...MADE, ...FULL, ...LATER_ROW } })
    expect(await createAppEventFor(USER, FULL)).toEqual({ data: { event: SHOWN } })
  })

  it.each([
    ['title', { title: 'Write' }],
    ['start', { startAt: new Date(SEEN.startAt) }],
    ['end', { endAt: null }],
    ['all day', { allDay: true }],
    ['location', { location: 'Library' }],
    ['description', { description: 'Chapter two' }],
    ['color', { color: 'blue' }],
    ['fixed', { fixed: true }],
  ])('refuses its own id with another %s, with that event', async (_name, other) => {
    stubs.createEventFor.mockResolvedValue({ data: { ...MADE, ...other } })
    expect(await createAppEventFor(USER, ASKED)).toEqual({
      refusal: 'already_exists',
      event: SHOWN,
    })
  })

  it.each([
    ['not_saved', { error: INSERT_FAILED }],
    ['invalid_request', { error: { formErrors: [], fieldErrors: {} } }],
    ['server_error', { error: 'Something else' }],
  ])('answers %s', async (refusal, result) => {
    stubs.createEventFor.mockResolvedValue(result)
    expect(await createAppEventFor(USER, ASKED)).toEqual({ refusal })
    expect(stubs.getAppEventFor).not.toHaveBeenCalled()
  })

  it.each([
    ['not_found', NOT_FOUND],
    ['server_error', 'Could not read'],
  ])('answers %s when the made event does not read', async (refusal, error) => {
    stubs.createEventFor.mockResolvedValue({ data: MADE })
    stubs.getAppEventFor.mockResolvedValue({ error })
    expect(await createAppEventFor(USER, ASKED)).toEqual({ refusal })
  })

  it('answers server_error on a throw, and logs the name of the error alone', async () => {
    stubs.createEventFor.mockRejectedValue(new TypeError('holds a title'))
    expect(await createAppEventFor(USER, ASKED)).toEqual({ refusal: 'server_error' })
    expect(stubs.error).toHaveBeenCalledWith(
      { userId: USER, eventId: EVENT, errorName: 'TypeError' },
      'createAppEvent failed',
    )
  })
})

const edit = (asked: Partial<EditEventRequest>) =>
  editAppEventFor(USER, EVENT, { scope: 'event', timeSeen: SEEN, ...asked } as EditEventRequest)
const editAll = (asked: Partial<EditEventRequest>) =>
  edit({ scope: 'series', seriesSeen: SERIES, ...asked })

const SAVED = { data: { outcome: 'saved', event: SHOWN } }
const UNCHANGED = { data: { outcome: 'unchanged', event: SHOWN } }
const CHANGED = { refusal: 'event_changed', event: SHOWN }

describe('editAppEventFor, one event', () => {
  it('sends the core only what was asked, with the time seen', async () => {
    expect(await edit({ title: 'Write', color: null, ...LATER })).toEqual(SAVED)
    expectOwnRead()
    expect(stubs.updateEventFor).toHaveBeenCalledExactlyOnceWith(
      USER,
      { id: EVENT, title: 'Write', color: null, ...LATER, timeSeen: SEEN },
      { confirmedFixed: false },
    )
  })

  it.each([
    ['its time', LATER, LATER_ROW],
    ['its end alone', { endAt: LATER.endAt }, { endAt: LATER_ROW.endAt }],
    [
      'every other field',
      { title: 'Write', location: 'Library', description: 'One', color: 'blue', fixed: true },
      { title: 'Write', location: 'Library', description: 'One', color: 'blue', fixed: true },
    ],
    ['a field, moved since', { location: 'Library' }, { location: 'Library', ...LATER_ROW }],
  ])('writes nothing when the event already has %s', async (_name, asked, stored) => {
    stubs.rows = [oneOff(stored)]
    expect(await edit(asked as Partial<EditEventRequest>)).toEqual(UNCHANGED)
    expect(stubs.updateEventFor).not.toHaveBeenCalled()
  })

  it.each([
    ['a field was asked', { title: 'Write' }],
    ['a move elsewhere was asked', { startAt: '2027-01-05T14:30:00.000Z' }],
    ['the seen time was sent back', { title: 'Read', startAt: SEEN.startAt }],
  ])('names an event moved elsewhere when %s', async (_name, asked) => {
    stubs.rows = [oneOff(LATER_ROW)]
    expect(await edit(asked)).toEqual(CHANGED)
    expect(stubs.updateEventFor).not.toHaveBeenCalled()
  })

  it('leaves a fixed event alone until the person confirmed it', async () => {
    stubs.rows = [oneOff({ fixed: true })]
    expect(await edit({ title: 'Write' })).toEqual({ refusal: 'event_fixed' })
    expect(await edit({ title: 'Write', fixed: false })).toEqual({ refusal: 'event_fixed' })
    expect(stubs.updateEventFor).not.toHaveBeenCalled()
    expect(await edit({ title: 'Write', allowFixed: true })).toEqual(SAVED)
    expect(stubs.updateEventFor.mock.lastCall?.[2]).toEqual({ confirmedFixed: true })
  })

  it('turns Fixed off alone without asking, as the lock does', async () => {
    stubs.rows = [oneOff({ fixed: true })]
    expect(await edit({ fixed: false })).toEqual(SAVED)
    expect(stubs.updateEventFor.mock.lastCall?.[2]).toEqual({ confirmedFixed: true })
  })

  it.each([TIME_CHANGED_ELSEWHERE, FIXED_EVENT_ERROR, SERIES_EDIT_FAILED])(
    'decides again when the write finds the row changed: %s',
    async (error) => {
      stubs.updateEventFor.mockResolvedValueOnce({ error })
      stubs.rows = [oneOff(), oneOff(LATER_ROW)]
      expect(await edit({ title: 'Write' })).toEqual(CHANGED)
      expect(stubs.updateEventFor).toHaveBeenCalledOnce()
    },
  )

  it('gives up after three tries', async () => {
    stubs.updateEventFor.mockResolvedValue({ error: TIME_CHANGED_ELSEWHERE })
    expect(await edit({ title: 'Write' })).toEqual({ refusal: 'server_error' })
    expect(stubs.updateEventFor).toHaveBeenCalledTimes(3)
    expect(stubs.error).toHaveBeenCalledOnce()
  })

  it.each([
    ['not_found', NOT_FOUND],
    ['invalid_request', { formErrors: [], fieldErrors: {} }],
    ['server_error', 'Something else'],
  ])('answers %s', async (refusal, error) => {
    stubs.updateEventFor.mockResolvedValue({ error })
    expect(await edit({ title: 'Write' })).toEqual({ refusal })
  })

  it('answers not_found for no event, and reads nothing for no id at all', async () => {
    stubs.rows = [null]
    expect(await edit({ title: 'Write' })).toEqual({ refusal: 'not_found' })
    stubs.wheres = []
    const asked: EditEventRequest = { scope: 'event', timeSeen: SEEN, title: 'Write' }
    expect(await editAppEventFor(USER, 'nope', asked)).toEqual({ refusal: 'not_found' })
    expect(stubs.wheres).toEqual([])
  })

  it('answers server_error when the read throws', async () => {
    stubs.readError = new Error('down')
    expect(await edit({ title: 'Write' })).toEqual({ refusal: 'server_error' })
  })
})

describe('editAppEventFor, all in series', () => {
  beforeEach(() => {
    stubs.rows = [session()]
  })

  it('sends fields alone, without a time', async () => {
    expect(await editAll({ title: 'Write', location: null })).toEqual(SAVED)
    expect(stubs.updateSeriesOccurrencesFor).toHaveBeenCalledExactlyOnceWith(
      USER,
      { eventId: EVENT, timeSeen: SEEN, fields: { title: 'Write', location: null } },
      { shownSeriesId: SERIES },
    )
  })

  it('sends both ends of a time when one changes, and no fields', async () => {
    expect(await editAll({ endAt: LATER.endAt })).toEqual(SAVED)
    expect(stubs.updateSeriesOccurrencesFor.mock.lastCall?.[1]).toEqual({
      eventId: EVENT,
      timeSeen: SEEN,
      startAt: SEEN.startAt,
      endAt: LATER.endAt,
    })
  })

  it('sends all day beside the time only when it was asked', async () => {
    expect(await editAll({ allDay: true })).toEqual(SAVED)
    expect(stubs.updateSeriesOccurrencesFor.mock.lastCall?.[1]).toEqual({
      eventId: EVENT,
      timeSeen: SEEN,
      ...SEEN,
      allDay: true,
    })
  })

  it('sends no time that is the one seen', async () => {
    expect(await editAll({ title: 'Write', startAt: SEEN.startAt })).toEqual(SAVED)
    expect(stubs.updateSeriesOccurrencesFor.mock.lastCall?.[1]).toEqual({
      eventId: EVENT,
      timeSeen: SEEN,
      fields: { title: 'Write' },
    })
  })

  it('asks for a fixed event, fields alone included, and passes a yes on for it only', async () => {
    expect(await editAll({ title: 'Write', allowFixed: true })).toEqual(SAVED)
    expect(stubs.updateSeriesOccurrencesFor.mock.lastCall?.[1]).not.toHaveProperty('allowFixed')
    stubs.rows = [session({ fixed: true })]
    expect(await editAll({ title: 'Write' })).toEqual({ refusal: 'event_fixed' })
    expect(await editAll({ fixed: false })).toEqual({ refusal: 'event_fixed' })
    expect(await editAll({ title: 'Write', allowFixed: true })).toEqual(SAVED)
    expect(stubs.updateSeriesOccurrencesFor.mock.lastCall?.[1]).toHaveProperty('allowFixed', true)
  })

  it('leaves out a `fixed` that the event and its series already have', async () => {
    expect(await editAll({ title: 'Write', fixed: false })).toEqual(SAVED)
    expect(stubs.updateSeriesOccurrencesFor.mock.lastCall?.[1]).toHaveProperty('fields', {
      title: 'Write',
    })
    expect(await editAll({ ...LATER, fixed: true })).toEqual(SAVED)
    expect(stubs.updateSeriesOccurrencesFor.mock.lastCall?.[1]).toHaveProperty('fields', {
      fixed: true,
    })
  })

  it('takes `fixed: false` as a yes to moving a fixed series from a fixed session only', async () => {
    stubs.rows = [session({}, { fixed: true })]
    expect(await editAll({ ...LATER, fixed: false })).toEqual({ refusal: 'series_has_fixed' })
    expect(stubs.updateSeriesOccurrencesFor).not.toHaveBeenCalled()
    expect(await editAll({ fixed: false })).toEqual(SAVED)

    stubs.rows = [session({ fixed: true }, { fixed: true })]
    expect(await editAll({ ...LATER, fixed: false, allowFixed: true })).toEqual(SAVED)
    expect(stubs.updateSeriesOccurrencesFor.mock.lastCall?.[1]).toHaveProperty('fields', {
      fixed: false,
    })
  })

  it('refuses an event of no series, and names one in another series', async () => {
    stubs.rows = [oneOff()]
    expect(await editAll({ title: 'Write' })).toEqual({ refusal: 'not_in_series' })
    stubs.rows = [session({ seriesId: OTHER_SERIES })]
    expect(await editAll({ title: 'Write' })).toEqual(CHANGED)
    expect(stubs.updateSeriesOccurrencesFor).not.toHaveBeenCalled()
  })

  it.each([
    ['not_found', NOT_FOUND],
    ['not_in_series', NOT_IN_SERIES],
    ['no_start_time', NO_TIME],
    ['series_merged', SERIES_MERGED],
    ['series_has_fixed', SERIES_FIXED_ERROR],
    ['series_repeats_by_date', SERIES_DAYS_ERROR],
    ['series_days_differ', SERIES_VARIANT_DAYS_ERROR],
    ['series_past_midnight', SERIES_VARIANT_SLOT_ERROR],
  ])('answers %s', async (refusal, error) => {
    stubs.updateSeriesOccurrencesFor.mockResolvedValue({ error })
    expect(await editAll({ title: 'Write' })).toEqual({ refusal })
    expect(stubs.updateSeriesOccurrencesFor).toHaveBeenCalledOnce()
  })

  describe('a repeat', () => {
    const moved = (event: Fields = {}, series: Fields = {}) =>
      session({ ...LATER_ROW, ...event }, { startMinutes: TEN, ...series })

    it.each([
      ['weekly', moved()],
      ['daily', moved({}, { freq: 'daily', weekdays: null })],
      ['in no stored zone', moved({}, { timeZone: null, startMinutes: 15 * HOUR })],
      [
        'with a time of its own that day',
        moved(
          {},
          { startMinutes: NINE, dayVariants: [{ weekday: 2, startMinutes: TEN, slot: 0 }] },
        ),
      ],
    ])('writes nothing when the series, %s, already moved', async (_name, row) => {
      stubs.rows = [row]
      expect(await editAll(LATER)).toEqual(UNCHANGED)
      expect(stubs.updateSeriesOccurrencesFor).not.toHaveBeenCalled()
    })

    it.each([
      ['the event moved alone', session({ ...LATER_ROW, movedFromAt: new Date(SEEN.startAt) })],
      ['the rule has another time', session(LATER_ROW)],
      ['the rule has another day', moved({}, { weekdays: [3] })],
      ['the rule has no days', moved({}, { weekdays: null })],
    ])('names the event as changed when %s', async (_name, row) => {
      stubs.rows = [row]
      expect(await editAll(LATER)).toEqual(CHANGED)
      expect(stubs.updateSeriesOccurrencesFor).not.toHaveBeenCalled()
    })

    it('compares a new length with the one of the rule', async () => {
      const longer = { endAt: LATER.endAt }
      stubs.rows = [session({ endAt: LATER_ROW.endAt }, { durationMin: 2 * HOUR })]
      expect(await editAll(longer)).toEqual(UNCHANGED)
      stubs.rows = [session({ endAt: LATER_ROW.endAt })]
      expect(await editAll(longer)).toEqual(CHANGED)
    })

    it('cannot tell all day alone from one event changed by itself', async () => {
      stubs.rows = [session({ allDay: true })]
      expect(await editAll({ allDay: true })).toEqual(CHANGED)
    })

    it('takes a first time as a write, whatever the event has', async () => {
      stubs.rows = [session(LATER_ROW, { startMinutes: TEN })]
      const timeSeen = { startAt: null, endAt: null, allDay: false }
      expect(await editAll({ ...LATER, timeSeen })).toEqual(CHANGED)
    })

    it('needs the fields on the series as well as on the event', async () => {
      stubs.rows = [session({ title: 'Write' }, { title: 'Write' })]
      expect(await editAll({ title: 'Write' })).toEqual(UNCHANGED)
      stubs.rows = [session({ title: 'Write' })]
      expect(await editAll({ title: 'Write' })).toEqual(SAVED)
    })
  })
})

describe('deleteAppEventFor', () => {
  const DELETED = { data: { outcome: 'deleted' } }
  const all = { scope: 'series', seriesSeen: SERIES } as const

  it('deletes one event, a fixed one once confirmed', async () => {
    expect(await deleteAppEventFor(USER, EVENT, { scope: 'event' })).toEqual(DELETED)
    expect(stubs.deleteEventFor).toHaveBeenLastCalledWith(
      USER,
      { id: EVENT },
      { confirmedFixed: false },
    )
    expect(await deleteAppEventFor(USER, EVENT, { scope: 'event', allowFixed: 'true' })).toEqual(
      DELETED,
    )
    expect(stubs.deleteEventFor.mock.lastCall?.[2]).toEqual({ confirmedFixed: true })
  })

  it.each([
    ['not_found', NOT_FOUND],
    ['event_fixed', FIXED_EVENT_ERROR],
    ['server_error', 'Something else'],
  ])('answers %s for one event', async (refusal, error) => {
    stubs.deleteEventFor.mockResolvedValue({ error })
    expect(await deleteAppEventFor(USER, EVENT, { scope: 'event' })).toEqual({ refusal })
  })

  it('answers not_found for no id at all', async () => {
    expect(await deleteAppEventFor(USER, 'nope', { scope: 'event' })).toEqual({
      refusal: 'not_found',
    })
    expect(stubs.deleteEventFor).not.toHaveBeenCalled()
  })

  it('deletes the series shown, keeping the events added to it', async () => {
    stubs.rows = [session()]
    expect(await deleteAppEventFor(USER, EVENT, all)).toEqual(DELETED)
    expectOwnRead()
    expect(stubs.deleteSeriesFor).toHaveBeenCalledExactlyOnceWith(USER, {
      id: SERIES,
      mode: 'deleteFuture',
    })
    expect(stubs.deleteEventFor).not.toHaveBeenCalled()
  })

  it.each([
    ['event', session({ fixed: true })],
    ['series', session({}, { fixed: true })],
  ])('asks when the %s is fixed', async (_name, row) => {
    stubs.rows = [row]
    expect(await deleteAppEventFor(USER, EVENT, all)).toEqual({ refusal: 'event_fixed' })
    expect(stubs.deleteSeriesFor).not.toHaveBeenCalled()
    expect(await deleteAppEventFor(USER, EVENT, { ...all, allowFixed: 'true' })).toEqual(DELETED)
  })

  it.each([
    ['not_found', null, { refusal: 'not_found' }],
    ['not_in_series', oneOff(), { refusal: 'not_in_series' }],
    ['event_changed', session({ seriesId: OTHER_SERIES }), CHANGED],
    [
      'series_merged',
      session({}, { fixed: true, mergedIntoId: OTHER_SERIES }),
      { refusal: 'series_merged' },
    ],
  ])('never deletes a series that was not shown, or cannot go: %s', async (_name, row, answer) => {
    stubs.rows = [row]
    expect(await deleteAppEventFor(USER, EVENT, all)).toEqual(answer)
    expect(stubs.deleteSeriesFor).not.toHaveBeenCalled()
  })

  it.each([
    ['not_found', NOT_FOUND],
    ['series_merged', SERIES_MERGED],
    ['server_error', SERIES_DELETE_FAILED],
  ])('answers %s for a series', async (refusal, error) => {
    stubs.rows = [session()]
    stubs.deleteSeriesFor.mockResolvedValue({ error })
    expect(await deleteAppEventFor(USER, EVENT, all)).toEqual({ refusal })
  })
})

describe('getSeriesDeletePreviewFor', () => {
  beforeEach(() => {
    stubs.countKeptFixedOccurrencesFor.mockResolvedValue({ data: { count: 2 } })
    stubs.addedAtDeleteFor.mockResolvedValue({ count: 1, deletable: 1, kept: 0 })
  })

  it('counts what a delete of the series would keep', async () => {
    stubs.rows = [session({ title: 'Read alone' }, { fixed: true })]
    expect(await getSeriesDeletePreviewFor(USER, EVENT)).toEqual({
      data: { seriesId: SERIES, title: 'Read', fixed: true, keptSessions: 2, keptAddedEvents: 1 },
    })
    expectOwnRead()
    expect(stubs.countKeptFixedOccurrencesFor).toHaveBeenCalledWith(USER, {
      id: SERIES,
      kind: 'delete',
    })
    expect(stubs.addedAtDeleteFor).toHaveBeenCalledWith(USER, SERIES)
  })

  it.each([
    ['not_found', null],
    ['not_in_series', oneOff()],
    ['series_merged', session({}, { mergedIntoId: OTHER_SERIES })],
  ])('answers %s', async (refusal, row) => {
    stubs.rows = [row]
    expect(await getSeriesDeletePreviewFor(USER, EVENT)).toEqual({ refusal })
  })

  it('answers server_error when the count is refused', async () => {
    stubs.rows = [session()]
    stubs.countKeptFixedOccurrencesFor.mockResolvedValue({ error: 'No' })
    expect(await getSeriesDeletePreviewFor(USER, EVENT)).toEqual({ refusal: 'server_error' })
  })
})
