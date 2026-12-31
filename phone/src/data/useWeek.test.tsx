import { act, renderHook } from '@testing-library/react-native'
import { friendsNotAsked } from '@/data/testing'
import type { ReactElement, ReactNode } from 'react'

import type { Habits, Profile, Schedule, ScheduleEvent } from '@/pure/types'
import { buildDay } from '@/pure/today'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { keepRun, runKeyOf } from '@/storage/kept-runs'
import { createWeekCache } from '@/storage/week-cache'

import { DataProvider, useData } from './DataProvider'
import type { ApiFailure, ApiResult, CybondSource, ScheduleQuery } from './source'
import { noCy } from './testing-cy'
import { appGoes, networkGoes } from './testing-stays'
import type { WeekState } from './week-state'
import { useWeek } from './useWeek'

const ZONE = 'America/Chicago'
/** A Tuesday at noon in Chicago. */
const NOW = Date.parse('2027-01-05T18:00:00.000Z')
const MINUTE = 60_000

/** What the phone is set to. */
let phone: { timeZone: string; hourCycle: 'h12' | 'h23' }
// Here, before the fake timers put their own Intl in place of this one.
jest
  .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockImplementation(() => phone as Intl.ResolvedDateTimeFormatOptions)

function event(id: string, startAt: string): ScheduleEvent {
  return {
    id,
    title: `Event ${id}`,
    startAt,
    endAt: null,
    localDate: startAt.slice(0, 10),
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

/** At 9 PM on Saturday in Chicago, which is Sunday in UTC. */
const LATE = { ...event('late', '2027-01-03T03:00:00.000Z'), localDate: '2027-01-02' }
const LUNCH = event('lunch', '2027-01-05T18:30:00.000Z')
const PROFILE: Profile = {
  name: 'Sam',
  timeZone: ZONE,
  massUnit: 'kg',
  distanceUnit: 'km',
  use24h: true,
}
const HABITS: Habits = {
  timeZone: ZONE,
  weekStart: '2027-01-03',
  weekEnd: '2027-01-09',
  habits: [],
}

const good = <T,>(data: T): ApiResult<T> => ({ ok: true, data })
const bad = (kind: ApiFailure['kind']): { ok: false; error: ApiFailure } => ({
  ok: false,
  error: { kind },
})

const schedule = (
  { from, to, timeZone = ZONE }: ScheduleQuery,
  events: readonly ScheduleEvent[],
  truncated = false,
): Schedule => ({ timeZone, from, to, events, truncated })

/** The call for the seven days before the week. */
const isDayBefore = ({ to }: ScheduleQuery): boolean => to === '2027-01-02'

function makeCalls() {
  return {
    getProfile: jest.fn(async (): Promise<ApiResult<Profile>> => good(PROFILE)),
    getHabits: jest.fn(async (): Promise<ApiResult<Habits>> => good(HABITS)),
    getSchedule: jest.fn(async (query: ScheduleQuery): Promise<ApiResult<Schedule>> =>
      good(schedule(query, isDayBefore(query) ? [LATE] : [LUNCH])),
    ),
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
const makeSource = jest.fn((): CybondSource => calls)

/** How often the seven days were asked for. */
const weekLoads = (): number =>
  calls.getSchedule.mock.calls.filter(([query]) => !isDayBefore(query)).length

async function pass(ms: number): Promise<void> {
  await act(() => jest.advanceTimersByTimeAsync(ms))
}

interface View {
  readonly result: { readonly current: WeekState }
  readonly unmount: () => Promise<void>
}

async function open(): Promise<View> {
  const Data = ({ children }: { readonly children: ReactNode }): ReactElement => (
    <DataProvider mode="live" makeSource={makeSource} store={store}>
      {children}
    </DataProvider>
  )
  return renderHook(useWeek, { wrapper: Data })
}

/** Opened and settled, a retry included. */
async function openAndSettle(): Promise<View> {
  const view = await open()
  await pass(2_000)
  return view
}

function ready(state: WeekState): Extract<WeekState, { status: 'ready' }> {
  if (state.status !== 'ready') throw new Error(`The week is ${state.status}`)
  return state
}

interface Loaded {
  readonly week: Schedule
  readonly habits: Habits
}

async function keep(minutesAgo: number, loaded: Partial<Loaded> = {}): Promise<void> {
  const cache = createWeekCache(store, 'live')
  const loadedAtMs = NOW - minutesAgo * MINUTE
  const week = schedule({ from: '2027-01-02', to: '2027-01-09' }, [LATE])
  await cache.save('week', loaded.week ?? week, loadedAtMs)
  await cache.save('profile', PROFILE, loadedAtMs)
  await cache.save('habits', loaded.habits ?? HABITS, loadedAtMs)
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
  phone = { timeZone: ZONE, hourCycle: 'h12' }
  makeSource.mockClear()
  calls = makeCalls()
  store = createMemoryStore()
})

afterEach(() => {
  jest.useRealTimers()
})

describe('a first load', () => {
  it('shows the seven days and the day before them, in one zone', async () => {
    const { result } = await open()
    expect(result.current.status).toBe('loading')

    await pass(0)

    expect(calls.getSchedule).toHaveBeenCalledWith({
      from: '2027-01-03',
      to: '2027-01-09',
      timeZone: ZONE,
    })
    expect(calls.getSchedule).toHaveBeenCalledWith({
      from: '2026-12-27',
      to: '2027-01-02',
      timeZone: ZONE,
    })
    expect(calls.getHabits).toHaveBeenCalledWith({ timeZone: ZONE })
    expect(result.current).toEqual({
      status: 'ready',
      events: [LATE, LUNCH],
      habits: HABITS,
      olderHabits: null,
      today: '2027-01-05',
      nowMs: NOW,
      timeZone: ZONE,
      use24h: true,
      loadedAtMs: NOW,
      stale: null,
      truncated: false,
      incomplete: false,
      refreshing: false,
      refresh: expect.any(Function) as () => void,
    })
  })

  it('shows the week when only the day before it fails', async () => {
    calls.getSchedule.mockImplementation(async (query) =>
      isDayBefore(query) ? bad('refused') : good(schedule(query, [LUNCH])),
    )
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({ events: [LUNCH], stale: null, incomplete: true })
  })

  it('asks again by itself after the earlier call failed, until it works', async () => {
    calls.getSchedule.mockImplementation(async (query) =>
      isDayBefore(query) ? bad('server') : good(schedule(query, [LUNCH])),
    )
    const { result } = await openAndSettle()
    await pass(MINUTE)
    expect(weekLoads()).toBe(2)
    expect(ready(result.current).incomplete).toBe(true)

    calls.getSchedule.mockImplementation(async (query) =>
      good(schedule(query, isDayBefore(query) ? [LATE] : [LUNCH])),
    )
    await pass(MINUTE)

    expect(ready(result.current)).toMatchObject({ events: [LATE, LUNCH], incomplete: false })
    await pass(5 * MINUTE)
    expect(weekLoads()).toBe(3)
  })

  it('still knows of the earlier call that failed after an offline start', async () => {
    calls.getSchedule.mockImplementation(async (query) =>
      isDayBefore(query) ? bad('server') : good(schedule(query, [])),
    )
    const { unmount } = await openAndSettle()
    await unmount()
    calls.getSchedule.mockResolvedValue(bad('offline'))
    const { result } = await openAndSettle()

    expect(ready(result.current)).toMatchObject({ stale: 'offline', incomplete: true })
  })

  it.each(['fresh', 'held'])(
    'lists an event once that a %s earlier answer has too',
    async (how) => {
      // Moved from the day before into the week.
      const moved = { ...LUNCH, id: LATE.id }
      if (how === 'held') {
        const { unmount } = await openAndSettle()
        await unmount()
      }
      calls.getSchedule.mockImplementation(async (query) => {
        if (!isDayBefore(query)) return good(schedule(query, [moved]))
        return how === 'held' ? bad('refused') : good(schedule(query, [LATE]))
      })
      const { result } = await openAndSettle()
      if (how === 'held') {
        await act(() => ready(result.current).refresh())
        await pass(0)
      }

      expect(ready(result.current).events).toEqual([moved])
    },
  )

  it('keeps the earlier day before when only that call fails later', async () => {
    const { result } = await openAndSettle()
    calls.getSchedule.mockImplementation(async (query) =>
      isDayBefore(query) ? bad('refused') : good(schedule(query, [LUNCH])),
    )
    await act(() => ready(result.current).refresh())
    await pass(0)
    expect(ready(result.current)).toMatchObject({ events: [LATE, LUNCH], incomplete: true })
    expect((await createWeekCache(store, 'live').read()).week?.data).toMatchObject({
      from: '2027-01-02',
      events: [LATE, LUNCH],
    })
  })

  it('knows when the held days before came, however often their call failed since', async () => {
    const { result } = await openAndSettle()
    calls.getSchedule.mockImplementation(async (query) =>
      isDayBefore(query) ? bad('refused') : good(schedule(query, [LUNCH])),
    )
    for (const minutes of [1, 2]) {
      await pass(NOW + minutes * MINUTE - Date.now())
      await act(() => ready(result.current).refresh())
      await pass(0)
      const { week } = await createWeekCache(store, 'live').read()
      expect(week?.loadedAtMs).toBeGreaterThanOrEqual(NOW + minutes * MINUTE)
      expect(week?.data).toMatchObject({
        incomplete: true,
        earlierAtMs: expect.any(Number) as number,
      })
      expect(week!.data.earlierAtMs).toBeLessThan(NOW + MINUTE)
    }
  })

  it.each([
    ['the week', false],
    ['the days before', true],
  ])('goes on saying that %s was cut short: %s', async (part, isStill) => {
    calls.getSchedule.mockImplementation(async (query) =>
      good(schedule(query, [], isDayBefore(query) === (part === 'the days before'))),
    )
    const { result, unmount } = await openAndSettle()
    expect(ready(result.current).truncated).toBe(true)
    await unmount()

    // Whole now, but the call for the days before fails: twice, over a restart.
    calls.getSchedule.mockImplementation(async (query) =>
      isDayBefore(query) ? bad('refused') : good(schedule(query, [])),
    )
    await pass(MINUTE)
    const again = await openAndSettle()
    expect(ready(again.result.current)).toMatchObject({ incomplete: true, truncated: isStill })
    await act(() => ready(again.result.current).refresh())
    await pass(0)
    expect(ready(again.result.current).truncated).toBe(isStill)
  })

  const spanning = (id: string, from: string, to: string, allDay = false): ScheduleEvent => ({
    ...LATE,
    id,
    title: id,
    startAt: from,
    localDate: from.slice(0, 10),
    endAt: to,
    allDay,
  })
  /** Five days, from three days before the week into it. */
  const TRIP = spanning('trip', '2026-12-31T00:00:00.000Z', '2027-01-04T23:59:00.000Z', true)
  /** Ends on the day before the week. */
  const NIGHT = spanning('night', '2027-01-01T04:00:00.000Z', '2027-01-02T06:30:00.000Z')
  /** Ended four days before the week. */
  const OVER = spanning('over', '2026-12-30T09:00:00.000Z', '2026-12-30T10:00:00.000Z')
  /** Ends as the day before the week begins, so it is not on it. */
  const MIDNIGHT = {
    ...spanning('midnight', '2027-01-02T04:00:00.000Z', '2027-01-02T06:00:00.000Z'),
    localDate: '2027-01-01',
  }
  const OPEN = { ...spanning('open', '2027-01-01T09:00:00.000Z', ''), endAt: null }
  const EARLIER = [OVER, TRIP, NIGHT, OPEN, MIDNIGHT, LATE]

  const answering = async (query: ScheduleQuery): Promise<ApiResult<Schedule>> =>
    good(schedule(query, isDayBefore(query) ? EARLIER : [LUNCH]))

  it('carries in what began earlier and still runs on the day before', async () => {
    calls.getSchedule.mockImplementation(answering)
    const { result } = await openAndSettle()

    const { events } = ready(result.current)
    expect(events.map(({ id }) => id)).toEqual(['trip', 'night', LATE.id, LUNCH.id])
    const day = buildDay({
      events,
      habits: null,
      date: '2027-01-04',
      nowMs: NOW,
      timeZone: ZONE,
      use24h: true,
    })
    expect(day.rest.map(({ event }) => event.id)).toContain('trip')
  })

  it('keeps all of those when only the earlier call fails later', async () => {
    calls.getSchedule.mockImplementation(answering)
    const { result } = await openAndSettle()
    calls.getSchedule.mockImplementation(async (query) =>
      isDayBefore(query) ? bad('refused') : good(schedule(query, [LUNCH])),
    )
    await act(() => ready(result.current).refresh())
    await pass(0)

    expect(ready(result.current).events.map(({ id }) => id)).toEqual([
      'trip',
      'night',
      LATE.id,
      LUNCH.id,
    ])
  })

  it('does not keep a day before that was read in another zone', async () => {
    const { result } = await openAndSettle()
    calls.getSchedule.mockImplementation(async (query) =>
      isDayBefore(query) ? bad('refused') : good(schedule(query, [LUNCH])),
    )
    phone.timeZone = 'America/New_York'
    await appGoes('active')
    await pass(0)
    expect(ready(result.current).events).toEqual([LUNCH])
  })

  it.each(['the day before', 'the week'])('says when %s was cut short', async (part) => {
    calls.getSchedule.mockImplementation(async (query) =>
      good(schedule(query, [], isDayBefore(query) === (part === 'the day before'))),
    )
    const { result } = await openAndSettle()
    expect(ready(result.current).truncated).toBe(true)
  })

  it('shows the week without the profile and the habits when those fail', async () => {
    calls.getProfile.mockResolvedValue(bad('refused'))
    calls.getHabits.mockResolvedValue(bad('refused'))
    phone.hourCycle = 'h23'
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({
      events: [LATE, LUNCH],
      habits: null,
      use24h: true,
      stale: null,
    })
  })

  it('has no habits while they are still on their way', async () => {
    calls.getHabits.mockReturnValue(new Promise(() => undefined))
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({ habits: null })
  })

  it.each([
    ['offline', 'offline'],
    ['server', 'failed'],
  ] as const)('tries once more after "%s"', async (kind, reason) => {
    calls.getSchedule.mockResolvedValue(bad(kind))
    const { result } = await openAndSettle()
    expect(result.current).toMatchObject({ status: 'error', reason })
    expect(weekLoads()).toBe(2)
  })

  it.each(['unauthorized', 'rate_limited', 'refused', 'unreadable'] as const)(
    'does not try again after "%s"',
    async (kind) => {
      calls.getSchedule.mockResolvedValue(bad(kind))
      const { result } = await openAndSettle()
      expect(result.current.status).toBe('error')
      expect(weekLoads()).toBe(1)
    },
  )

  it('loads everything when asked again after an error', async () => {
    calls.getSchedule.mockResolvedValue(bad('refused'))
    calls.getHabits.mockResolvedValue(bad('refused'))
    const { result } = await openAndSettle()
    const failed = result.current
    if (failed.status !== 'error') throw new Error('expected an error')

    calls.getSchedule.mockImplementation(async (query) => good(schedule(query, [LUNCH])))
    calls.getHabits.mockResolvedValue(good(HABITS))
    await act(() => failed.retry())
    await pass(0)

    expect(ready(result.current).habits).toEqual(HABITS)
  })
})

describe('the week kept on the phone', () => {
  it('shows first, with the time it was loaded, and is then replaced', async () => {
    await keep(10)
    let answer: (result: ApiResult<Schedule>) => void = () => undefined
    calls.getSchedule.mockReturnValue(new Promise((resolve) => (answer = resolve)))

    const { result } = await open()
    await pass(0)
    expect(ready(result.current)).toMatchObject({
      events: [LATE],
      habits: HABITS,
      use24h: true,
      loadedAtMs: NOW - 10 * MINUTE,
      stale: 'kept',
    })

    await act(() => answer(good(schedule({ from: '2027-01-03', to: '2027-01-09' }, []))))
    await pass(0)
    expect(ready(result.current)).toMatchObject({ events: [], loadedAtMs: NOW, stale: null })
  })

  it('stays marked while the first load tries again', async () => {
    await keep(10)
    calls.getSchedule.mockResolvedValue(bad('server'))
    const { result } = await open()
    await pass(500)
    expect(ready(result.current).stale).toBe('kept')
    await pass(2_000)
    expect(ready(result.current).stale).toBe('failed')
  })

  it('is not marked when it is fresh enough to need no load', async () => {
    await keep(0.5)
    const { result } = await openAndSettle()
    expect(ready(result.current).stale).toBeNull()
  })

  const keptCopy = async () => createWeekCache(store, 'live').read()

  it('keeps good habits, marked older, when only the habits fail', async () => {
    await keep(10)
    calls.getHabits.mockResolvedValue(bad('server'))
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({
      habits: HABITS,
      olderHabits: { loadedAtMs: NOW - 10 * MINUTE, failed: true },
      stale: null,
    })
    expect(await keptCopy()).toMatchObject({
      week: { loadedAtMs: NOW },
      habits: { data: HABITS, loadedAtMs: NOW - 10 * MINUTE },
    })
  })

  it('keeps old habits under their own time while the new ones are on the way', async () => {
    await keep(10)
    calls.getHabits.mockReturnValue(new Promise(() => undefined))
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({
      habits: HABITS,
      olderHabits: { loadedAtMs: NOW - 10 * MINUTE, failed: false },
    })
    expect(await keptCopy()).toMatchObject({
      habits: { data: HABITS, loadedAtMs: NOW - 10 * MINUTE },
    })
  })

  it('still has the habits, with their time, after a later offline start', async () => {
    const first = await openAndSettle()
    await pass(MINUTE)
    calls.getHabits.mockResolvedValue(bad('offline'))
    await act(() => ready(first.result.current).refresh())
    await pass(2_000)
    expect(ready(first.result.current)).toMatchObject({
      habits: HABITS,
      olderHabits: { loadedAtMs: NOW, failed: false },
    })

    calls.getSchedule.mockResolvedValue(bad('offline'))
    await pass(2 * MINUTE)
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({
      habits: HABITS,
      olderHabits: { loadedAtMs: NOW, failed: false },
      stale: 'offline',
    })
  })

  it('marks older habits of the copy while the first load over it runs', async () => {
    const first = await openAndSettle()
    await pass(MINUTE)
    calls.getHabits.mockResolvedValue(bad('offline'))
    await act(() => ready(first.result.current).refresh())
    await pass(2_000)

    calls.getSchedule.mockReturnValue(new Promise(() => undefined))
    calls.getHabits.mockReturnValue(new Promise(() => undefined))
    await pass(2 * MINUTE)
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({
      habits: HABITS,
      olderHabits: { loadedAtMs: NOW, failed: false },
      stale: 'kept',
    })
  })

  it('marks older habits of the copy also when they are fresh enough to need no load', async () => {
    await keep(0.25)
    await createWeekCache(store, 'live').save('habits', HABITS, NOW - MINUTE / 2)
    const { result } = await openAndSettle()
    expect(calls.getHabits).not.toHaveBeenCalled()
    expect(ready(result.current)).toMatchObject({
      olderHabits: { loadedAtMs: NOW - MINUTE / 2, failed: false },
      stale: null,
    })
  })

  it('does not call kept habits older when they were loaded at the same time as the week', async () => {
    await keep(10)
    calls.getSchedule.mockResolvedValue(bad('offline'))
    calls.getHabits.mockResolvedValue(bad('offline'))
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({
      olderHabits: null,
    })
  })

  it('has nothing to call older when there are no habits at all', async () => {
    calls.getHabits.mockResolvedValue(bad('server'))
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({ habits: null, olderHabits: null })
  })

  it('keeps the counts when everything is offline, though they came in first', async () => {
    calls.getSchedule.mockImplementation(async (query) => {
      await new Promise((resolve) => setTimeout(resolve, 100))
      return good(schedule(query, [LUNCH]))
    })
    const { result } = await openAndSettle()
    await pass(1_000)
    calls.getSchedule.mockResolvedValue(bad('offline'))
    calls.getHabits.mockResolvedValue(bad('offline'))
    await act(() => ready(result.current).refresh())
    await pass(2_000)
    expect(ready(result.current)).toMatchObject({ habits: HABITS, stale: 'offline' })
    expect((await keptCopy()).habits?.data).toEqual(HABITS)
  })

  it('keeps the counts after a restart, though the week took a second try', async () => {
    calls.getSchedule.mockResolvedValueOnce(bad('server'))
    const first = await openAndSettle()
    expect(ready(first.result.current)).toMatchObject({ stale: null, olderHabits: null })
    await first.unmount()

    calls.getSchedule.mockResolvedValue(bad('offline'))
    calls.getHabits.mockResolvedValue(bad('offline'))
    await pass(2 * MINUTE)
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({
      habits: HABITS,
      olderHabits: null,
      stale: 'offline',
    })
  })

  it('takes a new load for a new one, also after a second try', async () => {
    calls.getSchedule.mockResolvedValueOnce(bad('server'))
    const { result } = await openAndSettle()
    await pass(MINUTE)
    calls.getHabits.mockResolvedValue(bad('refused'))
    await act(() => ready(result.current).refresh())
    await pass(2_000)
    expect(ready(result.current)).toMatchObject({
      stale: null,
      olderHabits: { loadedAtMs: NOW, failed: true },
    })
  })

  const OLD: Habits = { ...HABITS, weekStart: '2026-12-27', weekEnd: '2027-01-02' }

  it.each(['loaded', 'kept'])('hands on habits of an earlier week that were %s', async (how) => {
    if (how === 'kept') await keep(0.5, { habits: OLD })
    else calls.getHabits.mockResolvedValue(good(OLD))
    const { result } = await openAndSettle()
    expect(ready(result.current).habits).toMatchObject(OLD)
  })

  it('is enough for the first minute', async () => {
    await keep(0.5)
    const { result } = await openAndSettle()
    expect(ready(result.current).events).toEqual([LATE])
    expect(weekLoads()).toBe(0)
  })

  it.each([
    ['of another zone', 'Europe/Paris', NOW - 30_000, NOW],
    [
      'of the day before',
      ZONE,
      Date.parse('2027-01-05T05:59:40.000Z'),
      Date.parse('2027-01-05T06:00:10.000Z'),
    ],
    ['ahead of the clock', ZONE, NOW + 60 * MINUTE, NOW],
  ])('is loaded again within the minute when it is %s', async (_, timeZone, savedAt, now) => {
    jest.setSystemTime(now)
    await createWeekCache(store, 'live').save(
      'week',
      schedule({ from: '2027-01-02', to: '2027-01-09', timeZone }, [LATE]),
      savedAt,
    )
    await openAndSettle()
    expect(weekLoads()).toBe(1)
  })

  it.each([
    ['offline', 'offline'],
    ['server', 'failed'],
    ['unreadable', 'failed'],
  ] as const)('stays when loading fails as "%s", marked %s', async (kind, stale) => {
    await keep(10)
    calls.getSchedule.mockResolvedValue(bad(kind))
    calls.getHabits.mockResolvedValue(bad(kind))
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({
      events: [LATE],
      habits: HABITS,
      loadedAtMs: NOW - 10 * MINUTE,
      stale,
    })
  })

  it('is of no use in another week', async () => {
    await keep(10, { week: schedule({ from: '2026-12-26', to: '2027-01-02' }, [LATE]) })
    calls.getSchedule.mockResolvedValue(bad('offline'))
    const { result } = await openAndSettle()
    expect(result.current).toMatchObject({ status: 'error', reason: 'offline-week' })
    // Long after an unused query would have been dropped.
    await pass(10 * MINUTE)
    expect(result.current).toMatchObject({ status: 'error', reason: 'offline-week' })
  })

  it('is known to be there when a new week starts with no network', async () => {
    jest.setSystemTime(Date.parse('2027-01-10T05:59:30.000Z'))
    const { result } = await open()
    await pass(0)
    calls.getSchedule.mockResolvedValue(bad('offline'))
    // Midnight first, so the screen asks for the new week; then the one retry.
    await pass(30_000)
    await pass(2_000)
    expect(result.current).toMatchObject({ status: 'error', reason: 'offline-week' })
    // Long after an unused query would have been dropped.
    await pass(10 * MINUTE)
    expect(result.current).toMatchObject({ status: 'error', reason: 'offline-week' })
  })

  it('is written with the time of the load, without what failed', async () => {
    calls.getHabits.mockResolvedValue(bad('refused'))
    await openAndSettle()
    expect(await createWeekCache(store, 'live').read()).toEqual({
      week: {
        data: {
          ...schedule({ from: '2027-01-02', to: '2027-01-09' }, [LATE, LUNCH]),
          incomplete: false,
          earlierTruncated: false,
          askedAtMs: NOW,
        },
        loadedAtMs: NOW,
      },
      profile: { data: PROFILE, loadedAtMs: NOW },
      habits: null,
    })
  })
})

describe('loading again', () => {
  it('runs on a pull, and says so until it ends', async () => {
    const { result } = await openAndSettle()
    let answer: (result: ApiResult<Schedule>) => void = () => undefined
    calls.getSchedule.mockReturnValue(new Promise((resolve) => (answer = resolve)))

    await act(() => ready(result.current).refresh())
    await pass(0)
    expect(ready(result.current).refreshing).toBe(true)
    expect(calls.getHabits).toHaveBeenCalledTimes(2)
    expect(calls.getProfile).toHaveBeenCalledTimes(2)

    await act(() => answer(good(schedule({ from: '2027-01-03', to: '2027-01-09' }, []))))
    await pass(0)
    expect(ready(result.current)).toMatchObject({ refreshing: false, events: [] })
  })

  it('happens on coming back to the app after a minute, not before', async () => {
    await openAndSettle()
    await appGoes('background')
    await pass(30_000)
    await appGoes('active')
    await pass(0)
    expect(weekLoads()).toBe(1)

    await appGoes('background')
    await pass(29_000)
    await appGoes('active')
    await pass(0)
    expect(weekLoads()).toBe(2)
  })

  it('happens when the network comes back, and does not show as a pull', async () => {
    const { result } = await openAndSettle()
    await networkGoes(false)
    calls.getSchedule.mockReturnValue(new Promise(() => undefined))
    await networkGoes(true)
    await pass(0)
    expect(weekLoads()).toBe(2)
    expect(ready(result.current).refreshing).toBe(false)
  })

  it('does not take a network the phone knows nothing about yet for none', async () => {
    await openAndSettle()
    await networkGoes(null)
    await networkGoes(true)
    await pass(0)
    expect(weekLoads()).toBe(1)
  })

  it('asks the source even when the phone reports no network', async () => {
    await networkGoes(false)
    const { result } = await openAndSettle()
    expect(result.current.status).toBe('ready')
    await networkGoes(true)
  })
})

describe('time and place', () => {
  it('moves to the next day at midnight, with a new source and a new load', async () => {
    jest.setSystemTime(Date.parse('2027-01-06T05:59:30.000Z'))
    const { result } = await open()
    await pass(0)
    expect(ready(result.current).today).toBe('2027-01-05')
    const made = makeSource.mock.calls.length

    await pass(30_000)

    expect(ready(result.current).today).toBe('2027-01-06')
    expect(makeSource).toHaveBeenCalledTimes(made + 1)
    expect(weekLoads()).toBe(2)
  })

  it('loads the next week when Saturday ends', async () => {
    jest.setSystemTime(Date.parse('2027-01-10T05:59:30.000Z'))
    await open()
    await pass(30_000)
    expect(calls.getSchedule).toHaveBeenCalledWith({
      from: '2027-01-10',
      to: '2027-01-16',
      timeZone: ZONE,
    })
  })

  it('loads a week it already has once, when that begins', async () => {
    jest.setSystemTime(Date.parse('2027-01-10T06:00:30.000Z'))
    await openAndSettle()
    jest.setSystemTime(Date.parse('2027-01-10T05:58:30.000Z'))
    await pass(MINUTE)
    calls.getSchedule.mockClear()
    await pass(MINUTE)
    const ofNewWeek = calls.getSchedule.mock.calls.filter(([{ from }]) => from === '2027-01-10')
    expect(ofNewWeek).toHaveLength(1)
  })

  it('removes a session left without a check-in long ago when the app starts', async () => {
    const [old, recent] = ['old', 'recent'].map((id) => runKeyOf('live', id, null)) as [
      string,
      string,
    ]
    await keepRun(store, old, JSON.stringify({ savedAtMs: NOW - 31 * 24 * 60 * MINUTE }))
    await keepRun(store, recent, JSON.stringify({ savedAtMs: NOW - MINUTE }))
    await openAndSettle()
    expect(await store.getItem(old)).toBeNull()
    expect(await store.getItem(recent)).not.toBeNull()
  })

  it('loads a new week once, when it begins', async () => {
    jest.setSystemTime(Date.parse('2027-01-10T05:59:30.000Z'))
    await open()
    await pass(30_000)
    const ofNewWeek = calls.getSchedule.mock.calls.filter(([{ from }]) => from === '2027-01-10')
    expect(ofNewWeek).toHaveLength(1)
  })

  it('follows the phone to another zone', async () => {
    const { result } = await openAndSettle()
    phone.timeZone = 'Asia/Tokyo'

    await appGoes('active')
    await pass(0)

    expect(ready(result.current)).toMatchObject({ timeZone: 'Asia/Tokyo', today: '2027-01-06' })
    expect(makeSource).toHaveBeenLastCalledWith({ timeZone: 'Asia/Tokyo' })
    expect(calls.getSchedule).toHaveBeenLastCalledWith(
      expect.objectContaining({ timeZone: 'Asia/Tokyo' }),
    )
  })

  it('asks only the new source once the day has changed', async () => {
    jest.setSystemTime(Date.parse('2027-01-06T05:59:30.000Z'))
    const first = calls
    const second = makeCalls()
    makeSource.mockImplementationOnce(() => first).mockImplementationOnce(() => second)
    await open()
    await pass(0)
    const asked = first.getSchedule.mock.calls.length

    await pass(30_000)

    expect(second.getSchedule).toHaveBeenCalled()
    expect(second.getHabits).toHaveBeenCalled()
    expect(second.getProfile).toHaveBeenCalled()
    expect(first.getSchedule).toHaveBeenCalledTimes(asked)
  })

  it.each([
    ['the zone changes', '2027-01-05T18:00:00.000Z', 'Asia/Tokyo'],
    ['midnight passes', '2027-01-06T05:59:30.000Z', ZONE],
  ])('starts the first load again when %s during it', async (_, now, timeZone) => {
    jest.setSystemTime(Date.parse(now))
    calls.getSchedule.mockReturnValue(new Promise(() => undefined))
    calls.getHabits.mockReturnValue(new Promise(() => undefined))
    calls.getProfile.mockReturnValue(new Promise(() => undefined))
    const { result } = await open()
    await pass(0)
    expect(result.current.status).toBe('loading')
    const next = makeCalls()
    makeSource.mockImplementationOnce(() => next)

    phone.timeZone = timeZone
    if (timeZone === ZONE) await pass(30_000)
    else await appGoes('active')
    await pass(0)

    expect(next.getSchedule).toHaveBeenCalledWith(expect.objectContaining({ timeZone }))
    expect(next.getProfile).toHaveBeenCalled()
    expect(ready(result.current).events).toEqual([LATE, LUNCH])
  })

  it('keeps its source while the day and the zone stay the same', async () => {
    await openAndSettle()
    const made = makeSource.mock.calls.length
    await pass(5 * MINUTE)
    expect(makeSource).toHaveBeenCalledTimes(made)
    expect(weekLoads()).toBe(1)
  })
})

it('says so when a screen has no provider around it', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  await expect(renderHook(useData)).rejects.toThrow('DataProvider')
})
