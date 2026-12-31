import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react-native'
import type { ReactElement, ReactNode } from 'react'

import type { Friends, FriendWeek } from '@/pure/types'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'

import { DataProvider } from './DataProvider'
import {
  useFriends,
  useFriendWeek,
  useFriendWrites,
  type FriendsState,
  type FriendWeekState,
  type FriendWrites,
} from './friends'
import type { ApiFailure, ApiResult, CybondSource } from './source'
import { noCy } from './testing-cy'
import { friendsNotAsked } from './testing'

/** A Tuesday at noon. */
const NOW = Date.parse('2027-01-05T12:00:00.000Z')
/** Past the one retry. */
const SETTLED = 5_000
const LONG = 24 * 3_600_000

jest
  .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockImplementation(
    () => ({ timeZone: 'UTC', hourCycle: 'h12' }) as Intl.ResolvedDateTimeFormatOptions,
  )

const BO = { friendshipId: 'b', name: 'Bo Lake', username: 'bo', image: null }
const CY = { friendshipId: 'c', name: 'Cy Moss', username: 'cy', image: null }
const LIST: Friends = {
  friends: [BO],
  incoming: [{ ...CY, requestedAt: '2027-01-01T00:00:00.000Z' }],
  outgoing: [],
}
const weekOf = (week: string): FriendWeek => ({
  friend: BO,
  timeZone: 'UTC',
  weekStart: week,
  weekEnd: week,
  events: [],
})
const GONE: ApiFailure = { kind: 'refused', status: 404 }
const good = <T,>(data: T): ApiResult<T> => ({ ok: true, data })
const bad = (error: ApiFailure): ApiResult<never> => ({ ok: false, error })

const calls = {
  getProfile: jest.fn(async () => bad({ kind: 'offline' })),
  getHabits: jest.fn(async () => bad({ kind: 'offline' })),
  getSchedule: jest.fn(async () => bad({ kind: 'offline' })),
  getEvent: jest.fn(),
  saveCheckIn: jest.fn(),
  createEvent: jest.fn(),
  editEvent: jest.fn(),
  deleteEvent: jest.fn(),
  getSeriesDeletePreview: jest.fn(),
  ...friendsNotAsked,
  cy: noCy,
}
const makeSource = (): CybondSource => calls

interface Shown {
  readonly list: FriendsState
  readonly week: FriendWeekState
  readonly writes: FriendWrites
  readonly client: QueryClient
}
let store: KeyValueStore

async function pass(ms: number): Promise<void> {
  await act(() => jest.advanceTimersByTimeAsync(ms))
}

async function open(chosen: string | null = null) {
  const Data = ({ children }: { readonly children: ReactNode }): ReactElement => (
    <DataProvider mode="live" makeSource={makeSource} store={store}>
      {children}
    </DataProvider>
  )
  const opened = await renderHook(
    ({ week }: { readonly week: string | null }): Shown => ({
      list: useFriends(),
      week: useFriendWeek('b', week),
      writes: useFriendWrites(),
      client: useQueryClient(),
    }),
    { wrapper: Data, initialProps: { week: chosen } },
  )
  await pass(SETTLED)
  return opened
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
  jest.clearAllMocks()
  store = createMemoryStore()
  calls.getFriends.mockImplementation(async () => good(LIST))
  calls.getFriendWeek.mockImplementation(async (_id, { week }) => good(weekOf(week)))
})
afterEach(async () => {
  await cleanup()
  jest.useRealTimers()
})

const names = (list: Friends | null) => ({
  friends: list?.friends.map(({ name }) => name),
  incoming: list?.incoming.map(({ name }) => name),
})

describe('the list', () => {
  it('has the friends with their time, and keeps them when a refresh fails', async () => {
    const { result } = await open()
    expect(result.current.list).toMatchObject({
      status: 'ready',
      list: LIST,
      stale: null,
      refreshing: false,
      use24h: false,
    })
    calls.getFriends.mockImplementation(async () => bad({ kind: 'offline' }))
    await act(async () => result.current.list.refresh())
    expect(result.current.list.refreshing).toBe(true)
    await pass(SETTLED)
    expect(result.current.list).toMatchObject({
      status: 'ready',
      list: LIST,
      stale: 'offline',
      refreshing: false,
    })
  })

  it('is loading, and then an error, only while there is none', async () => {
    let answer: (value: ApiResult<Friends>) => void = () => undefined
    calls.getFriends.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const { result } = await open()
    expect(result.current.list).toMatchObject({ status: 'loading', list: null })
    await act(async () => answer(bad({ kind: 'refused' })))
    await pass(1)
    expect(result.current.list).toMatchObject({ status: 'error', list: null, stale: 'failed' })
  })

  it('puts neither the list nor a week on the phone', async () => {
    const written = jest.spyOn(store, 'setItem')
    await open()
    await pass(LONG)
    expect(written.mock.calls.filter(([key]) => /friend/i.test(key))).toEqual([])
    expect(JSON.stringify(written.mock.calls)).not.toContain('Bo Lake')
  })
})

describe('a week', () => {
  it("asks for this week in the phone's zone, or for the one chosen, and holds both", async () => {
    const { result, rerender } = await open()
    expect(calls.getFriendWeek).toHaveBeenCalledWith('b', { week: '2027-01-03', timeZone: 'UTC' })
    expect(result.current.week).toMatchObject({
      status: 'ready',
      weekStart: '2027-01-03',
      thisWeek: '2027-01-03',
      person: BO,
    })
    await rerender({ week: '2027-01-10' })
    await pass(SETTLED)
    expect(result.current.week.week).toEqual(weekOf('2027-01-10'))
    await pass(LONG)
    calls.getFriendWeek.mockImplementation(async () => bad({ kind: 'offline' }))
    await rerender({ week: '2027-01-03' })
    await pass(SETTLED)
    expect(result.current.week).toMatchObject({
      status: 'ready',
      week: weekOf('2027-01-03'),
      stale: 'offline',
    })
  })

  it('knows the friend from another week when neither the list nor this week loads', async () => {
    calls.getFriends.mockImplementation(async () => bad({ kind: 'offline' }))
    const { result, rerender } = await open()
    calls.getFriendWeek.mockImplementation(async () => bad({ kind: 'offline' }))
    await rerender({ week: '2027-01-10' })
    await pass(SETTLED)
    expect(result.current.week).toMatchObject({ status: 'error', week: null, person: BO })
  })

  it('knows the friend from the list, and nobody without either', async () => {
    calls.getFriendWeek.mockImplementation(async () => bad({ kind: 'offline' }))
    const { result, unmount } = await open()
    expect(result.current.week.person).toMatchObject(BO)
    await unmount()
    calls.getFriends.mockImplementation(async () => bad({ kind: 'offline' }))
    const again = await open()
    expect(again.result.current.week.person).toBeNull()
  })

  it('that is not to be seen any more takes all the weeks along and loads the list again', async () => {
    const { result, rerender } = await open()
    await rerender({ week: '2027-01-10' })
    await pass(SETTLED)
    calls.getFriends.mockClear()
    calls.getFriendWeek.mockImplementation(async () => bad(GONE))
    await act(async () => result.current.week.refresh())
    await pass(SETTLED)
    expect(result.current.week).toMatchObject({ status: 'gone', week: null, refreshing: false })
    expect(result.current.client.getQueriesData({ queryKey: ['friend-week'] })).toEqual([
      [['friend-week', 'live', 'b', '2027-01-10'], undefined],
    ])
    expect(calls.getFriends).toHaveBeenCalledTimes(1)
    // It stays that way while the screen is open.
    calls.getFriendWeek.mockImplementation(() => new Promise(() => undefined))
    await act(async () => result.current.week.refresh())
    expect(result.current.week.status).toBe('gone')
  })
})

describe('an answer to a request', () => {
  it.each([
    ['accept', 'acceptFriendRequest', { friends: ['Bo Lake', 'Cy Moss'], incoming: [] }],
    ['decline', 'declineFriendRequest', { friends: ['Bo Lake'], incoming: [] }],
  ] as const)('%s changes what is loaded, and loads it again', async (act_, call, after) => {
    const { result } = await open()
    calls.getFriends.mockClear()
    calls.getFriends.mockImplementation(() => new Promise(() => undefined))
    calls[call].mockImplementation(async () => good({ outcome: 'unchanged' }) as never)
    let said: unknown
    await act(async () => void (said = await result.current.writes[act_]('c')))
    await pass(1)
    expect(said).toBe('done')
    expect(calls[call]).toHaveBeenCalledWith('c')
    expect(names(result.current.list.list)).toEqual(after)
    expect(calls.getFriends).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['accept', 'acceptFriendRequest', 'gone'],
    ['decline', 'declineFriendRequest', 'gone'],
  ] as const)('%s of one that is gone takes it away, and is "%s"', async (act_, call, expected) => {
    const { result } = await open()
    calls.getFriends.mockImplementation(() => new Promise(() => undefined))
    calls[call].mockImplementation(async () => bad(GONE))
    let said: unknown
    await act(async () => void (said = await result.current.writes[act_]('c')))
    await pass(1)
    expect(said).toBe(expected)
    expect(names(result.current.list.list)).toEqual({ friends: ['Bo Lake'], incoming: [] })
  })

  it.each([
    [{ kind: 'offline' }, 'offline'],
    [{ kind: 'server', status: 500 }, 'failed'],
  ] as const)(
    'that fails (%j) changes nothing shown, and loads the list again',
    async (error, r) => {
      const { result } = await open()
      calls.getFriends.mockClear()
      calls.acceptFriendRequest.mockImplementation(async () => bad(error))
      let said: unknown
      await act(async () => void (said = await result.current.writes.accept('c')))
      await pass(1)
      expect(said).toBe(r)
      expect(result.current.list.list).toEqual(LIST)
      expect(calls.getFriends).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    ['no network', { kind: 'offline' }, LIST.friends, 'done'],
    ['a server error', { kind: 'server', status: 500 }, LIST.friends, 'done'],
    ['no network, and they are friends', { kind: 'offline' }, [BO, CY], 'gone'],
    ['an answer that refused it', { kind: 'rate_limited', status: 429 }, LIST.friends, 'gone'],
  ] as const)(
    'to decline, sent again after %s and answered 404',
    async (_name, error, friends, expected) => {
      const { result } = await open()
      calls.declineFriendRequest.mockImplementation(async () => bad(error))
      await act(async () => void (await result.current.writes.decline('c')))
      await pass(1)
      calls.declineFriendRequest.mockImplementation(async () => bad(GONE))
      calls.getFriends.mockImplementation(async () => good({ ...LIST, friends, incoming: [] }))
      let said: unknown
      await act(async () => void (said = await result.current.writes.decline('c')))
      await pass(1)
      expect(said).toBe(expected)
      expect(names(result.current.list.list).incoming).toEqual([])
    },
  )

  it('to decline, sent again and answered 404, is not "done" when the list does not load', async () => {
    const { result } = await open()
    calls.declineFriendRequest.mockImplementation(async () => bad({ kind: 'offline' }))
    await act(async () => void (await result.current.writes.decline('c')))
    calls.declineFriendRequest.mockImplementation(async () => bad(GONE))
    calls.getFriends.mockImplementation(async () => bad({ kind: 'offline' }))
    let said: unknown
    await act(async () => {
      const sent = result.current.writes.decline('c')
      await jest.advanceTimersByTimeAsync(SETTLED)
      said = await sent
    })
    expect(said).toBe('gone')
  })

  it('to accept that got no answer does not make a 404 to decline "done"', async () => {
    const { result } = await open()
    calls.acceptFriendRequest.mockImplementation(async () => bad({ kind: 'offline' }))
    await act(async () => void (await result.current.writes.accept('c')))
    calls.declineFriendRequest.mockImplementation(async () => bad(GONE))
    let said: unknown
    await act(async () => void (said = await result.current.writes.decline('c')))
    expect(said).toBe('gone')
  })

  it('is not undone by a load that began before it', async () => {
    const { result } = await open()
    let late: (value: ApiResult<Friends>) => void = () => undefined
    calls.getFriends.mockImplementationOnce(() => new Promise((resolve) => (late = resolve)))
    await act(async () => result.current.list.refresh())
    calls.getFriends.mockImplementation(() => new Promise(() => undefined))
    calls.declineFriendRequest.mockImplementation(
      async () => good({ outcome: 'declined' }) as never,
    )
    await act(async () => void (await result.current.writes.decline('c')))
    await pass(1)
    await act(async () => late(good(LIST)))
    await pass(1)
    expect(names(result.current.list.list).incoming).toEqual([])
  })

  it('is not undone by a first load that began before it', async () => {
    let late: (value: ApiResult<Friends>) => void = () => undefined
    calls.getFriends.mockImplementationOnce(() => new Promise((resolve) => (late = resolve)))
    const { result } = await open()
    calls.getFriends.mockImplementation(async () => good({ ...LIST, friends: [] }))
    calls.removeFriend.mockImplementation(async () => good({ outcome: 'removed' }) as never)
    await act(async () => void (await result.current.writes.remove('b')))
    await pass(1)
    await act(async () => late(good(LIST)))
    await pass(1)
    expect(names(result.current.list.list).friends).toEqual([])
  })

  it('works with no list loaded', async () => {
    calls.getFriends.mockImplementation(async () => bad({ kind: 'offline' }))
    const { result } = await open()
    calls.declineFriendRequest.mockImplementation(async () => bad(GONE))
    let said: unknown
    await act(async () => void (said = await result.current.writes.decline('c')))
    await pass(1)
    expect(said).toBe('gone')
    expect(result.current.list.list).toBeNull()
  })
})

/** Another week is asked for and not answered yet. */
async function openLoadingWeek() {
  const opened = await open()
  let answer: (value: ApiResult<FriendWeek>) => void = () => undefined
  calls.getFriendWeek.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
  await opened.rerender({ week: '2027-01-10' })
  await pass(1)
  return { ...opened, late: () => act(async () => answer(good(weekOf('2027-01-10')))) }
}

const heldWeeks = (client: QueryClient): unknown[] =>
  client.getQueriesData({ queryKey: ['friend-week'] }).map(([, data]) => data)

it('a week that was on its way when the friend was removed is not put back', async () => {
  const { result, late } = await openLoadingWeek()
  calls.getFriends.mockImplementation(() => new Promise(() => undefined))
  calls.removeFriend.mockImplementation(async () => good({ outcome: 'removed' }) as never)
  await act(async () => void (await result.current.writes.remove('b')))
  await pass(1)
  await late()
  await pass(SETTLED)
  expect(result.current.week).toMatchObject({ status: 'gone', week: null })
  expect(heldWeeks(result.current.client)).toEqual([undefined])
})

describe('a fresh list without a friend', () => {
  const without = async (): Promise<ApiResult<Friends>> => good({ ...LIST, friends: [] })

  it("takes that friend's weeks along", async () => {
    const { result, rerender } = await open()
    await rerender({ week: '2027-01-10' })
    await pass(SETTLED)
    calls.getFriends.mockImplementation(without)
    await act(async () => result.current.list.refresh())
    await pass(SETTLED)
    expect(result.current.week).toMatchObject({ status: 'gone', week: null })
    expect(heldWeeks(result.current.client)).toEqual([undefined])
  })

  it('takes a week along that was still on its way', async () => {
    const { result, late } = await openLoadingWeek()
    calls.getFriends.mockImplementation(without)
    await act(async () => result.current.list.refresh())
    await pass(SETTLED)
    await late()
    await pass(1)
    expect(result.current.week).toMatchObject({ status: 'gone', week: null })
    expect(heldWeeks(result.current.client)).toEqual([undefined])
  })

  it('takes a week along when there was no list before', async () => {
    calls.getFriends.mockImplementation(async () => bad({ kind: 'offline' }))
    const { result } = await open()
    calls.getFriends.mockImplementation(without)
    await act(async () => result.current.list.refresh())
    await pass(SETTLED)
    expect(result.current.week).toMatchObject({ status: 'gone', week: null })
  })

  it('takes nothing of someone who was not in the list before either', async () => {
    calls.getFriends.mockImplementation(without)
    calls.getFriendWeek.mockImplementation(() => new Promise(() => undefined))
    const { result } = await open()
    await act(async () => result.current.list.refresh())
    await pass(SETTLED)
    expect(result.current.week.status).toBe('loading')
  })
})

it.each([
  ['an answer', good({ outcome: 'removed' })],
  ['a 404: it was done before', bad(GONE)],
])('removing a friend takes the weeks along, after %s', async (_name, answer) => {
  const { result, rerender } = await open()
  await rerender({ week: '2027-01-10' })
  await pass(SETTLED)
  calls.getFriends.mockImplementation(() => new Promise(() => undefined))
  calls.removeFriend.mockImplementation(async () => answer as never)
  calls.getFriendWeek.mockClear()
  let said: unknown
  await act(async () => void (said = await result.current.writes.remove('b')))
  await pass(1)
  await pass(SETTLED)
  expect(said).toBe('done')
  expect(names(result.current.list.list).friends).toEqual([])
  expect(result.current.week).toMatchObject({ status: 'gone', week: null })
  expect(calls.getFriendWeek).not.toHaveBeenCalled()
  const weeks = result.current.client.getQueriesData({ queryKey: ['friend-week'] })
  expect(weeks.map(([, data]) => data)).toEqual([undefined])
})
