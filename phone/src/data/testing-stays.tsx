/**
 * For tests only. Holds one rule for any screen: what is already loaded stays on screen until newer
 * data replaces it. Knows no screen by name, only what it is given.
 */
import NetInfo, { type NetInfoChangeHandler } from '@react-native-community/netinfo'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native'
import type { ReactElement } from 'react'
import { AppState } from 'react-native'
import { SafeAreaProvider, type Metrics } from 'react-native-safe-area-context'

import type { Chat } from '@/pure/chat-types'
import type { Friends, FriendWeek, Habits, Profile } from '@/pure/types'
import { createMemoryStore } from '@/storage/key-value'
import { createWeekCache, type KeptWeek } from '@/storage/week-cache'

import { DataProvider } from './DataProvider'
import type { ApiResult, CybondSource } from './source'
import { createFakeCy, noCy } from './testing-cy'

const MINUTE_MS = 60_000
/** Longer than a load stays fresh, so every way back to the screen loads again. */
const AWAY_MS = 2 * MINUTE_MS
/** Looked at after each: at once, while a failed load waits, and after its second try. */
const LOOKS_MS: readonly number[] = [0, 10, 490, 500, 500, 1_000]
/** A phone with a notch, for the provider the screens measure with. */
export const PHONE: Metrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
}

/** The app is left or opened again. */
export async function appGoes(state: 'active' | 'background'): Promise<void> {
  await act(() => {
    for (const [, listener] of jest.mocked(AppState).addEventListener.mock.calls) listener(state)
  })
}

/** The network goes or comes back; null is a phone that doesn't know yet. */
export async function networkGoes(isConnected: boolean | null): Promise<void> {
  await act(() => {
    for (const [listener] of jest.mocked(NetInfo.addEventListener).mock.calls) {
      listener({ isConnected } as Parameters<NetInfoChangeHandler>[0])
    }
  })
}

/** For screens whose words don't depend on the person's settings. */
export const PROFILE: Profile = {
  name: 'Sam',
  timeZone: 'UTC',
  massUnit: 'kg',
  distanceUnit: 'km',
  use24h: false,
}

type Part = 'week' | 'profile' | 'habits' | FriendPart
/** Held in memory only: the phone never has them from before. */
type FriendPart = 'friends' | 'friendWeek'

const CALL_OF = {
  week: 'getSchedule',
  profile: 'getProfile',
  habits: 'getHabits',
  friends: 'getFriends',
  friendWeek: 'getFriendWeek',
} as const

/** What the calls to the source come to. */
interface Trouble {
  readonly name: string
  readonly answer: () => Promise<ApiResult<never>>
  /** The other parts load, and only this one comes to `answer`. */
  readonly only?: Part | 'chats'
  /** Everything loads once, and the app is closed and opened again before this begins. */
  readonly restarts?: boolean
  readonly offersToTryAgain: boolean
  /** A call that never ends is waited for, not made twice, unless a person asks. */
  readonly endsItsCalls: boolean
  /** The part that hangs isn't asked for again, so the calls of the others count as well. */
  readonly hangs?: boolean
}

const TROUBLES: readonly Trouble[] = [
  {
    name: 'nothing ever answers',
    answer: () => new Promise(() => undefined),
    offersToTryAgain: false,
    endsItsCalls: false,
  },
  {
    name: 'every load fails',
    answer: () => Promise.resolve({ ok: false, error: { kind: 'server' } }),
    offersToTryAgain: true,
    endsItsCalls: true,
  },
  {
    name: 'there is no network',
    answer: () => Promise.resolve({ ok: false, error: { kind: 'offline' } }),
    offersToTryAgain: false,
    endsItsCalls: true,
  },
  {
    name: 'only the week fails',
    answer: () => Promise.resolve({ ok: false, error: { kind: 'server' } }),
    only: 'week',
    offersToTryAgain: true,
    endsItsCalls: true,
  },
  {
    name: 'only the profile fails',
    answer: () => Promise.resolve({ ok: false, error: { kind: 'server' } }),
    only: 'profile',
    offersToTryAgain: true,
    endsItsCalls: true,
  },
  {
    name: 'only the habits fail',
    answer: () => Promise.resolve({ ok: false, error: { kind: 'server' } }),
    only: 'habits',
    offersToTryAgain: true,
    endsItsCalls: true,
  },
  {
    name: 'only the habits hang',
    answer: () => new Promise(() => undefined),
    only: 'habits',
    offersToTryAgain: false,
    endsItsCalls: true,
    hangs: true,
  },
  {
    name: 'the app restarts with no network',
    answer: () => Promise.resolve({ ok: false, error: { kind: 'offline' } }),
    restarts: true,
    offersToTryAgain: false,
    endsItsCalls: true,
  },
]

/** Only for screens that are given chats: no other asks for them. */
const CHAT_TROUBLES: readonly Trouble[] = [
  {
    name: 'only the chats fail',
    answer: () => Promise.resolve({ ok: false, error: { kind: 'server' } }),
    only: 'chats',
    offersToTryAgain: true,
    endsItsCalls: true,
  },
]

/** Only for screens that are given friends: no other asks for them. */
const FRIEND_TROUBLES: readonly Trouble[] = [
  {
    name: 'only the friends fail',
    answer: () => Promise.resolve({ ok: false, error: { kind: 'server' } }),
    only: 'friends',
    offersToTryAgain: true,
    endsItsCalls: true,
  },
  {
    name: "only a friend's week fails",
    answer: () => Promise.resolve({ ok: false, error: { kind: 'server' } }),
    only: 'friendWeek',
    offersToTryAgain: true,
    endsItsCalls: true,
  },
]

/** Chats and friends are held in memory only: the phone never has them from before. */
const isInMemory = ({ chats, friends, friendWeek }: StaysOptions['saved']): boolean =>
  chats !== undefined || friends !== undefined || friendWeek !== undefined

function troublesFor(saved: StaysOptions['saved']): readonly Trouble[] {
  if (!isInMemory(saved)) return TROUBLES
  // What is in memory only is gone after a restart, as it should be.
  return [
    ...TROUBLES.filter(({ restarts }) => restarts !== true),
    ...(saved.chats === undefined ? FRIEND_TROUBLES : CHAT_TROUBLES),
  ]
}

/** A source that answers with the saved data again, and refuses what there is none of. */
function answersWith({
  week,
  profile,
  habits,
  friends,
  friendWeek,
}: StaysOptions['saved']): Pick<CybondSource, (typeof CALL_OF)[Part]> {
  const give = <T,>(data: T | undefined): Promise<ApiResult<T>> =>
    Promise.resolve(
      data === undefined ? { ok: false, error: { kind: 'server' } } : { ok: true, data },
    )
  return {
    getSchedule: ({ from, to, timeZone = 'UTC' }) => {
      const events = (week?.events ?? []).filter(
        ({ localDate }) => localDate >= from && localDate <= to,
      )
      return Promise.resolve({ ok: true, data: { timeZone, from, to, events, truncated: false } })
    },
    getProfile: () => give(profile),
    getHabits: () => give(habits),
    getFriends: () => give(friends),
    getFriendWeek: () => give(friendWeek),
  }
}

export interface StaysOptions {
  /** What the tests are called after, such as "Habits". */
  readonly name: string
  readonly screen: ReactElement
  /**
   * What the phone holds from before. Leave out what it doesn't have. With `chats`, `friends` or
   * `friendWeek`, which it never keeps, everything loads once before the trouble begins.
   */
  readonly saved: {
    readonly week?: KeptWeek
    readonly profile?: Profile
    readonly habits?: Habits
    readonly chats?: readonly Chat[]
    readonly friends?: Friends
    readonly friendWeek?: FriendWeek
  }
  /** When that was loaded: at least a minute before `nowMs`. */
  readonly savedAtMs: number
  readonly nowMs: number
  /** Other things the phone holds, such as the view chosen last, by their key. */
  readonly settings?: Readonly<Record<string, string>>
  /** What must be there at every step, each as text or as a label. */
  readonly stays: readonly (string | RegExp)[]
  /**
   * The troubles under which all this screen shows still loads: it then owes no line about its age
   * and offers nothing to try again.
   */
  readonly freshWhen?: readonly string[]
}

interface PullControl {
  readonly props: { readonly onRefresh: () => void }
}

function pull(): void {
  const [scroll] = screen.container.queryAll((node) => node.props.refreshControl !== undefined)
  if (scroll === undefined) throw new Error('Nothing on this screen can be pulled to refresh')
  const control = scroll.props.refreshControl as PullControl
  control.props.onRefresh()
}

/** The words a screen says are missing, or a loading shape in their place. */
function wrongNow(stays: StaysOptions['stays'], isFresh: boolean): readonly string[] {
  const wrong = stays
    .filter((it) => screen.queryAllByText(it).length + screen.queryAllByLabelText(it).length === 0)
    .map((it) => `gone: ${String(it)}`)
  const shapes = [
    ...screen.queryAllByLabelText(/^Loading/),
    ...screen.queryAllByRole('progressbar'),
  ]
  if (shapes.length > 0) wrong.push('a loading shape')
  if (!isFresh && screen.queryAllByText(/loaded (at|on) /i).length === 0) {
    wrong.push('no line with its age')
  }
  return wrong
}

/** Registers one test for each way loading can go wrong. */
export function describeStays(options: StaysOptions): void {
  const { name, screen: element, saved, savedAtMs, nowMs, stays } = options
  const { settings = {}, freshWhen = [] } = options

  describe(`${name} keeps what is loaded`, () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: nowMs })
    })
    afterEach(async () => {
      await appGoes('active')
      await networkGoes(true)
      // Before the real clock is back: a timer left on that one keeps Jest from ending.
      await cleanup()
      jest.useRealTimers()
    })

    it.each(troublesFor(saved))('when $name', async (trouble) => {
      const { answer, only, restarts = false, hangs = false } = trouble
      const { offersToTryAgain, endsItsCalls } = trouble
      const isFresh = freshWhen.includes(trouble.name)
      const inMemory = isInMemory(saved)
      let hasFailed = false
      const ask = jest.fn(answer)
      const { getChats, getChat } = createFakeCy(...(saved.chats ?? [])).source
      const noChats = { ...noCy, getChats: ask, getChat: ask }
      const good = answersWith(saved)
      const loads = jest.fn()
      const loading: CybondSource = {
        getFriends: () => (loads(), good.getFriends()),
        acceptFriendRequest: ask,
        declineFriendRequest: ask,
        removeFriend: ask,
        getFriendWeek: (id, query) => (loads(), good.getFriendWeek(id, query)),
        getSchedule: (query) => (loads(), good.getSchedule(query)),
        getProfile: () => (loads(), good.getProfile()),
        getHabits: () => (loads(), good.getHabits()),
        getEvent: ask,
        saveCheckIn: ask,
        createEvent: ask,
        editEvent: ask,
        deleteEvent: ask,
        getSeriesDeletePreview: ask,
        cy: {
          ...noCy,
          getChats: () => (loads(), getChats()),
          getChat: (id) => (loads(), getChat(id)),
        },
      }
      const failing: CybondSource = {
        getFriends: ask,
        acceptFriendRequest: ask,
        declineFriendRequest: ask,
        removeFriend: ask,
        getFriendWeek: ask,
        getSchedule: ask,
        getProfile: ask,
        getHabits: ask,
        getEvent: ask,
        saveCheckIn: ask,
        createEvent: ask,
        editEvent: ask,
        deleteEvent: ask,
        getSeriesDeletePreview: ask,
        cy: noChats,
      }
      const source: CybondSource =
        only === undefined
          ? failing
          : only === 'chats'
            ? { ...loading, cy: noChats }
            : { ...loading, [CALL_OF[only]]: ask }
      const store = createMemoryStore()
      for (const [key, value] of Object.entries(settings)) await store.setItem(key, value)
      const cache = createWeekCache(store, 'live')
      for (const part of ['week', 'profile', 'habits'] as const) {
        if (saved[part] !== undefined) await cache.save(part, saved[part], savedAtMs)
      }

      async function look(step: string, isAsked: boolean): Promise<void> {
        for (const [index, ms] of LOOKS_MS.entries()) {
          await act(() => jest.advanceTimersByTimeAsync(ms))
          // Loaded since the app opened, it owes its age only once a newer load has failed.
          hasFailed ||= endsItsCalls && index === LOOKS_MS.length - 1
          const owesAge = !isFresh && (!inMemory || hasFailed)
          // The step is part of what is compared, so that a failure names it.
          expect({ step, ms, wrong: wrongNow(stays, !owesAge) }).toEqual({ step, ms, wrong: [] })
        }
        const asked = ask.mock.calls.length + (hangs || isFresh ? loads.mock.calls.length : 0) > 0
        expect({ step, asked }).toEqual({ step, asked: isAsked })
        ask.mockClear()
        loads.mockClear()
      }

      const open = (from: CybondSource): ReturnType<typeof render> =>
        render(
          <SafeAreaProvider initialMetrics={PHONE}>
            <DataProvider mode="live" makeSource={() => from} store={store}>
              {element}
            </DataProvider>
          </SafeAreaProvider>,
        )

      if (restarts) {
        await open(loading)
        await act(() => jest.advanceTimersByTimeAsync(AWAY_MS))
        await cleanup()
        await act(() => jest.advanceTimersByTimeAsync(AWAY_MS))
        ask.mockClear()
        loads.mockClear()
      }
      if (inMemory) {
        const switched = { ...loading }
        await open(switched)
        await act(() => jest.advanceTimersByTimeAsync(AWAY_MS))
        loads.mockClear()
        Object.assign(switched, source)
        await appGoes('background')
        await appGoes('active')
      } else await open(source)
      await look('at rest', true)

      await act(pull)
      await look('a pull to refresh', true)

      const again = screen.queryByRole('button', { name: 'Try again' })
      expect({ 'Try again': again !== null }).toEqual({
        'Try again': offersToTryAgain && !isFresh,
      })
      if (again !== null) {
        await fireEvent.press(again)
        await look('"Try again"', true)
      }

      await appGoes('background')
      await act(() => jest.advanceTimersByTimeAsync(AWAY_MS))
      await appGoes('active')
      await look('coming back to the app', endsItsCalls)

      await networkGoes(false)
      await look('losing the network', false)
      await networkGoes(true)
      await look('the network coming back', endsItsCalls)
    })
  })
}
