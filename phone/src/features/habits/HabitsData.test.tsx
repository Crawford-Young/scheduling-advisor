/** The Habits tab over the real provider and `useWeek`, with a source that can be made to fail. */
import { act, render, screen } from '@testing-library/react-native'

import { DataProvider } from '@/data/DataProvider'
import type { ApiResult, CybondSource } from '@/data/source'
import { createDemoSource } from '@/demo/demo-source'
import type { Habits } from '@/pure/types'
import { createMemoryStore } from '@/storage/key-value'
import { createWeekCache } from '@/storage/week-cache'

import { HabitsTab } from './HabitsTab'

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))

afterEach(() => jest.useRealTimers())

it('keeps the habits on screen and on the phone when a refresh of them fails', async () => {
  jest.useFakeTimers({ now: Date.parse('2027-01-05T18:00:00.000Z') })
  const demo = createDemoSource()
  let failing = false
  const source: CybondSource = {
    ...demo,
    getSchedule: (query) => demo.getSchedule(query),
    getProfile: () => demo.getProfile(),
    getHabits: async (query): Promise<ApiResult<Habits>> =>
      failing ? { ok: false, error: { kind: 'server' } } : demo.getHabits(query),
  }
  const store = createMemoryStore()
  await render(
    <DataProvider mode="demo" makeSource={() => source} store={store}>
      <HabitsTab />
    </DataProvider>,
  )
  await act(() => jest.advanceTimersByTimeAsync(2_000))
  expect(screen.getByLabelText(/^Read a chapter: /)).toBeOnTheScreen()
  const before = (await createWeekCache(store, 'demo').read())!

  failing = true
  await act(() => jest.advanceTimersByTimeAsync(60_000))
  const control = screen.getByTestId('habits-scroll').props.refreshControl as {
    readonly props: { readonly onRefresh: () => void }
  }
  await act(() => control.props.onRefresh())
  await act(() => jest.advanceTimersByTimeAsync(2_000))

  expect(screen.getByLabelText(/^Read a chapter: /)).toBeOnTheScreen()
  expect(screen.getByText(/^Could not refresh\. Loaded at /)).toBeOnTheScreen()
  expect(screen.getByRole('button', { name: 'Try again' })).toBeOnTheScreen()
  const after = (await createWeekCache(store, 'demo').read())!
  expect(after.habits).toEqual(before.habits)
  expect(after.habitsSavedAt).toBe(before.habitsSavedAt)
  expect(Date.parse(after.savedAt)).toBeGreaterThan(Date.parse(after.habitsSavedAt!))
})
