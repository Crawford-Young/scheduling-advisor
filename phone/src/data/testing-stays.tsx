/**
 * For tests only. Holds one rule for any screen: what is already loaded stays on screen until newer
 * data replaces it. Knows no screen by name, only what it is given.
 */
import NetInfo, { type NetInfoChangeHandler } from '@react-native-community/netinfo'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native'
import type { ReactElement } from 'react'
import { AppState } from 'react-native'
import { SafeAreaProvider, type Metrics } from 'react-native-safe-area-context'

import type { Habits, Profile } from '@/pure/types'
import { createMemoryStore } from '@/storage/key-value'
import { createWeekCache, type KeptWeek } from '@/storage/week-cache'

import { DataProvider } from './DataProvider'
import type { ApiResult, CybondSource } from './source'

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

/** What the calls to the source come to. */
interface Trouble {
  readonly name: string
  readonly answer: () => Promise<ApiResult<never>>
  /** The week and the profile load, and only the habits come to this. */
  readonly onlyHabits?: boolean
  readonly offersToTryAgain: boolean
  /** A call that never ends is waited for, not made twice, unless a person asks. */
  readonly endsItsCalls: boolean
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
    name: 'only the habits fail',
    answer: () => Promise.resolve({ ok: false, error: { kind: 'server' } }),
    onlyHabits: true,
    offersToTryAgain: true,
    endsItsCalls: true,
  },
]

/** A source that answers with the saved data again, without the habits. */
function answersWith({
  week,
  profile,
}: StaysOptions['saved']): Pick<CybondSource, 'getSchedule' | 'getProfile'> {
  return {
    getSchedule: ({ from, to, timeZone = 'UTC' }) => {
      const events = (week?.events ?? []).filter(
        ({ localDate }) => localDate >= from && localDate <= to,
      )
      return Promise.resolve({ ok: true, data: { timeZone, from, to, events, truncated: false } })
    },
    getProfile: () =>
      Promise.resolve(
        profile === undefined
          ? { ok: false, error: { kind: 'server' } }
          : { ok: true, data: profile },
      ),
  }
}

export interface StaysOptions {
  /** What the tests are called after, such as "Habits". */
  readonly name: string
  readonly screen: ReactElement
  /** What the phone holds from before. Leave out what it doesn't have. */
  readonly saved: {
    readonly week?: KeptWeek
    readonly profile?: Profile
    readonly habits?: Habits
  }
  /** When that was loaded: at least a minute before `nowMs`. */
  readonly savedAtMs: number
  readonly nowMs: number
  /** Other things the phone holds, such as the view chosen last, by their key. */
  readonly settings?: Readonly<Record<string, string>>
  /** Set to false for a screen that shows nothing of the habits. */
  readonly showsHabits?: boolean
  /** What must be there at every step, each as text or as a label. */
  readonly stays: readonly (string | RegExp)[]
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
function wrongNow(stays: StaysOptions['stays']): readonly string[] {
  const wrong = stays
    .filter((it) => screen.queryAllByText(it).length + screen.queryAllByLabelText(it).length === 0)
    .map((it) => `gone: ${String(it)}`)
  const shapes = [
    ...screen.queryAllByLabelText(/^Loading/),
    ...screen.queryAllByRole('progressbar'),
  ]
  if (shapes.length > 0) wrong.push('a loading shape')
  if (screen.queryAllByText(/loaded (at|on) /i).length === 0) wrong.push('no line with its age')
  return wrong
}

/** Registers one test for each way loading can go wrong. */
export function describeStays(options: StaysOptions): void {
  const { name, screen: element, saved, savedAtMs, nowMs, stays } = options
  const { settings = {}, showsHabits = true } = options
  const troubles = TROUBLES.filter(({ onlyHabits }) => showsHabits || onlyHabits !== true)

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

    it.each(troubles)('when $name', async (trouble) => {
      const { answer, onlyHabits = false, offersToTryAgain, endsItsCalls } = trouble
      const ask = jest.fn(answer)
      const source: CybondSource = {
        getSchedule: ask,
        getProfile: ask,
        getHabits: ask,
        getEvent: ask,
        saveCheckIn: ask,
        ...(onlyHabits ? answersWith(saved) : {}),
      }
      const store = createMemoryStore()
      for (const [key, value] of Object.entries(settings)) await store.setItem(key, value)
      const cache = createWeekCache(store, 'live')
      for (const part of ['week', 'profile', 'habits'] as const) {
        if (saved[part] !== undefined) await cache.save(part, saved[part], savedAtMs)
      }

      async function look(step: string, loads: boolean): Promise<void> {
        for (const ms of LOOKS_MS) {
          await act(() => jest.advanceTimersByTimeAsync(ms))
          // The step is part of what is compared, so that a failure names it.
          expect({ step, ms, wrong: wrongNow(stays) }).toEqual({ step, ms, wrong: [] })
        }
        expect({ step, asked: ask.mock.calls.length > 0 }).toEqual({ step, asked: loads })
        ask.mockClear()
      }

      await render(
        <SafeAreaProvider initialMetrics={PHONE}>
          <DataProvider mode="live" makeSource={() => source} store={store}>
            {element}
          </DataProvider>
        </SafeAreaProvider>,
      )
      await look('at rest', true)

      await act(pull)
      await look('a pull to refresh', true)

      const again = screen.queryByRole('button', { name: 'Try again' })
      expect({ 'Try again': again !== null }).toEqual({ 'Try again': offersToTryAgain })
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
