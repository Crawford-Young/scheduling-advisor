import { QueryClientProvider, type Query, type QueryClient } from '@tanstack/react-query'
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'

import type { CheckInQueue } from '@/features/check-in-queue/check-in-queue'
import { localDateOf, todayIn, weekStartOf } from '@/pure/days'
import { createAsyncStorageStore, type KeyValueStore } from '@/storage/key-value'
import { createWeekCache, type CacheMode, type KeptAnswers } from '@/storage/week-cache'

import { createCheckInSync, type CheckInSync } from './check-in-sync'
import { readClock, useClock, type Clock } from './clock'
import { keepLoaded } from './keep-loaded'
import { removeOldRuns } from './old-runs'
import { createQueryClient, habitsKey, profileKey, weekKey } from './queries'
import type { CybondSource } from './source'

export interface Data extends Clock {
  readonly mode: CacheMode
  readonly source: CybondSource
  /** YYYY-MM-DD in `timeZone`. */
  readonly today: string
  readonly store: KeyValueStore
  /** What is kept on the phone has been read, so loading may start. */
  readonly ready: boolean
  /** The way to the queue of check-ins. Null in the demo, which has none. */
  readonly checkIns: CheckInSync | null
}

export interface DataProviderProps {
  /** One for the provider's whole life: another mode takes a new provider (`key={mode}`). */
  readonly mode: CacheMode
  /** Called again when the day or the zone changes. */
  readonly makeSource: (options: { readonly timeZone: string }) => CybondSource
  readonly store?: KeyValueStore
  /** The sign-in's own, for the provider's whole life. */
  readonly queue?: CheckInQueue
  readonly children: ReactNode
}

const DataContext = createContext<Data | null>(null)
const phoneStore = createAsyncStorageStore()

/** Hands what is kept to the queries, as old as it is, unless something newer is there already. */
function seed(client: QueryClient, mode: CacheMode, { week, profile, habits }: KeptAnswers): void {
  const { nowMs, timeZone } = readClock()

  function hold(queryKey: readonly string[], data: object, loadedAtMs: number, zone: string): void {
    client.setQueryData<object>(queryKey, (held) => (held === undefined ? data : undefined), {
      updatedAt: loadedAtMs,
    })
    const isOfToday =
      loadedAtMs <= nowMs &&
      zone === timeZone &&
      localDateOf(loadedAtMs, timeZone) === todayIn(nowMs, timeZone)
    // However fresh, it was made for another day or place: show it, and load it again.
    if (!isOfToday) void client.invalidateQueries({ queryKey })
  }

  if (profile !== null) hold(profileKey(mode), profile.data, profile.loadedAtMs, timeZone)
  if (habits !== null) {
    const { data, loadedAtMs } = habits
    hold(habitsKey(mode), { ...data, kept: true }, loadedAtMs, data.timeZone)
  }
  if (week !== null) {
    const { data, loadedAtMs } = week
    const askedAtMs = data.askedAtMs ?? loadedAtMs
    const key = weekKey(mode, weekStartOf(data.to))
    const incomplete = data.incomplete ?? false
    hold(key, { ...data, askedAtMs, incomplete, kept: true }, loadedAtMs, data.timeZone)
  }
}

/** Where the screens of one mode get their data, and what they loaded. All of it goes with it. */
export function DataProvider({
  mode,
  makeSource,
  store = phoneStore,
  queue,
  children,
}: DataProviderProps): ReactElement {
  const { nowMs, timeZone } = useClock()
  const today = todayIn(nowMs, timeZone)
  const [client] = useState(createQueryClient)
  const [ready, setReady] = useState(false)
  const [checkIns] = useState(() => (queue === undefined ? null : createCheckInSync(queue, client)))

  const [made, setMade] = useState(() => ({ source: makeSource({ timeZone }), today, timeZone }))
  if (made.today !== today || made.timeZone !== timeZone) {
    setMade({ source: makeSource({ timeZone }), today, timeZone })
  }
  const { source } = made

  // What the source before this one is still loading. Noted before the effects of the screens,
  // which may start a load of the new day at once.
  const outdated = useRef<readonly Query[]>([])
  useLayoutEffect(() => {
    outdated.current = client.getQueryCache().findAll({ fetchStatus: 'fetching' })
  }, [client, made])

  useEffect(() => {
    // Finds nothing on the first run, before anything is loaded.
    const ofThisMode = { predicate: ({ queryKey }: Query) => queryKey[1] === mode }
    // Invalidating alone would leave a first load running. `silent` hands it to the new one.
    void client.cancelQueries(
      { predicate: (query) => outdated.current.includes(query) },
      { silent: true },
    )
    // What the screens just started is of the new source already.
    void client.invalidateQueries(ofThisMode, { cancelRefetch: false })
  }, [client, mode, made])

  useEffect(() => {
    const cache = createWeekCache(store, mode)
    const stop = keepLoaded(client, cache, mode)
    void cache.read().then((kept) => {
      seed(client, mode, kept)
      setReady(true)
    })
    return stop
  }, [client, mode, store])

  useEffect(() => checkIns?.start(), [checkIns])

  useEffect(() => removeOldRuns(store, mode, queue), [store, mode, queue])

  const data = useMemo<Data>(
    () => ({ mode, source, nowMs, timeZone, today, store, ready, checkIns }),
    [mode, source, nowMs, timeZone, today, store, ready, checkIns],
  )

  return (
    <QueryClientProvider client={client}>
      <DataContext.Provider value={data}>{children}</DataContext.Provider>
    </QueryClientProvider>
  )
}

export function useData(): Data {
  const data = useContext(DataContext)
  if (data === null) throw new Error('useData needs a DataProvider around it')
  return data
}
