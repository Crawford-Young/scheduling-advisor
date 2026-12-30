import { QueryClientProvider, type Query, type QueryClient } from '@tanstack/react-query'
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'

import { localDateOf, todayIn, weekStartOf } from '@/pure/days'
import { createAsyncStorageStore, type KeyValueStore } from '@/storage/key-value'
import { createWeekCache, type CachedWeek, type CacheMode } from '@/storage/week-cache'

import { readClock, useClock, type Clock } from './clock'
import { createQueryClient, habitsKey, profileKey, weekKey } from './queries'
import type { CybondSource } from './source'

export interface Data extends Clock {
  readonly mode: CacheMode
  readonly source: CybondSource
  /** YYYY-MM-DD in `timeZone`. */
  readonly today: string
  readonly store: KeyValueStore
  /** The week kept on the phone has been read, so loading may start. */
  readonly ready: boolean
}

export interface DataProviderProps {
  /** One for the provider's whole life: another mode takes a new provider (`key={mode}`). */
  readonly mode: CacheMode
  /** Called again when the day or the zone changes. */
  readonly makeSource: (options: { readonly timeZone: string }) => CybondSource
  readonly store?: KeyValueStore
  readonly children: ReactNode
}

const DataContext = createContext<Data | null>(null)
const phoneStore = createAsyncStorageStore()

/** Hands the kept week to the queries, as old as it is. */
function seed(client: QueryClient, mode: CacheMode, cached: CachedWeek): void {
  const { week, profile, habits } = cached
  const { nowMs, timeZone } = readClock()
  const updatedAt = Date.parse(cached.savedAt)
  const habitsUpdatedAt = Date.parse(cached.habitsSavedAt ?? cached.savedAt)
  const keptKey = weekKey(mode, weekStartOf(week.to))
  // Stays for as long as the app runs, also when it is of a week no screen asks for.
  client.setQueryDefaults(keptKey, { gcTime: Infinity })
  const seeds: readonly (readonly [readonly string[], unknown, number])[] = [
    [keptKey, { ...week, askedAtMs: updatedAt, kept: true }, updatedAt],
    [profileKey(mode), profile, updatedAt],
    [habitsKey(mode), habits, habitsUpdatedAt],
  ]
  for (const [key, data, at] of seeds) {
    if (data !== null) client.setQueryData(key, data, { updatedAt: at })
  }
  const isOfToday =
    updatedAt <= nowMs &&
    week.timeZone === timeZone &&
    localDateOf(updatedAt, timeZone) === todayIn(nowMs, timeZone)
  // However fresh, it was made for another day or place: show it, and load it again.
  if (!isOfToday) void client.invalidateQueries()
}

/** Where the screens of one mode get their data, and what they loaded. All of it goes with it. */
export function DataProvider({
  mode,
  makeSource,
  store = phoneStore,
  children,
}: DataProviderProps): ReactElement {
  const { nowMs, timeZone } = useClock()
  const today = todayIn(nowMs, timeZone)
  const [client] = useState(createQueryClient)
  const [ready, setReady] = useState(false)

  const [made, setMade] = useState(() => ({ source: makeSource({ timeZone }), today, timeZone }))
  if (made.today !== today || made.timeZone !== timeZone) {
    setMade({ source: makeSource({ timeZone }), today, timeZone })
  }
  const { source } = made

  useEffect(() => {
    // Finds nothing on the first run, before anything is loaded.
    const ofThisMode = { predicate: ({ queryKey }: Query) => queryKey[1] === mode }
    // Invalidating alone would leave a first load running. `silent` hands it to the new one.
    void client.cancelQueries(ofThisMode, { silent: true })
    void client.invalidateQueries(ofThisMode)
  }, [client, mode, made])

  useEffect(() => {
    void createWeekCache(store, mode)
      .read()
      .then((cached) => {
        if (cached !== null) seed(client, mode, cached)
        setReady(true)
      })
  }, [client, mode, store])

  const data = useMemo<Data>(
    () => ({ mode, source, nowMs, timeZone, today, store, ready }),
    [mode, source, nowMs, timeZone, today, store, ready],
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
