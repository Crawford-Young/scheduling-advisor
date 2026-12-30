import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native'
import type { ReactElement } from 'react'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { DataProvider } from '@/data/DataProvider'
import type { CybondSource } from '@/data/source'
import { describeStays, PHONE, PROFILE } from '@/data/testing-stays'
import { createDemoSource } from '@/demo/demo-source'
import type { Habits } from '@/pure/types'
import { createMemoryStore } from '@/storage/key-value'
import { createWeekCache } from '@/storage/week-cache'

import { HabitsTab } from './HabitsTab'

const NOW = Date.parse('2027-01-05T12:00:00.000Z')
const HABITS: Habits = {
  timeZone: 'UTC',
  weekStart: '2027-01-03',
  weekEnd: '2027-01-09',
  habits: [
    {
      id: 'plants',
      title: 'Water the plants',
      pattern: 'Every day',
      weeklyTarget: 3,
      completedThisWeek: 2,
      nextStartAt: null,
    },
  ],
}
const WEEK = { timeZone: 'UTC', from: '2027-01-02', to: '2027-01-09', events: [], truncated: false }
const LAST_WEEK = { ...WEEK, from: '2026-12-26', to: '2027-01-02' }
const base = {
  screen: <HabitsTab />,
  savedAtMs: NOW - 600_000,
  nowMs: NOW,
  stays: [/^Water the plants: 2 of 3 this week/],
  freshWhen: ['only the week fails', 'only the profile fails'],
}

describeStays({ ...base, name: 'Habits', saved: { week: WEEK, profile: PROFILE, habits: HABITS } })
describeStays({
  ...base,
  name: 'Habits without a week',
  saved: { profile: PROFILE, habits: HABITS },
})
describeStays({
  ...base,
  name: 'Habits with only the week before',
  saved: { week: LAST_WEEK, profile: PROFILE, habits: HABITS },
})

it('still has the kept habits and profile when first opened minutes into being offline', async () => {
  jest.useFakeTimers({ now: NOW })
  const store = createMemoryStore()
  const cache = createWeekCache(store, 'live')
  const habits = {
    ...HABITS,
    habits: [{ ...HABITS.habits[0]!, nextStartAt: '2027-01-05T18:00:00.000Z' }],
  }
  const profile = {
    name: 'Sam',
    timeZone: 'UTC',
    massUnit: 'kg',
    distanceUnit: 'km',
    use24h: true,
  } as const
  await cache.save('habits', habits, NOW - 600_000)
  await cache.save('profile', profile, NOW - 600_000)
  const offline = async () => ({ ok: false, error: { kind: 'offline' } }) as const
  const source: CybondSource = {
    ...createDemoSource(),
    getSchedule: offline,
    getProfile: offline,
    getHabits: offline,
  }
  const app = (tab: ReactElement | null): ReactElement => (
    <SafeAreaProvider initialMetrics={PHONE}>
      <DataProvider mode="live" makeSource={() => source} store={store}>
        {tab}
      </DataProvider>
    </SafeAreaProvider>
  )
  const view = await render(app(null))
  await act(() => jest.advanceTimersByTimeAsync(360_000))

  await view.rerender(app(<HabitsTab />))
  await act(() => jest.advanceTimersByTimeAsync(3_000))

  // 18:00 is how the kept profile has it; this phone would say 6:00 PM.
  expect(screen.getByLabelText(/^Water the plants: 2 of 3 this week.*18:00/)).toBeOnTheScreen()
  await cleanup()
  jest.useRealTimers()
})

it('shows the loading shape, the failure and then the habits, with no word of the week', async () => {
  jest.useFakeTimers({ now: NOW })
  const demo = createDemoSource()
  let works = false
  const source: CybondSource = {
    ...demo,
    getSchedule: async () => ({ ok: false, error: { kind: 'refused' } }),
    getHabits: async (query) =>
      works ? demo.getHabits(query) : { ok: false, error: { kind: 'server' } },
  }
  await render(
    <SafeAreaProvider initialMetrics={PHONE}>
      <DataProvider mode="live" makeSource={() => source} store={createMemoryStore()}>
        <HabitsTab />
      </DataProvider>
    </SafeAreaProvider>,
  )
  expect(screen.getByLabelText('Loading your habits')).toBeOnTheScreen()
  await act(() => jest.advanceTimersByTimeAsync(3_000))
  expect(screen.getByText('Your habits did not load.')).toBeOnTheScreen()

  works = true
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }))
  await act(() => jest.advanceTimersByTimeAsync(1_000))
  expect(screen.getByLabelText(/^Read a chapter: /)).toBeOnTheScreen()
  expect(screen.queryByText(/Loaded (at|on) /)).toBeNull()
  await cleanup()
  jest.useRealTimers()
})
