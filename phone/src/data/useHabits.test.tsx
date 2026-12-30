import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react-native'
import type { ReactElement, ReactNode } from 'react'

import type { Habits, Profile, Schedule } from '@/pure/types'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { createWeekCache } from '@/storage/week-cache'

import { DataProvider } from './DataProvider'
import { weekKey } from './queries'
import type { ApiFailure, ApiResult, CybondSource, ScheduleQuery } from './source'
import { useHabits, type HabitsState } from './useHabits'
import { useWeek } from './useWeek'
import type { WeekState } from './week-state'

const ZONE = 'UTC'
/** A Tuesday at noon. */
const NOW = Date.parse('2027-01-05T12:00:00.000Z')
const SECOND = 1_000
const HOUR = 3_600_000
/** Past the one retry. */
const SETTLED = 5 * SECOND

jest
  .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockImplementation(
    () => ({ timeZone: ZONE, hourCycle: 'h12' }) as Intl.ResolvedDateTimeFormatOptions,
  )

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
const OLD_HABITS: Habits = { ...HABITS, weekStart: '2026-12-27', weekEnd: '2027-01-02' }
const weekOf = ({ from, to }: ScheduleQuery): Schedule => ({
  timeZone: ZONE,
  from,
  to,
  events: [],
  truncated: false,
})
const WEEK = weekOf({ from: '2027-01-02', to: '2027-01-09' })

type Answer = ApiFailure['kind'] | 'good'

/** What the source says to each call, and how long it takes. */
let says: { week: Answer; habits: Answer; profile: Answer; weekMs: number; habitsMs: number }
let store: KeyValueStore

async function answer<T>(kind: Answer, data: T, ms = 0): Promise<ApiResult<T>> {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms))
  return kind === 'good' ? { ok: true, data } : { ok: false, error: { kind } }
}

const calls = {
  getProfile: jest.fn(() => answer(says.profile, PROFILE)),
  getHabits: jest.fn(() => answer(says.habits, HABITS, says.habitsMs)),
  getSchedule: jest.fn((query: ScheduleQuery) => answer(says.week, weekOf(query), says.weekMs)),
  getEvent: jest.fn(),
  saveCheckIn: jest.fn(),
}
const makeSource = (): CybondSource => calls

interface Shown {
  readonly habits: HabitsState
  readonly week: WeekState
  readonly client: QueryClient
}

async function pass(ms: number): Promise<void> {
  await act(() => jest.advanceTimersByTimeAsync(ms))
}

async function open(): Promise<{
  readonly result: { readonly current: Shown }
  readonly unmount: () => Promise<void>
}> {
  const Data = ({ children }: { readonly children: ReactNode }): ReactElement => (
    <DataProvider mode="live" makeSource={makeSource} store={store}>
      {children}
    </DataProvider>
  )
  return renderHook(() => ({ habits: useHabits(), week: useWeek(), client: useQueryClient() }), {
    wrapper: Data,
  })
}

/** Opens the app again an hour later, with no network, and waits for that to be known. */
async function restartOffline(): Promise<Shown> {
  jest.setSystemTime(Date.now() + HOUR)
  says = { ...says, week: 'offline', habits: 'offline', profile: 'offline' }
  const { result } = await open()
  await pass(SETTLED)
  return result.current
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
  jest.clearAllMocks()
  says = { week: 'good', habits: 'good', profile: 'good', weekMs: 0, habitsMs: 0 }
  store = createMemoryStore()
})
afterEach(async () => {
  await cleanup()
  jest.useRealTimers()
})

const cache = () => createWeekCache(store, 'live')

describe('with nothing on the phone', () => {
  it('is loading, and then has the habits with their time', async () => {
    says.habitsMs = SECOND
    const { result } = await open()
    await pass(0)
    expect(result.current.habits).toMatchObject({ status: 'loading', habits: null, stale: null })
    await pass(SECOND)
    await pass(1)
    expect(result.current.habits).toMatchObject({
      status: 'ready',
      habits: HABITS,
      loadedAtMs: NOW + SECOND,
      stale: null,
      refreshing: false,
      use24h: true,
    })
  })

  it.each([
    ['offline', 'offline'],
    ['refused', 'failed'],
  ] as const)(
    'is an error when the load fails as "%s", until one brings them',
    async (kind, stale) => {
      says.habits = kind
      const { result } = await open()
      await pass(SETTLED)
      expect(result.current.habits).toMatchObject({ status: 'error', habits: null, stale })

      says.habits = 'good'
      await act(async () => result.current.habits.refresh())
      await pass(0)
      expect(result.current.habits).toMatchObject({ status: 'ready', habits: HABITS, stale: null })
    },
  )

  it.each([
    ['fails', () => (says.week = 'refused')],
    ['never answers', () => (says.weekMs = 100 * HOUR)],
  ])('does not need the week, which %s', async (_, spoil) => {
    spoil()
    const { result } = await open()
    await pass(SETTLED)
    expect(result.current.week.status).not.toBe('ready')
    expect(result.current.habits).toMatchObject({ status: 'ready', habits: HABITS, stale: null })
  })

  it("follows the phone's clock without a profile", async () => {
    says.profile = 'refused'
    const { result } = await open()
    await pass(SETTLED)
    expect(result.current.habits.use24h).toBe(false)
  })
})

describe('with habits on the phone', () => {
  beforeEach(() => cache().save('habits', OLD_HABITS, NOW - HOUR))

  it('shows them, marked, until the load has newer ones', async () => {
    says.habitsMs = SECOND
    const { result } = await open()
    await pass(0)
    expect(result.current.habits).toMatchObject({
      status: 'ready',
      habits: OLD_HABITS,
      loadedAtMs: NOW - HOUR,
      stale: 'kept',
    })
    await pass(SECOND)
    await pass(1)
    expect(result.current.habits).toMatchObject({ habits: HABITS, stale: null })
  })

  it('keeps them when loading fails, and says why through the next load', async () => {
    says.habits = 'offline'
    const { result } = await open()
    await pass(SETTLED)
    const failed = { status: 'ready', habits: OLD_HABITS, loadedAtMs: NOW - HOUR, stale: 'offline' }
    expect(result.current.habits).toMatchObject({ ...failed, refreshing: false })

    says.habitsMs = SECOND
    await act(async () => result.current.habits.refresh())
    expect(result.current.habits).toMatchObject({ ...failed, refreshing: true })
    await pass(SETTLED)
    expect(result.current.habits).toMatchObject({ ...failed, refreshing: false })
  })

  it('never puts them over newer ones, however long reading them takes', async () => {
    const slow = store
    store = {
      ...slow,
      getItem: async (key) => {
        await new Promise((resolve) => setTimeout(resolve, SECOND))
        return slow.getItem(key)
      },
    }
    const { result } = await open()
    await act(async () => result.current.habits.refresh())
    await pass(0)
    expect(result.current.habits).toMatchObject({ habits: HABITS, loadedAtMs: NOW })
    await pass(SECOND)
    await pass(1)
    expect(result.current.habits).toMatchObject({ habits: HABITS, loadedAtMs: NOW, stale: null })
    store = slow
    expect((await cache().read()).habits).toEqual({ data: HABITS, loadedAtMs: NOW })
  })
})

it('loads fresh habits all the same when asked to, and the profile with them', async () => {
  const { result } = await open()
  await pass(0)
  jest.clearAllMocks()
  await act(async () => result.current.habits.refresh())
  expect(calls.getHabits).toHaveBeenCalledTimes(1)
  expect(calls.getProfile).toHaveBeenCalledTimes(1)
  expect(calls.getSchedule).not.toHaveBeenCalled()
})

describe('after an offline restart', () => {
  const OLD_MS = NOW - HOUR

  it.each<[string, Partial<typeof says>, readonly [Habits, number], number]>([
    ['the week came first', { habitsMs: SECOND }, [HABITS, NOW + SECOND], NOW],
    ['the habits came first', { weekMs: SECOND }, [HABITS, NOW], NOW + SECOND],
    ['the week failed', { week: 'refused' }, [HABITS, NOW], OLD_MS],
    ['the habits failed', { habits: 'refused' }, [OLD_HABITS, OLD_MS], NOW],
    ['both failed', { week: 'refused', habits: 'refused' }, [OLD_HABITS, OLD_MS], OLD_MS],
  ])('has the newest of each when %s', async (_, first, [habits, loadedAtMs], weekAtMs) => {
    await cache().save('week', WEEK, OLD_MS)
    await cache().save('habits', OLD_HABITS, OLD_MS)
    says = { ...says, ...first }
    const { unmount } = await open()
    await pass(SETTLED)
    await unmount()

    const shown = await restartOffline()

    const stale = 'offline'
    expect(shown.habits).toMatchObject({ status: 'ready', habits, loadedAtMs, stale })
    expect(shown.week).toMatchObject({ status: 'ready', loadedAtMs: weekAtMs, stale })
  })

  it('still has the habits when no week ever came', async () => {
    says.week = 'refused'
    const { unmount } = await open()
    await pass(SETTLED)
    await unmount()
    const shown = await restartOffline()
    expect(shown.week).toMatchObject({ status: 'error', reason: 'offline' })
    expect(shown.habits).toMatchObject({ status: 'ready', habits: HABITS, loadedAtMs: NOW })
  })

  it('still has what only a copy of the version before held', async () => {
    const savedAt = new Date(OLD_MS).toISOString()
    const before = { version: 1, mode: 'live', savedAt, week: WEEK, profile: PROFILE }
    await store.setItem('cybond.week.live', JSON.stringify({ ...before, habits: OLD_HABITS }))
    // The new week takes the place of that copy, and nothing else loads.
    says = { ...says, habits: 'refused', profile: 'refused' }
    const { unmount } = await open()
    await pass(SETTLED)
    await unmount()
    const shown = await restartOffline()
    expect(shown.week).toMatchObject({ loadedAtMs: NOW, use24h: true })
    expect(shown.habits).toMatchObject({ habits: OLD_HABITS, loadedAtMs: OLD_MS, use24h: true })
  })

  it('has this week, whichever other weeks were looked at', async () => {
    const { result, unmount } = await open()
    await pass(0)
    result.current.client.setQueryData(weekKey('live', '2027-01-10'), {
      ...weekOf({ from: '2027-01-09', to: '2027-01-16' }),
      askedAtMs: NOW,
    })
    await unmount()
    expect((await cache().read()).week?.data.to).toBe('2027-01-09')
  })

  it('keeps nothing that comes in after the provider is gone', async () => {
    says.habitsMs = SECOND
    const { unmount } = await open()
    await pass(0)
    await unmount()
    await pass(SECOND)
    expect((await cache().read()).habits).toBeNull()
  })
})
