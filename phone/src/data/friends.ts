/**
 * Friends and a friend's week. They are other people's data: held in memory only, never written to
 * the phone, and gone with the sign-in.
 */
import {
  skipToken,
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

/**
 * Takes all that is held of a friend's weeks; one on the screen turns into "not there". `asking` is
 * the week whose own load found that out: it ends by itself.
 */
async function dropWeeks(
  client: QueryClient,
  mode: CacheMode,
  friendshipId: string,
  asking?: string,
): Promise<void> {
  const queryKey = friendWeekKey(mode, friendshipId)
  // Before anything is taken: a late answer would put its week back.
  await client.cancelQueries(
    { queryKey, predicate: (query) => query.queryKey[3] !== asking },
    { silent: true },
  )
  const cache = client.getQueryCache()
  for (const query of cache.findAll({ queryKey })) {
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

/** Everyone who is held as a friend: in the list, or by a week that was loaded. */
function heldFriends(client: QueryClient, mode: CacheMode): readonly string[] {
  const listed = client.getQueryData<Friends>(friendsKey(mode))?.friends ?? []
  const weeks = client.getQueriesData<FriendWeek>({ queryKey: ['friend-week', mode] })
  const ofWeeks = weeks.flatMap(([, week]) => (week === undefined ? [] : [week.friend]))
  return [...new Set([...listed, ...ofWeeks].map(({ friendshipId }) => friendshipId))]
}

function friendsQuery({ mode, source }: Holder): FetchQueryOptions<Friends> {
  return {
    queryKey: friendsKey(mode),
    queryFn: async ({ client }) => {
      // Noted before the call: who became a friend while it ran may be missing from its answer.
      const held = heldFriends(client, mode)
      const list = await dataOf(source.getFriends())
      const still = new Set(list.friends.map(({ friendshipId }) => friendshipId))
      const lost = held.filter((friendshipId) => !still.has(friendshipId))
      await Promise.all(lost.map((friendshipId) => dropWeeks(client, mode, friendshipId)))
      return list
    },
  }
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
          await dropWeeks(client, mode, friendshipId, query.week)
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

export type Answer = 'accept' | 'decline'

/** An answer to a request that is on its way, or did not go through. */
export interface RequestSend {
  readonly answer: Answer
  /** Null while it runs. */
  readonly failure: 'offline' | 'failed' | null
  /** A decline of it got no answer, so it may have been done. */
  readonly mayBeDeclined: boolean
}

type Sends = Readonly<Record<string, RequestSend | undefined>>

const NO_SENDS: Sends = {}
/** Failures that leave open whether the server did it. */
const UNANSWERED: readonly ApiFailure['kind'][] = ['offline', 'server']

/** Held with the data, not by a screen: leaving one does not end what it sent. */
const requestSendsKey = (mode: CacheMode): readonly string[] => ['friend-sends', mode]

export function useRequestSend(friendshipId: string): RequestSend | null {
  const { mode } = useData()
  const { data } = useQuery<Sends>({
    queryKey: requestSendsKey(mode),
    queryFn: skipToken,
    initialData: NO_SENDS,
  })
  // There from the first render on: it has where to start.
  return data![friendshipId] ?? null
}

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

/** The writes send nothing twice by themselves. */
export function useFriendWrites(): FriendWrites {
  const client = useQueryClient()
  const data = useData()
  const { mode, source } = data
  const queryKey: QueryKey = friendsKey(mode)
  const sendsKey = requestSendsKey(mode)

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

  /** Whether a list loaded now has them among the friends. False when none loads. */
  async function isNoFriend(friendshipId: string): Promise<boolean> {
    try {
      const list = await client.fetchQuery({ ...friendsQuery(data), staleTime: 0 })
      return !list.friends.some((friend) => friend.friendshipId === friendshipId)
    } catch {
      return false
    }
  }

  function hold(friendshipId: string, send: RequestSend | undefined): void {
    client.setQueryData<Sends>(sendsKey, (sends) => ({ ...sends, [friendshipId]: send }))
  }

  async function answerRequest(friendshipId: string, answer: Answer): Promise<FriendWriteResult> {
    const before = client.getQueryData<Sends>(sendsKey)?.[friendshipId]
    const mayBeDeclined = before?.mayBeDeclined ?? false
    hold(friendshipId, { answer, failure: null, mayBeDeclined })

    const isAccept = answer === 'accept'
    const sent = isAccept
      ? await source.acceptFriendRequest(friendshipId)
      : await source.declineFriendRequest(friendshipId)
    const change = isAccept && sent.ok ? withAccepted : withoutRequest
    let result = await show({ answer: sent, friendshipId, change })
    // The server declines open requests only, so "not there" is our own doing only after a send
    // that may have arrived, and not when it was accepted meanwhile.
    if (!isAccept && result === 'gone' && mayBeDeclined && (await isNoFriend(friendshipId))) {
      result = 'done'
    }

    if (result === 'done' || result === 'gone') hold(friendshipId, undefined)
    else {
      const isUnanswered = !sent.ok && UNANSWERED.includes(sent.error.kind)
      const declined = mayBeDeclined || (!isAccept && isUnanswered)
      hold(friendshipId, { answer, failure: result, mayBeDeclined: declined })
    }
    return result
  }

  return {
    accept: (friendshipId) => answerRequest(friendshipId, 'accept'),
    decline: (friendshipId) => answerRequest(friendshipId, 'decline'),
    remove: async (friendshipId) => {
      const answer = await source.removeFriend(friendshipId)
      const shown = await show({ answer, friendshipId, change: withoutFriend })
      // Not being there is what was asked for.
      const result = shown === 'gone' ? 'done' : shown
      if (result === 'done') await dropWeeks(client, mode, friendshipId)
      return result
    },
  }
}
