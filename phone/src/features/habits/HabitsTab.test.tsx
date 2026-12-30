import { fireEvent, render, screen } from '@testing-library/react-native'
import { useSession } from '@/data/session-store'
import { useWeek } from '@/data/useWeek'
import type { WeekState } from '@/data/week-state'
import { at, makeHabits, makeWeek } from '@/features/today/testing'
import { HabitsTab } from './HabitsTab'

jest.mock('@/data/useWeek', () => ({ useWeek: jest.fn() }))
jest.mock('@/data/DataProvider', () => ({
  useData: () => ({
    today: '2027-01-05',
    nowMs: Date.parse('2027-01-05T16:52:00.000Z'),
    timeZone: 'UTC',
  }),
}))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))

const HABITS = makeHabits({ id: 'Water the plants', weeklyTarget: 5, completedThisWeek: 2 })

async function open(week: WeekState): Promise<void> {
  jest.mocked(useWeek).mockReturnValue(week)
  await render(<HabitsTab />)
}

beforeEach(() => useSession.setState({ mode: 'signed-out' }))

it('shows the habits of the loaded week', async () => {
  await open(makeWeek({ habits: HABITS }))

  expect(screen.getByText('Water the plants')).toBeOnTheScreen()
  expect(screen.getByText('2 of 5 done this week.')).toBeOnTheScreen()
  expect(screen.queryByText(/Loaded at/)).toBeNull()
})

it('marks the demo', async () => {
  useSession.setState({ mode: 'demo' })

  await open(makeWeek({ habits: HABITS }))

  expect(screen.getByText('Demo')).toBeOnTheScreen()
})

it('says why old habits are old, and when they were loaded', async () => {
  await open(
    makeWeek({
      habits: HABITS,
      habitsError: 'offline',
      habitsLoadedAtMs: Date.parse(at('09:15')),
    }),
  )

  expect(screen.getByText('Offline. Loaded at 9:15 AM.')).toBeOnTheScreen()
})

it('waits for habits that are still on their way', async () => {
  await open(makeWeek())

  expect(screen.getByLabelText('Loading your habits')).toBeOnTheScreen()
})

it.each([
  ['offline', "You're offline and your habits aren't saved yet."],
  ['failed', 'Your habits did not load.'],
] as const)('loads again when a kept week has no habits (%s)', async (habitsError, text) => {
  const week = makeWeek({ habitsError })
  await open(week)

  expect(screen.getByText(text)).toBeOnTheScreen()
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }))
  expect(week.refresh).toHaveBeenCalledTimes(1)
})

it('waits for the first load', async () => {
  await open({ status: 'loading' })
  const control = screen.getByTestId('habits-scroll').props.refreshControl as {
    readonly props: { readonly onRefresh: () => void }
  }
  control.props.onRefresh()

  expect(screen.getByLabelText('Loading your habits')).toBeOnTheScreen()
})

it('offers to try again when the week failed', async () => {
  const retry = jest.fn()
  await open({ status: 'error', reason: 'failed', retry })

  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }))
  expect(retry).toHaveBeenCalledTimes(1)
})

it.each(['offline', 'offline-week'] as const)('says it is offline (%s)', async (reason) => {
  await open({ status: 'error', reason, retry: jest.fn() })

  expect(screen.getByText("You're offline and your habits aren't saved yet.")).toBeOnTheScreen()
})

it('hands on the clock setting and a running refresh', async () => {
  const habits = {
    ...HABITS,
    habits: [{ ...HABITS.habits[0]!, nextStartAt: at('18:00') }],
  }
  await open(makeWeek({ habits, use24h: true, refreshing: true }))

  expect(screen.getByText('Next: today at 18:00')).toBeOnTheScreen()
  const control = screen.getByTestId('habits-scroll').props.refreshControl as {
    readonly props: { readonly refreshing: boolean }
  }
  expect(control.props.refreshing).toBe(true)
})

it('loads on a pull when the week failed', async () => {
  const retry = jest.fn()
  await open({ status: 'error', reason: 'failed', retry })
  const control = screen.getByTestId('habits-scroll').props.refreshControl as {
    readonly props: { readonly onRefresh: () => void }
  }

  control.props.onRefresh()

  expect(retry).toHaveBeenCalledTimes(1)
})

it('shows habits of an earlier week, in its words, when this week is not there', async () => {
  await open({
    status: 'error',
    reason: 'offline-week',
    retry: jest.fn(),
    keptHabits: {
      habits: { ...HABITS, weekStart: '2026-12-27', weekEnd: '2027-01-02' },
      habitsError: 'offline',
      habitsLoadedAtMs: Date.parse(at('09:15', '2027-01-01')),
      use24h: false,
    },
  })

  expect(screen.getByText('2 of 5 done the week of Sunday, Dec 27.')).toBeOnTheScreen()
  expect(screen.getByText('2 of 5 that week')).toBeOnTheScreen()
  expect(screen.getByText('Offline. Loaded on Friday, Jan 1 at 9:15 AM.')).toBeOnTheScreen()
})

it('shows habits of an earlier week instead of waiting for ever', async () => {
  await open(makeWeek({ habits: { ...HABITS, weekStart: '2026-12-27', weekEnd: '2027-01-02' } }))

  expect(screen.queryByLabelText('Loading your habits')).toBeNull()
  expect(screen.getByText('2 of 5 that week')).toBeOnTheScreen()
})
