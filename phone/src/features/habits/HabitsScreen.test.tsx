import { fireEvent, render, screen } from '@testing-library/react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import type { Habit } from '@/pure/types'
import { HabitsScreen } from './HabitsScreen'
import type { HabitsProps } from './types'

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
}

const PLANTS: Habit = {
  id: 'a',
  title: 'Water the plants',
  pattern: 'daily',
  weeklyTarget: 5,
  completedThisWeek: 2,
  nextStartAt: '2027-01-07T18:00:00.000Z',
}
const LETTER: Habit = {
  id: 'b',
  title: 'Write a letter',
  pattern: 'weekly',
  weeklyTarget: 1,
  completedThisWeek: 1,
  nextStartAt: null,
}

function week(habits: Habit[]): HabitsProps['habits'] {
  return { timeZone: 'UTC', weekStart: '2027-01-03', weekEnd: '2027-01-09', habits }
}

async function renderScreen(over: Partial<HabitsProps> = {}): Promise<HabitsProps> {
  const props: HabitsProps = {
    status: 'ready',
    habits: week([PLANTS, LETTER]),
    stale: null,
    loadedAtMs: Date.parse('2027-01-05T16:52:00.000Z'),
    retry: jest.fn(),
    refreshing: false,
    refresh: jest.fn(),
    today: '2027-01-05',
    timeZone: 'UTC',
    use24h: false,
    ...over,
  }
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <HabitsScreen {...props} />
    </SafeAreaProvider>,
  )
  return props
}

describe('HabitsScreen', () => {
  it('shows the line and a row per habit, each read as one sentence', async () => {
    await renderScreen()

    expect(screen.getByRole('header', { name: 'Habits' })).toBeOnTheScreen()
    expect(screen.getByText('3 of 6 done this week.')).toBeOnTheScreen()
    expect(
      screen.getByLabelText('Water the plants: 2 of 5 this week, next: Thursday at 6:00 PM.'),
    ).toBeOnTheScreen()
    expect(screen.getByText('Water the plants')).toBeOnTheScreen()
    expect(screen.getByText('Next: Thursday at 6:00 PM')).toBeOnTheScreen()
    expect(screen.getByText('Nothing planned next')).toBeOnTheScreen()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('draws bars, and a check only on the habit that met its target', async () => {
    await renderScreen()

    expect(screen.getAllByTestId('bar-filled', { includeHiddenElements: true })).toHaveLength(3)
    expect(screen.getAllByTestId('bar-empty', { includeHiddenElements: true })).toHaveLength(3)
    expect(screen.getAllByTestId('met', { includeHiddenElements: true })).toHaveLength(1)
    expect(screen.getAllByTestId('unmet', { includeHiddenElements: true })).toHaveLength(1)
  })

  it('draws no bars over a target of seven', async () => {
    await renderScreen({ habits: week([{ ...PLANTS, weeklyTarget: 8 }]) })

    expect(screen.queryByTestId('bar-filled', { includeHiddenElements: true })).toBeNull()
    expect(screen.getByText('2 of 8 this week')).toBeOnTheScreen()
  })

  it('says how to get a habit when there is none', async () => {
    await renderScreen({ habits: week([]) })

    expect(screen.getByText('No habits yet. Make one on the Cybond site.')).toBeOnTheScreen()
    expect(screen.queryByText(/done this week/)).toBeNull()
  })

  it('shows a skeleton while the first load runs', async () => {
    await renderScreen({ status: 'loading', habits: null, loadedAtMs: null })

    expect(screen.getByLabelText('Loading your habits')).toBeOnTheScreen()
    expect(screen.queryByText('Try again')).toBeNull()
  })

  it('offers to try again when nothing could be loaded', async () => {
    const props = await renderScreen({ status: 'error', habits: null, loadedAtMs: null })

    expect(screen.getByText("Your habits didn't load.")).toBeOnTheScreen()
    await fireEvent.press(screen.getByRole('button', { name: 'Try again' }))
    expect(props.retry).toHaveBeenCalledTimes(1)
  })

  it('says it is offline when nothing was loaded for that reason', async () => {
    await renderScreen({ status: 'error', habits: null, stale: 'offline', loadedAtMs: null })

    expect(screen.getByText("You're offline and your habits aren't saved yet.")).toBeOnTheScreen()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeOnTheScreen()
  })

  it.each([true, false])('marks the demo only when it is one (%s)', async (demo) => {
    await renderScreen({ demo })

    expect(screen.queryAllByText('Demo')).toHaveLength(demo ? 1 : 0)
  })

  it('says it is offline and when the list was loaded', async () => {
    await renderScreen({ stale: 'offline' })

    expect(screen.getByText('Offline. Showing what loaded at 4:52 PM.')).toBeOnTheScreen()
    expect(screen.getByText('Water the plants')).toBeOnTheScreen()
  })

  it('says an update failed and when the list was loaded', async () => {
    await renderScreen({ stale: 'failed' })

    expect(screen.getByText("Couldn't update. Showing what loaded at 4:52 PM.")).toBeOnTheScreen()
  })

  it('leaves the time out when it is not known', async () => {
    await renderScreen({ stale: 'offline', loadedAtMs: null })

    expect(screen.getByText('Offline. Showing what loaded before.')).toBeOnTheScreen()
  })

  it('refreshes on a pull', async () => {
    const props = await renderScreen({ refreshing: true })

    const control = screen.getByTestId('habits-scroll').props.refreshControl as {
      readonly props: { readonly refreshing: boolean; readonly onRefresh: () => void }
    }
    expect(control.props.refreshing).toBe(true)
    control.props.onRefresh()
    expect(props.refresh).toHaveBeenCalledTimes(1)
  })
})
