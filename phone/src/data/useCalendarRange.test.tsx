import { act, render, renderHook } from '@testing-library/react-native'
import { friendsNotAsked } from '@/data/testing'
import type { ReactElement, ReactNode } from 'react'

import { addDays } from '@/pure/days'
import type { Habits, Profile, Schedule, ScheduleEvent } from '@/pure/types'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { createWeekCache } from '@/storage/week-cache'

import { DataProvider } from './DataProvider'
import type { ApiFailure, ApiResult, CybondSource, ScheduleQuery } from './source'
import { noCy } from './testing-cy'
import { joined, useCalendarRange, type CalendarData } from './useCalendarRange'
import { useWeek } from './useWeek'
import type { WeekState } from './week-state'

const ZONE = 'UTC'
/** A Tuesday at noon. */
const NOW = Date.parse('2027-01-05T12:00:00.000Z')
const MINUTE = 60_000
const WEEK = '2027-01-03'
const NEXT_WEEK = '2027-01-10'
const TODAY = ['2027-01-05']
/** Saturday to Monday: the end of one week and the start of the next. */
const OVER_THE_EDGE = ['2027-01-09', '2027-01-10', '2027-01-11']

jest
  .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockImplementation(
    () => ({ timeZone: ZONE, hourCycle: 'h12' }) as Intl.ResolvedDateTimeFormatOptions,
  )

function event(id: string, date: string, title = id): ScheduleEvent {
  return {
    id,
    title,
    startAt: `${date}T09:00:00.000Z`,
    endAt: null,
    localDate: date,
    allDay: false,
    status: 'pending',
    location: null,
    seriesId: null,
    tracked: false,
    fixed: false,
    hasPlan: false,
    checkIn: null,
    color: null,
    colorHex: null,
  }
}

const PROFILE: Profile = {
  name: 'Sam',
  timeZone: ZONE,
  massUnit: 'kg',
  distanceUnit: 'km',
  use24h: true,
}
const HABITS: Habits = { timeZone: ZONE, weekStart: WEEK, weekEnd: '2027-01-09', habits: [] }

const good = <T,>(data: T): ApiResult<T> => ({ ok: true, data })
const bad = (kind: ApiFailure['kind']): { ok: false; error: ApiFailure } => ({
  ok: false,
  error: { kind },
})

/** Each week has a Tuesday event, and the Saturday has one that both weeks bring. */
const ALL = [event('tue', '2027-01-05'), event('sat', '2027-01-09'), event('mon', '2027-01-11')]

const answerTo = (
  { from, to }: ScheduleQuery,
  truncated = false,
  events: readonly ScheduleEvent[] = ALL,
): ApiResult<Schedule> =>
  good({
    timeZone: ZONE,
    from,
    to,
    events: events.filter((item) => item.localDate >= from && item.localDate <= to),
    truncated,
  })

function makeCalls() {
  return {
    getProfile: jest.fn(async (): Promise<ApiResult<Profile>> => good(PROFILE)),
    getHabits: jest.fn(async (): Promise<ApiResult<Habits>> => good(HABITS)),
    getSchedule: jest.fn(async (query: ScheduleQuery) => answerTo(query)),
    getEvent: jest.fn(),
    saveCheckIn: jest.fn(),
    createEvent: jest.fn(),
    editEvent: jest.fn(),
    deleteEvent: jest.fn(),
    ...friendsNotAsked,
    getSeriesDeletePreview: jest.fn(),
    cy: noCy,
  }
}

let calls: ReturnType<typeof makeCalls>
let store: KeyValueStore
const makeSource = (): CybondSource => calls

/**
 * How often a week was loaded. Its seven days are asked for by its own load, and as the days before
 * by each load of the week after it.
 */
function loadsOf(weekStart: string): number {
  const asked = calls.getSchedule.mock.calls.filter(
    ([{ from, to }]) => from === weekStart && to === addDays(weekStart, 6),
  ).length
  return asked === 0 ? 0 : asked - loadsOf(addDays(weekStart, 7))
}

/** Loads the first week, then the one after it with `later` as what the server has by then. */
async function openOneThenBoth(
  first: readonly ScheduleEvent[],
  later: typeof first,
  truncated = false,
) {
  calls.getSchedule.mockImplementation(async (query) =>
    query.from >= NEXT_WEEK ? bad('refused') : answerTo(query, false, first),
  )
  const view = await openAndSettle()
  calls.getSchedule.mockImplementation(async (query) => answerTo(query, truncated, later))
  await view.rerender(OVER_THE_EDGE)
  await pass(2_000)
  expect(loadsOf(WEEK)).toBe(1)
  return view
}

async function pass(ms: number): Promise<void> {
  await act(() => jest.advanceTimersByTimeAsync(ms))
}

function wrapper({ children }: { readonly children: ReactNode }): ReactElement {
  return (
    <DataProvider mode="live" makeSource={makeSource} store={store}>
      {children}
    </DataProvider>
  )
}

async function open(dates: readonly string[] = TODAY) {
  return renderHook((shown: readonly string[]) => useCalendarRange(shown), {
    initialProps: dates,
    wrapper,
  })
}

async function openAndSettle(dates: readonly string[] = TODAY) {
  const view = await open(dates)
  await pass(2_000)
  return view
}

const ids = ({ range }: CalendarData): string[] => range.events.map((item) => item.id)

async function keep(minutesAgo: number): Promise<void> {
  const cache = createWeekCache(store, 'live')
  const loadedAtMs = NOW - minutesAgo * MINUTE
  const week: Schedule = {
    timeZone: ZONE,
    from: '2027-01-02',
    to: '2027-01-09',
    events: [event('kept', '2027-01-05')],
    truncated: false,
  }
  await cache.save('week', week, loadedAtMs)
  await cache.save('profile', PROFILE, loadedAtMs)
  await cache.save('habits', HABITS, loadedAtMs)
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
  calls = makeCalls()
  store = createMemoryStore()
})

afterEach(() => {
  jest.useRealTimers()
})

describe('a range', () => {
  it('loads its week, with the habits and the clock of the person', async () => {
    const { result } = await open()
    expect(result.current.range).toMatchObject({ status: 'loading', events: [], stale: null })

    await pass(0)

    expect(result.current.range).toMatchObject({
      status: 'ready',
      stale: null,
      loadedAtMs: NOW,
      truncated: false,
      refreshing: false,
      incomplete: false,
      partial: null,
    })
    expect(ids(result.current)).toEqual(['tue', 'sat'])
    expect(result.current.habits).toEqual(HABITS)
    expect(result.current.use24h).toBe(true)
  })

  it('asks for the current week once, with Today', async () => {
    await renderHook(() => [useWeek(), useCalendarRange(TODAY)], { wrapper })
    await pass(2_000)

    expect(loadsOf(WEEK)).toBe(1)
    expect(calls.getProfile).toHaveBeenCalledTimes(1)
    expect(calls.getHabits).toHaveBeenCalledTimes(1)
  })

  it('joins two weeks over an edge, with each event once', async () => {
    const { result } = await openAndSettle(OVER_THE_EDGE)

    expect(result.current.range.status).toBe('ready')
    expect(ids(result.current)).toEqual(['tue', 'sat', 'mon'])
  })

  it('takes an event that came twice as the later load had it', async () => {
    const moved = event('sat', '2027-01-09', 'Moved')
    const { result } = await openOneThenBoth(ALL, [moved])

    expect(result.current.range.events.filter((item) => item.id === 'sat')).toEqual([moved])
  })

  describe('with an event that the later load no longer has', () => {
    /** Two days, over the edge between the weeks. */
    const trip = { ...event('trip', '2027-01-08'), endAt: '2027-01-10T09:00:00.000Z' }
    const old = { ...event('old', '2027-01-04'), endAt: '2027-01-05T09:00:00.000Z' }

    it('drops it from the days that load covers, and no other', async () => {
      const { result } = await openOneThenBoth([...ALL, trip, old], [event('mon', '2027-01-11')])

      expect(ids(result.current)).toEqual(['tue', 'old', 'mon'])
    })

    it('drops it when the week after, which did not refresh, still carries it', async () => {
      const { result, rerender } = await openAndSettle(['2027-01-12'])
      calls.getSchedule.mockImplementation((query) =>
        query.from >= NEXT_WEEK
          ? new Promise(() => undefined)
          : Promise.resolve(answerTo(query, false, [event('tue', '2027-01-05')])),
      )
      await pass(2 * MINUTE)
      await rerender(TODAY)
      await pass(2_000)
      await rerender(OVER_THE_EDGE)
      await pass(2_000)

      expect(ids(result.current)).toEqual(['mon', 'tue'])
      expect(result.current.range).toMatchObject({ status: 'ready', partial: null })
    })

    it('keeps it when that load was cut short', async () => {
      const { result } = await openOneThenBoth([...ALL, trip], [], true)

      expect(ids(result.current)).toEqual(['tue', 'sat', 'trip'])
    })

    it('keeps it when that load did not get the days before its week', async () => {
      calls.getSchedule.mockImplementation(async (query) =>
        query.from >= NEXT_WEEK ? bad('refused') : answerTo(query),
      )
      const { result, rerender } = await openAndSettle()
      calls.getSchedule.mockImplementation(async (query) =>
        query.from >= NEXT_WEEK ? answerTo(query) : bad('refused'),
      )
      await rerender(OVER_THE_EDGE)
      await pass(2_000)

      expect(ids(result.current)).toEqual(['tue', 'sat', 'mon'])
      // The week before is all there, so nothing is left out.
      expect(result.current.range).toMatchObject({ incomplete: false, partial: null })
    })
  })

  describe('with days before the later week kept from an earlier load', () => {
    const LATER = ['2027-01-12']
    const sat = (title: string): ScheduleEvent => event('sat', '2027-01-09', title)
    /** The first week's seven days, which are also the days before the week after it. */
    const isFirstWeek = ({ from }: ScheduleQuery): boolean => from === WEEK

    it.each([
      ['deleted', [], []],
      ['renamed', [sat('Renamed')], ['Renamed']],
      ['moved', [event('sat', '2027-01-08', 'Moved')], ['Moved']],
    ])('shows an event %s since as the first week now has it', async (_, now, titles) => {
      const { result, rerender } = await openAndSettle(OVER_THE_EDGE)
      calls.getSchedule.mockImplementation(async (query) =>
        query.from >= NEXT_WEEK ? bad('refused') : answerTo(query, false, now),
      )
      await pass(2 * MINUTE)
      await rerender(TODAY)
      await act(() => result.current.range.refresh())
      await pass(2_000)
      calls.getSchedule.mockImplementation(async (query) =>
        isFirstWeek(query) ? bad('refused') : answerTo(query),
      )

      await rerender(OVER_THE_EDGE)
      await pass(2_000)

      const shown = result.current.range.events.filter((item) => item.id === 'sat')
      expect(shown.map((item) => item.title)).toEqual(titles)
    })

    it('drops it, in a view of the later week alone, when the week before lost it since', async () => {
      const { result, rerender } = await openAndSettle(LATER)
      await pass(2 * MINUTE)
      calls.getSchedule.mockImplementation(async (query) =>
        isFirstWeek(query) ? bad('refused') : answerTo(query),
      )
      await act(() => result.current.range.refresh())
      await pass(2_000)
      // The later week stays as it is while the first one is loaded anew.
      calls.getSchedule.mockImplementation(async (query) =>
        query.from >= NEXT_WEEK ? bad('refused') : answerTo(query, false, []),
      )
      await rerender(TODAY)
      await pass(2_000)
      calls.getSchedule.mockImplementation(async (query) =>
        isFirstWeek(query) ? bad('refused') : answerTo(query),
      )

      await rerender(LATER)
      await pass(2_000)

      expect(result.current.range.incomplete).toBe(true)
      expect(ids(result.current)).toEqual(['mon'])
    })

    it('still shows the kept copy when that is the fresher one', async () => {
      calls.getSchedule.mockImplementation(async (query) =>
        query.from >= NEXT_WEEK ? bad('refused') : answerTo(query, false, [sat('Old')]),
      )
      const { result, rerender } = await openAndSettle()
      await pass(2 * MINUTE)
      // The later week gets the days before it; the first week's own refresh does not work.
      let asked = 0
      calls.getSchedule.mockImplementation(async (query) =>
        isFirstWeek(query) && asked++ > 0 ? bad('refused') : answerTo(query, false, [sat('New')]),
      )
      await rerender(LATER)
      await pass(2_000)
      await pass(2 * MINUTE)
      calls.getSchedule.mockImplementation(async (query) =>
        isFirstWeek(query) ? bad('refused') : answerTo(query, false, [sat('New')]),
      )

      await rerender(OVER_THE_EDGE)
      await pass(2_000)
      // Twice, so the copy is carried over a copy.
      await act(() => result.current.range.refresh())
      await pass(2_000)

      expect(result.current.range.events.map((item) => item.title)).toEqual(['New'])
    })

    it('says some may be left out when the first week is older than the one after it', async () => {
      const { result } = await openAndSettle(OVER_THE_EDGE)
      expect(result.current.range.incomplete).toBe(false)
      await pass(2 * MINUTE)
      calls.getSchedule.mockImplementation(async (query) =>
        isFirstWeek(query) ? bad('refused') : answerTo(query),
      )
      await act(() => result.current.range.refresh())
      await pass(2_000)

      expect(ids(result.current)).toEqual(['tue', 'sat', 'mon'])
      expect(result.current.range.incomplete).toBe(true)
    })

    it('says some are left out when the first week did not load either', async () => {
      calls.getSchedule.mockImplementation(async (query) =>
        isFirstWeek(query) ? bad('refused') : answerTo(query),
      )
      const { result } = await openAndSettle(OVER_THE_EDGE)

      expect(result.current.range).toMatchObject({ incomplete: true, partial: 'failed' })
    })
  })

  it('loads the weeks on both sides ahead, once it is there', async () => {
    await openAndSettle()

    expect(loadsOf('2026-12-27')).toBe(1)
    expect(loadsOf(NEXT_WEEK)).toBe(1)
    expect(loadsOf('2027-01-17')).toBe(0)
  })

  it('keeps quiet about a neighbour that fails', async () => {
    calls.getSchedule.mockImplementation(async (query) =>
      query.from >= NEXT_WEEK ? bad('refused') : answerTo(query),
    )
    const { result } = await openAndSettle()

    expect(result.current.range).toMatchObject({ status: 'ready', stale: null })
  })

  it('never shows the old events as those of new dates', async () => {
    const { result, rerender } = await openAndSettle()
    calls.getSchedule.mockReturnValue(new Promise(() => undefined))

    await rerender(['2027-03-02'])

    expect(result.current.range).toMatchObject({ status: 'loading', events: [] })
  })

  it('shows the loaded week while the second is on its way', async () => {
    calls.getSchedule.mockImplementation((query) =>
      query.from === NEXT_WEEK ? new Promise(() => undefined) : Promise.resolve(answerTo(query)),
    )
    const { result } = await openAndSettle(OVER_THE_EDGE)

    expect(result.current.range).toMatchObject({ status: 'ready', stale: null, partial: 'loading' })
    expect(ids(result.current)).toEqual(['tue', 'sat'])
  })

  it('shows the loaded week when the first fails, also while that is tried again', async () => {
    calls.getSchedule.mockImplementation(async (query) =>
      query.from === WEEK ? bad('refused') : answerTo(query),
    )
    const { result } = await openAndSettle(OVER_THE_EDGE)
    expect(result.current.range).toMatchObject({
      status: 'ready',
      stale: 'failed',
      partial: 'failed',
    })
    expect(ids(result.current)).toEqual(['mon'])

    calls.getSchedule.mockReturnValue(new Promise(() => undefined))
    await act(() => result.current.range.refresh())
    await pass(2_000)

    expect(result.current.range).toMatchObject({ status: 'ready', partial: 'loading' })
    expect(ids(result.current)).toEqual(['mon'])
  })

  it('says it was loaded when the oldest of its weeks was', async () => {
    calls.getSchedule.mockImplementation(async (query) => {
      if (query.from === NEXT_WEEK) await new Promise((resolve) => setTimeout(resolve, 500))
      return answerTo(query)
    })
    const { result } = await openAndSettle(OVER_THE_EDGE)

    expect(result.current.range).toMatchObject({ status: 'ready', loadedAtMs: NOW })
  })

  it('says a week is loading when it only failed while loaded ahead', async () => {
    calls.getSchedule.mockImplementation(async (query) =>
      query.from === NEXT_WEEK ? bad('refused') : answerTo(query),
    )
    const { result, rerender } = await openAndSettle()
    calls.getSchedule.mockImplementation((query) =>
      query.from === NEXT_WEEK ? new Promise(() => undefined) : Promise.resolve(answerTo(query)),
    )

    await rerender(OVER_THE_EDGE)
    await pass(2_000)

    expect(result.current.range).toMatchObject({ status: 'ready', partial: 'loading' })
  })

  it('keeps the rest up while a week that failed here is tried again', async () => {
    calls.getSchedule.mockImplementation(async (query) =>
      query.from === NEXT_WEEK ? bad('refused') : answerTo(query),
    )
    const { result } = await openAndSettle(OVER_THE_EDGE)
    expect(result.current.range).toMatchObject({ status: 'ready', partial: 'failed' })
    calls.getSchedule.mockImplementation((query) =>
      query.from === NEXT_WEEK ? new Promise(() => undefined) : Promise.resolve(answerTo(query)),
    )

    await act(() => result.current.range.refresh())
    await pass(2_000)

    expect(result.current.range).toMatchObject({ status: 'ready', partial: 'loading' })
    expect(ids(result.current)).toEqual(['tue', 'sat'])
  })

  it('says when a week was cut short', async () => {
    calls.getSchedule.mockImplementation(async (query) => answerTo(query, query.from === NEXT_WEEK))
    const { result } = await openAndSettle(OVER_THE_EDGE)

    expect(result.current.range.truncated).toBe(true)
  })

  it('loads again when pulled, and says while it does', async () => {
    const { result } = await openAndSettle()
    let answer: (result: ApiResult<Profile>) => void = () => undefined
    calls.getProfile.mockReturnValue(new Promise((resolve) => (answer = resolve)))

    await act(() => result.current.range.refresh())
    expect(result.current.range.refreshing).toBe(true)
    await act(() => answer(good(PROFILE)))
    await pass(0)

    expect(result.current.range.refreshing).toBe(false)
    expect(loadsOf(WEEK)).toBe(2)
    expect(calls.getHabits).toHaveBeenCalledTimes(2)
  })

  it('tries again after nothing loaded', async () => {
    calls.getSchedule.mockResolvedValue(bad('refused'))
    const { result } = await openAndSettle()
    expect(result.current.range).toMatchObject({ status: 'error', stale: 'failed', events: [] })

    calls.getSchedule.mockImplementation(async (query) => answerTo(query))
    await act(() => result.current.range.retry())
    await pass(2_000)

    expect(result.current.range.status).toBe('ready')
  })
})

describe('a copy held from before a week', () => {
  const held = event('sat', '2027-01-09', 'Held')
  const fresh = event('sat', '2027-01-09', 'Fresh')
  const week = (
    from: string,
    events: readonly ScheduleEvent[],
    over: { readonly truncated?: boolean; readonly incomplete?: boolean } = {},
  ) => ({
    timeZone: ZONE,
    from,
    to: addDays(from, 7),
    events,
    truncated: false,
    incomplete: false,
    askedAtMs: NOW,
    ...over,
  })
  /** The week after `sat`, which could not refresh the days before it. */
  const later = {
    data: { ...week('2027-01-09', [held], { incomplete: true }), earlierAtMs: NOW - 2 },
    dataUpdatedAt: NOW,
  }
  const titles = (other: ReturnType<typeof week>): string[] =>
    joined([later, { data: other, dataUpdatedAt: NOW - 1 }]).map((item) => item.title)

  it.each([
    ['cut short without it', week('2027-01-02', [], { truncated: true }), ['Held']],
    ['cut short with it', week('2027-01-02', [fresh], { truncated: true }), ['Fresh']],
    ['that missed its own earlier days', week('2027-01-02', [], { incomplete: true }), []],
    ['that ends before its day', week('2026-12-19', []), ['Held']],
  ])('gives way or not to a fresher week %s', (_, other, expected) => {
    expect(titles(other)).toEqual(expected)
  })
})

describe('a week the calendar loaded', () => {
  it('tells Today the habit counts are older when only the habits fail', async () => {
    await keep(10)
    calls.getHabits.mockResolvedValue(bad('server'))
    let today: WeekState = { status: 'loading' }
    function Calendar(): null {
      useCalendarRange(TODAY)
      return null
    }
    function Today(): null {
      today = useWeek()
      return null
    }
    const screen = (withToday: boolean): ReactElement =>
      wrapper({
        children: (
          <>
            <Calendar />
            {withToday ? <Today /> : null}
          </>
        ),
      })
    const { rerender } = await render(screen(false))
    await pass(2_000)

    await rerender(screen(true))
    await pass(2_000)

    expect(loadsOf(WEEK)).toBe(1)
    expect(today).toMatchObject({
      status: 'ready',
      olderHabits: { loadedAtMs: NOW - 10 * MINUTE, failed: true },
    })
  })

  it('is still there, however long nobody has looked at it', async () => {
    const { result, rerender } = await openAndSettle()
    await rerender(['2027-03-02'])
    await pass(2_000)
    const { loadedAtMs } = result.current.range
    await rerender(['2027-05-04'])
    await pass(10 * MINUTE)
    calls.getSchedule.mockReturnValue(new Promise(() => undefined))

    await rerender(['2027-03-02'])

    expect(result.current.range).toMatchObject({ status: 'ready', loadedAtMs })
  })
})

describe('the week kept on the phone', () => {
  it('is marked while the first load over it runs', async () => {
    await keep(10)
    let answer: () => void = () => undefined
    const wait = new Promise<void>((resolve) => (answer = resolve))
    calls.getSchedule.mockImplementation(async (query) => {
      await wait
      return answerTo(query)
    })
    const { result } = await open()
    await pass(0)
    expect(result.current.range).toMatchObject({
      status: 'ready',
      stale: 'kept',
      loadedAtMs: NOW - 10 * MINUTE,
    })

    await act(() => answer())
    await pass(0)

    expect(result.current.range).toMatchObject({ stale: null, loadedAtMs: NOW })
  })
})

describe('without a connection', () => {
  beforeEach(async () => {
    await keep(10)
    calls.getSchedule.mockResolvedValue(bad('offline'))
  })

  it('shows the kept week, with the time it was loaded', async () => {
    const { result } = await openAndSettle()

    expect(result.current.range).toMatchObject({
      status: 'ready',
      stale: 'offline',
      loadedAtMs: NOW - 10 * MINUTE,
      partial: null,
    })
    expect(ids(result.current)).toEqual(['kept'])
  })

  it('has nothing for another week', async () => {
    const { result } = await openAndSettle(['2027-01-12'])

    expect(result.current.range).toMatchObject({ status: 'error', stale: 'offline', events: [] })
  })

  it('shows the kept part of a range that starts in the kept week', async () => {
    const { result } = await openAndSettle(OVER_THE_EDGE)

    expect(result.current.range).toMatchObject({
      status: 'ready',
      stale: 'offline',
      partial: 'failed',
    })
  })

  it('shows the kept part of a range that ends in the kept week', async () => {
    const { result } = await openAndSettle(['2027-01-02', '2027-01-03', '2027-01-04'])

    expect(result.current.range).toMatchObject({
      status: 'ready',
      stale: 'offline',
      partial: 'failed',
    })
    expect(ids(result.current)).toEqual(['kept'])
  })
})

describe('habit counts from before the week on show', () => {
  it('stay, with their time, when only the habits fail', async () => {
    await keep(10)
    calls.getHabits.mockResolvedValue(bad('server'))
    const { result } = await openAndSettle()

    expect(result.current.habits).toMatchObject(HABITS)
    expect(result.current.olderHabits).toEqual({ loadedAtMs: NOW - 10 * MINUTE, failed: true })
  })

  it('are not older when they came with the week', async () => {
    const { result } = await openAndSettle()

    expect(result.current.olderHabits).toBeNull()
  })
})
