/**
 * Friends and a friend's week. They are other people's data: held in memory only, never written to
 * the phone, and gone with the sign-in.
 */
import {
  useQuery,
  useQueryClient,
  type FetchQueryOptions,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query'
import { useState } from 'react'

import { weekStartOf } from '@/pure/days'
import { withAccepted, withoutFriend, withoutRequest } from '@/pure/friends'
import type { Friend, Friends, FriendWeek } from '@/pure/types'
import type { CacheMode } from '@/storage/week-cache'

import { phoneUses24h } from './clock'
import { useData } from './DataProvider'
import { dataOf, LoadError, patchLoaded, reasonOf } from './queries'
import type { ApiFailure, ApiResult, CybondSource } from './source'
import { useProfile } from './useProfile'

export const friendsKey = (mode: CacheMode): readonly string[] => ['friends', mode]

/** Without a week: the start of the key of all of that friend's weeks. */
export const friendWeekKey = (
  mode: CacheMode,
  friendshipId: string,
  ...weekStart: readonly string[]
): readonly string[] => ['friend-week', mode, friendshipId, ...weekStart]

const GONE: ApiFailure = { kind: 'refused', status: 404, code: 'not_found' }

/** Takes all that is held of a friend's weeks; one on the screen turns into "not there". */
function dropWeeks(client: QueryClient, mode: CacheMode, friendshipId: string): void {
  const cache = client.getQueryCache()
  for (const query of cache.findAll({ queryKey: friendWeekKey(mode, friendshipId) })) {
    if (query.getObserversCount() === 0) cache.remove(query)
    else {
      const error = new LoadError(GONE)
      query.setState({ data: undefined, dataUpdatedAt: 0, error, status: 'error' })
    }
  }
}

interface Holder {
  readonly mode: CacheMode
  readonly source: CybondSource
}

function friendsQuery({ mode, source }: Holder): FetchQueryOptions<Friends> {
  return { queryKey: friendsKey(mode), queryFn: () => dataOf(source.getFriends()) }
}

function friendWeekQuery(
  { mode, source }: Holder,
  friendshipId: string,
  query: { readonly week: string; readonly timeZone: string },
): FetchQueryOptions<FriendWeek> {
  return {
    queryKey: friendWeekKey(mode, friendshipId, query.week),
    queryFn: async ({ client }) => {
      try {
        return await dataOf(source.getFriendWeek(friendshipId, query))
      } catch (error) {
        // One week that may not be seen says that none may.
        if (error instanceof LoadError && error.isGone) {
          dropWeeks(client, mode, friendshipId)
          void client.invalidateQueries({ queryKey: friendsKey(mode) })
        }
        throw error
      }
    },
  }
}

interface Loaded {
  /** When the data was loaded; read only with it. */
  readonly loadedAtMs: number
  /** Why the last load failed. */
  readonly stale: 'offline' | 'failed' | null
  /** A load asked for with `refresh` is running. */
  readonly refreshing: boolean
  /** Always loads, however fresh the data is. */
  readonly refresh: () => void
  readonly use24h: boolean
}

interface Loading {
  readonly dataUpdatedAt: number
  readonly error: Error | null
  readonly refetch: () => Promise<unknown>
}

function useLoaded({ dataUpdatedAt, error, refetch }: Loading): Loaded {
  const [refreshing, setRefreshing] = useState(false)
  const profile = useProfile()
  return {
    loadedAtMs: dataUpdatedAt,
    stale: error === null ? null : reasonOf(error),
    refreshing,
    refresh: () => {
      setRefreshing(true)
      void Promise.all([refetch(), profile.refetch()]).finally(() => setRefreshing(false))
    },
    use24h: profile.data?.use24h ?? phoneUses24h(),
  }
}

export interface FriendsState extends Loaded {
  /** `loading` and `error` only while there is no list at all: an old one is `ready`. */
  readonly status: 'loading' | 'error' | 'ready'
  readonly list: Friends | null
}

export function useFriends(): FriendsState {
  const data = useData()
  const query = useQuery({ ...friendsQuery(data), enabled: data.ready })
  const loaded = useLoaded(query)
  const list = query.data ?? null
  const missing = query.isError ? 'error' : 'loading'
  return { ...loaded, status: list === null ? missing : 'ready', list }
}

export interface FriendWeekState extends Loaded {
  /** `gone`: it can't be shown, now or later, whatever was loaded before. */
  readonly status: 'loading' | 'error' | 'ready' | 'gone'
  readonly week: FriendWeek | null
  /** Who it is, as soon as anything loaded says so. */
  readonly person: Friend | null
  /** YYYY-MM-DD: the Sunday of the week asked for, and of today's. */
  readonly weekStart: string
  readonly thisWeek: string
}

/** The week that starts on `chosen`, or today's: that one moves on with the day. */
export function useFriendWeek(friendshipId: string, chosen: string | null): FriendWeekState {
  const data = useData()
  const { timeZone, today, ready } = data
  const thisWeek = weekStartOf(today)
  const weekStart = chosen ?? thisWeek
  const query = useQuery({
    ...friendWeekQuery(data, friendshipId, { week: weekStart, timeZone }),
    enabled: ready,
  })
  // Watched, so that it loads again at once when this week turns out to be gone.
  const list = useQuery({ ...friendsQuery(data), enabled: ready })
  const loaded = useLoaded(query)

  const [wasGone, setWasGone] = useState(false)
  const isGone = wasGone || (query.error instanceof LoadError && query.error.isGone)
  if (isGone && !wasGone) setWasGone(true)

  const week = isGone ? null : (query.data ?? null)
  const missing = query.isError ? 'error' : 'loading'
  // Held, so that the name stays when another week does not load, or the friend is gone.
  const [known, setKnown] = useState<Friend | null>(null)
  const found =
    week?.friend ?? list.data?.friends.find((friend) => friend.friendshipId === friendshipId)
  if (found !== undefined && found !== known) setKnown(found)

  return {
    ...loaded,
    status: isGone ? 'gone' : week === null ? missing : 'ready',
    week,
    person: found ?? known,
    weekStart,
    thisWeek,
  }
}

/** `gone`: there is no such request any more. */
export type FriendWriteResult = 'done' | 'gone' | 'offline' | 'failed'

export interface FriendWrites {
  readonly accept: (friendshipId: string) => Promise<FriendWriteResult>
  readonly decline: (friendshipId: string) => Promise<FriendWriteResult>
  readonly remove: (friendshipId: string) => Promise<FriendWriteResult>
}

interface Write {
  readonly answer: ApiResult<unknown>
  readonly friendshipId: string
  readonly change: typeof withoutFriend
}

/** The writes send nothing twice by themselves. Each one sent again reads as done. */
export function useFriendWrites(): FriendWrites {
  const client = useQueryClient()
  const { mode, source } = useData()
  const queryKey: QueryKey = friendsKey(mode)

  /** Changes what is loaded, and loads it again: after a lost answer only that can tell. */
  async function show({ answer, friendshipId, change }: Write): Promise<FriendWriteResult> {
    const isGone = !answer.ok && answer.error.status === GONE.status
    if (answer.ok || isGone) {
      // A load that began before the write would bring back what it took away.
      await client.cancelQueries({ queryKey }, { silent: true })
      const query = client.getQueryCache().find({ queryKey })
      const list = client.getQueryData<Friends>(queryKey)
      if (query && list) patchLoaded(client, query, change(list, friendshipId))
    }
    void client.invalidateQueries({ queryKey })
    if (answer.ok) return 'done'
    if (isGone) return 'gone'
    return answer.error.kind === 'offline' ? 'offline' : 'failed'
  }

  /** Not being there is what was asked for. */
  const unlessGone = (result: FriendWriteResult): FriendWriteResult =>
    result === 'gone' ? 'done' : result

  return {
    accept: async (friendshipId) => {
      const answer = await source.acceptFriendRequest(friendshipId)
      return show({ answer, friendshipId, change: answer.ok ? withAccepted : withoutRequest })
    },
    decline: async (friendshipId) => {
      const answer = await source.declineFriendRequest(friendshipId)
      return unlessGone(await show({ answer, friendshipId, change: withoutRequest }))
    },
    remove: async (friendshipId) => {
      const answer = await source.removeFriend(friendshipId)
      const result = unlessGone(await show({ answer, friendshipId, change: withoutFriend }))
      if (result === 'done') dropWeeks(client, mode, friendshipId)
      return result
    },
  }
}
