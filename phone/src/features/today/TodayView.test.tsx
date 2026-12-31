import { act, fireEvent, render, screen, userEvent } from '@testing-library/react-native'
import * as ReactNative from 'react-native'
import { router } from 'expo-router'
import { eventColor } from '@/theme/event-colors'
import { colors, rgb } from '@/theme/tokens'
import type { DayCheckIn } from '@/pure/types'
import { TodayView } from './TodayView'
import { at, makeEvent, makeHabits, makeWeek, type ReadyWeek } from './testing'

jest.mock('expo-router', () => ({ router: { navigate: jest.fn() } }))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))

const TOMORROW = '2027-01-06'

function answered(
  answer: DayCheckIn['answer'],
  time: string,
): Partial<ReturnType<typeof makeEvent>> {
  return { checkIn: { kind: 'day', answer, note: null, checkedInAt: at(time) } }
}

const STRETCH = makeEvent('stretch', at('07:00'), {
  title: 'Morning walk',
  status: 'completed',
  ...answered('did', '07:20'),
})
const STRENGTH = makeEvent('strength', at('17:30'), { title: 'Strength plan', hasPlan: true })
const READING = makeEvent('reading', at('21:00'), { title: 'Read ten pages' })
const ERRAND = makeEvent('errand', at('12:00'), {
  title: 'Grocery run',
  tracked: false,
  color: 'green',
})
const CALL = makeEvent('call', at('20:00'), {
  title: 'Call a friend',
  tracked: false,
  fixed: true,
  color: 'violet',
})

async function show(over: Partial<ReadyWeek> = {}): Promise<void> {
  await render(<TodayView week={makeWeek(over)} />)
}

const dayButton = (name: string | RegExp): ReturnType<typeof screen.getByRole> =>
  screen.getByRole('button', { name })

function setFontScale(fontScale: number): void {
  jest
    .spyOn(ReactNative.Dimensions, 'get')
    .mockReturnValue({ width: 390, height: 844, scale: 2, fontScale })
}

beforeEach(() => jest.clearAllMocks())
afterEach(() => jest.restoreAllMocks())

describe('the header and Cy', () => {
  it('names the day, short to the eye and in full to a screen reader', async () => {
    await show()

    expect(screen.getByRole('header', { name: 'Tuesday, January 5' })).toHaveTextContent(
      'Tuesday, Jan 5',
    )
  })

  it("says Cy's line for the day", async () => {
    await show({ events: [STRETCH, STRENGTH, READING] })

    expect(
      screen.getByText('One down, two to go. Next is Strength plan at 5:30 PM.'),
    ).toBeOnTheScreen()
  })

  it('says it alone when nothing at all is planned', async () => {
    await show({ events: [makeEvent('other', at('09:00', TOMORROW))] })

    expect(screen.getByText('Nothing planned today.')).toBeOnTheScreen()
    expect(screen.queryByText('Rest of the day')).toBeNull()
  })

  it('says so of another day in its own words', async () => {
    await show()

    await userEvent.press(dayButton('Wednesday, January 6'))

    expect(screen.getByText('Nothing planned on this day.')).toBeOnTheScreen()
  })

  it('still counts habits on a day with other events only', async () => {
    await show({ events: [ERRAND] })

    expect(screen.getByText('No habits today.')).toBeOnTheScreen()
    expect(screen.getByText('Grocery run')).toBeOnTheScreen()
  })
})

describe('the path', () => {
  it('reads each step as one text, in time order', async () => {
    await show({
      events: [READING, STRENGTH, STRETCH],
      habits: makeHabits(
        { id: 'stretch', weeklyTarget: 5, completedThisWeek: 2 },
        { id: 'strength', weeklyTarget: 3, completedThisWeek: 1 },
      ),
    })

    expect(
      screen
        .getAllByLabelText(/^(Morning|Strength|Read)/)
        .map((step) => step.props.accessibilityLabel as string),
    ).toEqual([
      'Morning walk, done at 7:20 AM, 2 of 5 this week',
      'Strength plan, next, 5:30 PM, 1 of 3 this week',
      'Read ten pages, 9:00 PM, 30 min',
    ])
  })

  it('shows the week as bars, filled up to the count', async () => {
    await show({
      events: [STRENGTH],
      habits: makeHabits({ id: 'strength', weeklyTarget: 3, completedThisWeek: 1 }),
    })

    const fills = screen
      .getAllByTestId('week-bar', { includeHiddenElements: true })
      .map(
        (bar) =>
          (ReactNative.StyleSheet.flatten(bar.props.style as object) as { backgroundColor: string })
            .backgroundColor,
      )
    expect(fills).toHaveLength(3)
    expect(new Set(fills.slice(1)).size).toBe(1)
    expect(fills[0]).not.toBe(fills[1])
    expect(screen.getByText('1 of 3 this week')).toBeOnTheScreen()
  })

  it('leaves the counts out when the habits are of an earlier week, and says nothing of them', async () => {
    const habits = makeHabits({ id: 'strength', weeklyTarget: 3, completedThisWeek: 1 })
    await show({
      events: [makeEvent('strength', at('17:30'))],
      habits: { ...habits, weekStart: '2026-12-27', weekEnd: '2027-01-02' },
      olderHabits: { loadedAtMs: Date.parse(at('11:50', '2027-01-01')), failed: true },
    })

    expect(screen.queryByText(/this week/)).toBeNull()
    expect(screen.queryByText(/^Habit counts/)).toBeNull()
    expect(screen.queryByText('Try again')).toBeNull()
  })

  describe('with counts older than the week', () => {
    const older = {
      events: [makeEvent('strength', at('17:30'))],
      habits: makeHabits({ id: 'strength', weeklyTarget: 3, completedThisWeek: 1 }),
      olderHabits: { loadedAtMs: Date.parse(at('11:50')), failed: false },
    }

    it('keeps them, and says when they were loaded', async () => {
      await show(older)
      expect(screen.getByText('1 of 3 this week')).toBeOnTheScreen()
      expect(screen.getByText('Habit counts loaded at 11:50 AM.')).toBeOnTheScreen()
      expect(screen.queryByText('Try again')).toBeNull()
    })

    it('says the day when that was not today', async () => {
      const loadedAtMs = Date.parse(at('11:50', '2027-01-04'))
      await show({ ...older, olderHabits: { loadedAtMs, failed: false } })
      expect(
        screen.getByText('Habit counts loaded on Monday, Jan 4 at 11:50 AM.'),
      ).toBeOnTheScreen()
    })

    it('offers to try again after a failure', async () => {
      const refresh = jest.fn()
      await show({ ...older, olderHabits: { ...older.olderHabits, failed: true }, refresh })
      await fireEvent.press(screen.getByRole('button', { name: 'Try again' }))
      expect(refresh).toHaveBeenCalledTimes(1)
    })

    it('gives older counts their own line under an old week, with one way to try again', async () => {
      await show({ ...older, olderHabits: { ...older.olderHabits, failed: true }, stale: 'failed' })
      expect(screen.getByText('Could not refresh. Loaded at 4:50 PM.')).toBeOnTheScreen()
      expect(screen.getByText('Habit counts loaded at 11:50 AM.')).toBeOnTheScreen()
      expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1)
    })

    it('offers to try again for the counts when the week is only offline', async () => {
      await show({
        ...older,
        olderHabits: { ...older.olderHabits, failed: true },
        stale: 'offline',
      })
      expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1)
    })

    it('leaves it at the one line when the counts are as new as the week', async () => {
      const loadedAtMs = Date.parse(at('16:50'))
      await show({ ...older, olderHabits: { loadedAtMs, failed: true }, stale: 'failed' })
      expect(screen.getByText('1 of 3 this week')).toBeOnTheScreen()
      expect(screen.getAllByText(/loaded (at|on) /i)).toHaveLength(1)
      expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1)
    })

    it('says nothing of counts that are not on screen', async () => {
      await show({ ...older, events: [] })
      expect(screen.queryByText(/^Habit counts/)).toBeNull()
    })
  })

  it('leaves the bars out for a large target', async () => {
    await show({
      events: [STRENGTH],
      habits: makeHabits({ id: 'strength', weeklyTarget: 12, completedThisWeek: 4 }),
    })

    expect(screen.queryAllByTestId('week-bar', { includeHiddenElements: true })).toEqual([])
    expect(screen.getByText('4 of 12 this week')).toBeOnTheScreen()
  })

  it('opens the session of a next step with a plan', async () => {
    await show({ events: [STRETCH, STRENGTH, READING] })

    const open = screen.getByRole('button', { name: 'Open session, Strength plan' })
    expect(open).toHaveTextContent('Open session')
    await userEvent.press(open)

    expect(router.navigate).toHaveBeenCalledWith(
      {
        pathname: '/session/[eventId]',
        params: { eventId: 'strength' },
      },
      { dangerouslySingular: true },
    )
  })

  it('offers a check-in for a next step without one', async () => {
    await show({ events: [READING] })

    await userEvent.press(screen.getByRole('button', { name: 'Check in, Read ten pages' }))

    expect(router.navigate).toHaveBeenCalledWith(
      {
        pathname: '/session/[eventId]',
        params: { eventId: 'reading' },
      },
      { dangerouslySingular: true },
    )
  })

  it('gives a missed step its button too, and nothing else', async () => {
    const missed = makeEvent('walk', at('08:00'), { title: 'Walk' })
    const skipped = makeEvent('piano', at('09:00'), {
      title: 'Piano',
      ...answered('didnt', '10:00'),
    })
    await show({ events: [STRETCH, missed, skipped, STRENGTH, READING, CALL] })

    const names = screen
      .getAllByRole('button', { name: /^(Open session|Check in)/ })
      .map((button) => button.props.accessibilityLabel as string)
    expect(names).toEqual(['Check in, Walk', 'Open session, Strength plan'])
    expect(screen.getByLabelText('Piano, not done')).toBeOnTheScreen()
  })

  it('offers a check-in for a step missed on an earlier day', async () => {
    await show({ events: [makeEvent('walk', at('08:00', '2027-01-04'), { title: 'Walk' })] })

    await userEvent.press(dayButton('Monday, January 4, has events'))

    expect(screen.getByRole('button', { name: 'Check in, Walk' })).toBeOnTheScreen()
  })

  it('gives its buttons a target of 44 or more', async () => {
    await show({ events: [STRENGTH] })

    expect(screen.getByRole('button', { name: /^Open session/ })).toHaveStyle({ minHeight: 44 })
  })

  it('draws the line between the measured rows, solid behind and dotted ahead', async () => {
    await show({ events: [STRETCH, STRENGTH, READING] })
    const lines = (): ReturnType<typeof screen.queryAllByTestId> =>
      screen.queryAllByTestId(/^path-line/, { includeHiddenElements: true })
    expect(lines()).toEqual([])

    for (const [index, id] of ['stretch', 'strength', 'reading'].entries()) {
      await fireEvent(screen.getByTestId(`step-${id}`), 'layout', {
        nativeEvent: { layout: { x: 0, y: index * 100, width: 358, height: 100 } },
      })
    }

    expect(lines().map((line) => line.props.testID as string)).toEqual([
      'path-line-solid',
      'path-line-dotted',
    ])
  })
})

describe('the path as a list', () => {
  it('is a list of items, each still read as its own one text', async () => {
    await show({ events: [STRETCH, STRENGTH] })

    expect(screen.getByTestId('habit-path').props.role).toBe('list')
    expect(screen.getByTestId('habit-path').props.accessible).toBeUndefined()
    for (const id of ['stretch', 'strength']) {
      expect(screen.getByTestId(`step-${id}`).props.role).toBe('listitem')
      expect(screen.getByTestId(`step-${id}`).props.accessible).toBeUndefined()
    }
    expect(screen.getByLabelText('Morning walk, done at 7:20 AM')).toBeOnTheScreen()
    expect(screen.getByRole('button', { name: 'Open session, Strength plan' })).toBeOnTheScreen()
  })
})

describe('said aloud on iOS', () => {
  const failed = { status: 'error', reason: 'failed', retry: jest.fn() } as const
  const announced = (): jest.SpyInstance =>
    jest
      .spyOn(ReactNative.AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined)

  it('says a notice once, when it appears', async () => {
    jest.replaceProperty(ReactNative.Platform, 'OS', 'ios')
    const say = announced()
    const week = makeWeek({ stale: 'offline', truncated: true })
    const { rerender } = await render(<TodayView week={week} />)
    await rerender(<TodayView week={{ ...week, nowMs: week.nowMs + 60_000 }} />)

    expect(say.mock.calls).toEqual([['Offline. Loaded at 4:50 PM.'], ['Some events are left out.']])
  })

  it('says why nothing loaded', async () => {
    jest.replaceProperty(ReactNative.Platform, 'OS', 'ios')
    const say = announced()
    await render(<TodayView week={failed} />)

    expect(say.mock.calls).toEqual([['Your day did not load.']])
  })

  it('leaves it to the live region on Android', async () => {
    jest.replaceProperty(ReactNative.Platform, 'OS', 'android')
    const say = announced()
    await show({ stale: 'offline' })
    await screen.unmount()
    await render(<TodayView week={failed} />)

    expect(say).not.toHaveBeenCalled()
    expect(screen.getByText('Your day did not load.').props.accessibilityLiveRegion).toBe('polite')
  })
})

describe('the rest of the day', () => {
  it('lists the other events with their times, and says which are fixed', async () => {
    await show({ events: [CALL, ERRAND, STRENGTH] })

    expect(screen.getByRole('header', { name: 'Rest of the day' })).toBeOnTheScreen()
    expect(screen.getByLabelText('Grocery run, 12:00 PM')).toBeOnTheScreen()
    expect(screen.getByLabelText('Call a friend, 8:00 PM, fixed')).toBeOnTheScreen()
  })

  it('gives each its own colour', async () => {
    await show({ events: [ERRAND, CALL] })

    const bars = screen.getAllByTestId('event-color', { includeHiddenElements: true })
    expect(bars).toHaveLength(2)
    expect(bars[0]).toHaveStyle({
      backgroundColor: eventColor({ color: 'green', colorHex: null }, 'light'),
    })
    expect(bars[1]).toHaveStyle({
      backgroundColor: eventColor({ color: 'violet', colorHex: null }, 'light'),
    })
  })

  it('draws the calendar colour over the named one, for the theme shown', async () => {
    jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue('dark')
    const event = { ...ERRAND, colorHex: '#000000' }
    await show({ events: [event] })

    expect(screen.getByTestId('event-color', { includeHiddenElements: true })).toHaveStyle({
      backgroundColor: eventColor(event, 'dark'),
    })
    expect(eventColor(event, 'dark')).not.toBe(eventColor(ERRAND, 'dark'))
  })

  it('puts the time over the title when the text is large', async () => {
    setFontScale(1)
    await show({ events: [ERRAND] })
    expect(screen.getByTestId('rest-text')).toHaveStyle({ flexDirection: 'row' })
    await screen.unmount()

    setFontScale(2)
    await show({ events: [ERRAND] })
    expect(screen.getByTestId('rest-text')).toHaveStyle({ flexDirection: 'column' })
  })
})

describe('the day strip', () => {
  it('has the seven days of the week, marks today and the days with events', async () => {
    await show({ events: [STRENGTH, makeEvent('other', at('09:00', TOMORROW))] })

    const days = screen.getAllByRole('button', { name: /, January \d+/ })
    expect(days.map((day) => day.props.accessibilityLabel as string)).toEqual([
      'Sunday, January 3',
      'Monday, January 4',
      'Tuesday, January 5, today, has events',
      'Wednesday, January 6, has events',
      'Thursday, January 7',
      'Friday, January 8',
      'Saturday, January 9',
    ])
    expect(days[2]).toBeSelected()
    for (const day of days.filter((other) => other !== days[2])) expect(day).not.toBeSelected()
    for (const day of days) expect(day).toHaveStyle({ minHeight: 44 })
  })

  it('shows the day that is pressed', async () => {
    await show({ events: [STRENGTH, makeEvent('swim', at('09:00', TOMORROW), { title: 'Swim' })] })

    await userEvent.press(dayButton(/^Wednesday/))

    expect(screen.getByRole('header', { name: 'Wednesday, January 6' })).toBeOnTheScreen()
    expect(dayButton(/^Wednesday/)).toBeSelected()
    expect(dayButton(/^Tuesday/)).not.toBeSelected()
    expect(screen.getByLabelText('Swim, 9:00 AM, 30 min')).toBeOnTheScreen()
    expect(screen.queryByText('Strength plan')).toBeNull()
    // A step of a later day is not to be opened yet.
    expect(screen.queryByRole('button', { name: /^Check in/ })).toBeNull()
  })

  it('goes back to today when the day changes', async () => {
    const { rerender } = await render(<TodayView week={makeWeek()} />)
    await userEvent.press(dayButton(/^Thursday/))

    await rerender(<TodayView week={makeWeek({ nowMs: Date.parse(at('16:53')) })} />)
    expect(screen.getByRole('header', { name: 'Thursday, January 7' })).toBeOnTheScreen()

    await rerender(
      <TodayView week={makeWeek({ today: TOMORROW, nowMs: Date.parse(at('00:01', TOMORROW)) })} />,
    )
    expect(screen.getByRole('header', { name: 'Wednesday, January 6' })).toBeOnTheScreen()
  })
})

describe('old and missing data', () => {
  it('says when an offline week was loaded', async () => {
    await show({ stale: 'offline', loadedAtMs: Date.parse(at('07:40')) })

    expect(screen.getByText('Offline. Loaded at 7:40 AM.')).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('names the day too when that was not today', async () => {
    await show({
      stale: 'offline',
      loadedAtMs: Date.parse(at('19:40', '2027-01-04')),
      use24h: true,
    })

    expect(screen.getByText('Offline. Loaded on Monday, Jan 4 at 19:40.')).toBeOnTheScreen()
  })

  it('says when a refresh failed, with a way to try again', async () => {
    const refresh = jest.fn()
    await show({ stale: 'failed', loadedAtMs: Date.parse(at('07:40')), refresh })

    expect(screen.getByText('Could not refresh. Loaded at 7:40 AM.')).toBeOnTheScreen()
    await userEvent.press(screen.getByRole('button', { name: 'Try again' }))

    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('says only when a week from the phone was loaded, while it loads', async () => {
    await show({ stale: 'kept', loadedAtMs: Date.parse(at('07:40')) })

    expect(screen.getByText('Loaded at 7:40 AM.')).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('says when events are left out', async () => {
    await show({ truncated: true })

    expect(screen.getByText('Some events are left out.')).toBeOnTheScreen()
  })

  it('says so when the days before the week did not load, and never that nothing is planned', async () => {
    const refresh = jest.fn()
    await show({ incomplete: true, refresh })

    expect(screen.getByText('Some events are left out.')).toBeOnTheScreen()
    expect(screen.queryByText(/Nothing planned/)).toBeNull()
    await userEvent.press(screen.getByRole('button', { name: 'Try again' }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it.each(['offline', 'kept', 'failed'] as const)(
    'adds no second way to try again when the week is stale, %s',
    async (stale) => {
      await show({ incomplete: true, stale })

      const buttons = screen.queryAllByRole('button', { name: 'Try again' })
      expect(buttons).toHaveLength(stale === 'failed' ? 1 : 0)
    },
  )

  it('has no such lines for a fresh, whole week', async () => {
    await show()

    expect(screen.queryByText(/Offline|refresh|left out/)).toBeNull()
  })

  it('refreshes on a pull and shows that it runs', async () => {
    const refresh = jest.fn()
    await show({ refresh, refreshing: true })

    const control = (
      screen.getByTestId('today-scroll').props as {
        refreshControl: { props: ReactNative.RefreshControlProps }
      }
    ).refreshControl.props
    expect(control.refreshing).toBe(true)
    await act(async () => control.onRefresh?.())

    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('without a week', () => {
  it('says that it loads', async () => {
    await render(<TodayView week={{ status: 'loading' }} />)

    expect(screen.getByRole('progressbar', { name: 'Loading your day' })).toBeOnTheScreen()
  })

  it.each([
    ['offline', "You're offline and nothing is saved yet."],
    ['failed', 'Your day did not load.'],
    ['offline-week', "You're offline. This week isn't loaded yet and needs a connection."],
  ] as const)('says why nothing loaded (%s), with a way to try again', async (reason, text) => {
    const retry = jest.fn()
    await render(<TodayView week={{ status: 'error', reason, retry }} />)

    expect(screen.getByRole('header', { name: 'Today' })).toBeOnTheScreen()
    expect(screen.getByText(text)).toBeOnTheScreen()
    await userEvent.press(screen.getByRole('button', { name: 'Try again' }))

    expect(retry).toHaveBeenCalledTimes(1)
  })
})

it.each(['light', 'dark'] as const)('uses the colours of the %s theme', async (scheme) => {
  jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue(scheme)

  await show({ events: [STRETCH, STRENGTH] })
  for (const id of ['stretch', 'strength']) {
    await fireEvent(screen.getByTestId(`step-${id}`), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 358, height: 100 } },
    })
  }

  expect(screen.getByTestId('node-strength', { includeHiddenElements: true })).toHaveStyle({
    borderColor: rgb(colors[scheme].accent),
    backgroundColor: rgb(colors[scheme]['accent-subtle']),
  })
})

describe('check-ins the server does not have', () => {
  const step = makeEvent('run', at('12:00'))
  const lunch = makeEvent('lunch', at('13:00'), { tracked: false })
  const week = makeWeek({ events: [step, lunch] })

  it('are marked on their events, also for a screen reader', async () => {
    await render(<TodayView week={week} waiting={new Set(['run', 'lunch'])} />)
    expect(screen.getAllByText('Waiting to be sent')).toHaveLength(2)
    expect(screen.getAllByLabelText(/, waiting to be sent$/)).toHaveLength(2)
  })

  it('have a line when something is wrong with them', async () => {
    await render(<TodayView week={week} problems={['Some are stuck.']} />)
    expect(screen.queryByText('Waiting to be sent')).toBeNull()
    expect(screen.getByText('Some are stuck.')).toBeOnTheScreen()
  })
})
