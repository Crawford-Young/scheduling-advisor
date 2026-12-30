import NetInfo, { type NetInfoChangeHandler } from '@react-native-community/netinfo'
import { act, renderHook } from '@testing-library/react-native'
import type { ReactElement, ReactNode } from 'react'
import { AppState } from 'react-native'

import type { Habits, Profile, Schedule, ScheduleEvent } from '@/pure/types'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { createWeekCache, type LoadedWeek } from '@/storage/week-cache'

import { DataProvider, useData } from './DataProvider'
import type { ApiFailure, ApiResult, CybondSource, ScheduleQuery } from './source'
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
  }
}

const LATE = event('late', '2027-01-03T03:00:00.000Z')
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

const isDayBefore = ({ from, to }: ScheduleQuery): boolean => from === to

function makeCalls() {
  return {
    getProfile: jest.fn(async (): Promise<ApiResult<Profile>> => good(PROFILE)),
    getHabits: jest.fn(async (): Promise<ApiResult<Habits>> => good(HABITS)),
    getSchedule: jest.fn(async (query: ScheduleQuery): Promise<ApiResult<Schedule>> =>
      good(schedule(query, isDayBefore(query) ? [LATE] : [LUNCH])),
    ),
    getEvent: jest.fn(),
    saveCheckIn: jest.fn(),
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

async function open(): Promise<{ readonly result: { readonly current: WeekState } }> {
  const Data = ({ children }: { readonly children: ReactNode }): ReactElement => (
    <DataProvider mode="live" makeSource={makeSource} store={store}>
      {children}
    </DataProvider>
  )
  return renderHook(useWeek, { wrapper: Data })
}

/** Opened and settled, a retry included. */
async function openAndSettle(): Promise<{ readonly result: { readonly current: WeekState } }> {
  const view = await open()
  await pass(2_000)
  return view
}

function ready(state: WeekState): Extract<WeekState, { status: 'ready' }> {
  if (state.status !== 'ready') throw new Error(`The week is ${state.status}`)
  return state
}

async function keep(minutesAgo: number, loaded: Partial<LoadedWeek> = {}): Promise<void> {
  const week = schedule({ from: '2027-01-02', to: '2027-01-09' }, [LATE])
  const savedAt = new Date(NOW - minutesAgo * MINUTE)
  await createWeekCache(store, 'live', () => savedAt).save({
    week,
    profile: PROFILE,
    habits: HABITS,
    ...loaded,
  })
}

function appGoes(state: 'active' | 'background'): Promise<void> {
  return act(() => {
    for (const [, listener] of jest.mocked(AppState.addEventListener).mock.calls) listener(state)
  })
}

function networkGoes(isConnected: boolean | null): Promise<void> {
  return act(() => {
    for (const [listener] of jest.mocked(NetInfo.addEventListener).mock.calls) {
      listener({ isConnected } as Parameters<NetInfoChangeHandler>[0])
    }
  })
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
      from: '2027-01-02',
      to: '2027-01-02',
      timeZone: ZONE,
    })
    expect(calls.getHabits).toHaveBeenCalledWith({ timeZone: ZONE })
    expect(result.current).toEqual({
      status: 'ready',
      events: [LATE, LUNCH],
      habits: HABITS,
      habitsError: null,
      habitsLoadedAtMs: NOW,
      today: '2027-01-05',
      nowMs: NOW,
      timeZone: ZONE,
      use24h: true,
      loadedAtMs: NOW,
      stale: null,
      truncated: false,
      refreshing: false,
      refresh: expect.any(Function) as () => void,
    })
  })

  it('shows the week when only the day before it fails', async () => {
    calls.getSchedule.mockImplementation(async (query) =>
      isDayBefore(query) ? bad('refused') : good(schedule(query, [LUNCH])),
    )
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({ events: [LUNCH], stale: null })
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
      habitsError: 'failed',
      use24h: true,
      stale: null,
    })
  })

  it('has neither habits nor a reason while the habits are still on their way', async () => {
    calls.getHabits.mockReturnValue(new Promise(() => undefined))
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({ habits: null, habitsError: null })
  })

  it.each([
    ['offline', 'offline'],
    ['refused', 'failed'],
  ] as const)('says the habits failed as "%s", marked %s', async (kind, reason) => {
    calls.getHabits.mockResolvedValue(bad(kind))
    const { result } = await openAndSettle()
    expect(ready(result.current)).toMatchObject({
      habits: null,
      habitsError: reason,
      stale: null,
    })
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
      stale: null,
    })

    await act(() => answer(good(schedule({ from: '2027-01-03', to: '2027-01-09' }, []))))
    await pass(0)
    expect(ready(result.current)).toMatchObject({ events: [], loadedAtMs: NOW })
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
    await createWeekCache(store, 'live', () => new Date(savedAt)).save({
      week: schedule({ from: '2027-01-02', to: '2027-01-09', timeZone }, [LATE]),
      profile: null,
      habits: null,
    })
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
      habitsError: stale,
      habitsLoadedAtMs: NOW - 10 * MINUTE,
      loadedAtMs: NOW - 10 * MINUTE,
      stale,
    })
  })

  it('is of no use in another week', async () => {
    await keep(10, { week: schedule({ from: '2026-12-26', to: '2027-01-02' }, [LATE]) })
    calls.getSchedule.mockResolvedValue(bad('offline'))
    const { result } = await openAndSettle()
    expect(result.current.status).toBe('error')
  })

  it('is written with the time of the load, without what failed', async () => {
    calls.getHabits.mockResolvedValue(bad('refused'))
    await openAndSettle()
    expect(await createWeekCache(store, 'live').read()).toEqual({
      week: schedule({ from: '2027-01-02', to: '2027-01-09' }, [LATE, LUNCH]),
      profile: PROFILE,
      habits: null,
      savedAt: new Date(NOW).toISOString(),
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
