import { act, cleanup, render, screen } from '@testing-library/react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { DataProvider } from '@/data/DataProvider'
import type { CybondSource } from '@/data/source'
import { describeStays, PHONE, PROFILE } from '@/data/testing-stays'
import { createDemoSource } from '@/demo/demo-source'
import { createMemoryStore } from '@/storage/key-value'
import { createWeekCache } from '@/storage/week-cache'

import { at, makeEvent, makeHabits } from './testing'
import { TodayScreen } from './TodayScreen'

jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }))

const week = {
  timeZone: 'UTC',
  from: '2027-01-02',
  to: '2027-01-09',
  events: [
    makeEvent('plants', at('12:30'), { title: 'Water the plants' }),
    makeEvent('letter', at('13:30'), { title: 'Write a letter', tracked: false }),
  ],
  truncated: false,
}

describeStays({
  name: 'Today',
  screen: <TodayScreen />,
  saved: {
    week,
    profile: PROFILE,
    habits: makeHabits({ id: 'plants', weeklyTarget: 3, completedThisWeek: 2 }),
  },
  savedAtMs: Date.parse(at('11:50')),
  nowMs: Date.parse(at('12:00')),
  stays: [/Water the plants/, /Write a letter/, /2 of 3 this week/],
  freshWhen: ['only the profile fails'],
})

it('says how old the counts are when they are older than the week, and every load fails', async () => {
  jest.useFakeTimers({ now: Date.parse(at('12:00')) })
  const store = createMemoryStore()
  const cache = createWeekCache(store, 'live')
  await cache.save('week', week, Date.parse(at('11:59')))
  const habits = makeHabits({ id: 'plants', weeklyTarget: 3, completedThisWeek: 2 })
  await cache.save('habits', habits, Date.parse(at('11:59', '2027-01-03')))
  const fail = async () => ({ ok: false, error: { kind: 'server' } }) as const
  const source: CybondSource = {
    ...createDemoSource(),
    getSchedule: fail,
    getProfile: fail,
    getHabits: fail,
  }
  await render(
    <SafeAreaProvider initialMetrics={PHONE}>
      <DataProvider mode="live" makeSource={() => source} store={store}>
        <TodayScreen />
      </DataProvider>
    </SafeAreaProvider>,
  )
  await act(() => jest.advanceTimersByTimeAsync(3_000))

  expect(screen.getByText(/^Could not refresh\. Loaded at 11:59/)).toBeOnTheScreen()
  expect(screen.getByText(/^Habit counts loaded on Sunday, Jan 3 at 11:59/)).toBeOnTheScreen()
  await cleanup()
  jest.useRealTimers()
})
