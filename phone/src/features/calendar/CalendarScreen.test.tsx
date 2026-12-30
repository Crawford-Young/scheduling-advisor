import 'react-native-gesture-handler/jestSetup'
import { createRef, useState, type ReactElement } from 'react'
import { act, fireEvent, render, screen, userEvent, within } from '@testing-library/react-native'
import * as ReactNative from 'react-native'
import { eventColor } from '@/theme/event-colors'
import { CalendarScreen } from './CalendarScreen'
import { SIZES } from './sizes'
import { at, HABITS, makeEvent, makeProps, makeRange, TODAY, TOMORROW } from './testing'
import type { CalendarProps, CalendarRange } from './types'

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))

const POTTERY = makeEvent('Pottery class', at('17:30'), at('18:30'), { color: 'teal' })
const HAIRCUT = makeEvent('Haircut', at('13:30'), at('14:30'), {
  fixed: true,
  location: 'Mill Lane',
})
const LATE_SHOW = makeEvent('Late show', at('22:30'), at('00:30', TOMORROW))
const FAIR = makeEvent('Book fair', at('00:00'), at('23:59'), { allDay: true, color: 'amber' })
const EVENTS = [LATE_SHOW, POTTERY, FAIR, HAIRCUT]

const DAY_HOUR = SIZES.day.hour

const button = (name: string | RegExp): ReturnType<typeof screen.getByRole> =>
  screen.getByRole('button', { name })

const labels = (elements: ReturnType<typeof screen.getAllByRole>): string[] =>
  elements.map((element) => element.props.accessibilityLabel as string)

interface Shown extends CalendarProps {
  readonly update: (over: Partial<CalendarProps>) => Promise<void>
}

/** `range` is short for a loaded range with other fields. */
async function show(
  over: Partial<CalendarProps> = {},
  range: Partial<CalendarRange> = {},
): Promise<Shown> {
  const props = makeProps({ range: makeRange({ events: EVENTS, ...range }), ...over })
  const { rerender } = await render(<CalendarScreen {...props} />)
  return {
    ...props,
    update: async (next) => {
      await rerender(<CalendarScreen {...props} {...next} />)
    },
  }
}

/** Holds the view and the date, as the route does. */
function Held(props: CalendarProps): ReactElement {
  const [view, setView] = useState(props.view)
  const [date, setDate] = useState(props.date)
  return (
    <CalendarScreen
      {...props}
      view={view}
      onViewChange={setView}
      date={date}
      onDateChange={setDate}
    />
  )
}

function setWindow(size: { width?: number; fontScale?: number }): void {
  jest
    .spyOn(ReactNative.Dimensions, 'get')
    .mockReturnValue({ width: 390, height: 844, scale: 2, fontScale: 1, ...size })
}

/** The first render loads all of React Native, which takes a busy machine a while. */
const COLD_START_MS = 60_000

/** Jest's stand-in for ScrollView shares one `scrollTo` among all of them. */
let scrollTo: jest.Mock

beforeAll(async () => {
  const ref = createRef<ReactNative.ScrollViewInstance>()
  const { unmount } = await render(<ReactNative.ScrollView ref={ref} />)
  scrollTo = ref.current!.scrollTo as jest.Mock
  await unmount()
}, COLD_START_MS)
beforeEach(() => {
  jest.clearAllMocks()
  // Jest's own window has text at twice its size.
  setWindow({})
})
afterEach(() => jest.restoreAllMocks())

function lastPlace(): number | undefined {
  const calls = scrollTo.mock.calls as [{ y: number; animated: boolean }][]
  for (const [{ animated }] of calls) expect(animated).toBe(false)
  return calls.at(-1)?.[0].y
}

async function scrollGrid(y: number): Promise<void> {
  await fireEvent.scroll(screen.getByTestId('calendar-grid'), {
    nativeEvent: { contentOffset: { x: 0, y } },
  })
}

describe('the header', () => {
  it('names the month and offers no search', async () => {
    await show()

    expect(button('January 2027, choose a date')).toHaveTextContent('January')
    expect(screen.queryByRole('button', { name: /search/i })).toBeNull()
  })

  it('switches between the four views', async () => {
    const { onViewChange } = await show()

    const tabs = within(screen.getByTestId('calendar-views')).getAllByRole('radio')
    expect(tabs.map((tab) => tab.props.accessibilityLabel as string)).toEqual([
      'Day',
      '3 days',
      'Week',
      'Agenda',
    ])
    expect(screen.getByRole('radio', { name: 'Day' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Week' })).not.toBeChecked()
    for (const tab of tabs) expect(tab).toHaveStyle({ minHeight: 44 })

    await userEvent.press(screen.getByRole('radio', { name: '3 days' }))
    expect(onViewChange).toHaveBeenCalledWith('three-days')
  })

  it.each([
    ['day', 'day', '2027-01-04', '2027-01-06'],
    ['three-days', '3 days', '2027-01-02', '2027-01-08'],
    ['week', 'week', '2026-12-29', '2027-01-12'],
    ['agenda', '7 days', '2026-12-29', '2027-01-12'],
  ] as const)('goes back and on in %s, and says where', async (view, name, before, after) => {
    const say = jest.spyOn(ReactNative.AccessibilityInfo, 'announceForAccessibility')
    const { onDateChange } = await show({ view })

    await userEvent.press(button(`Previous ${name}`))
    expect(onDateChange).toHaveBeenLastCalledWith(before)
    await userEvent.press(button(`Next ${name}`))
    expect(onDateChange).toHaveBeenLastCalledWith(after)
    if (view === 'day') expect(say).toHaveBeenLastCalledWith('Wednesday, January 6')
    if (view === 'week') {
      expect(say).toHaveBeenLastCalledWith('Sunday, January 10 to Saturday, January 16')
    }
  })

  it('goes to today', async () => {
    const { onDateChange } = await show({ date: '2027-03-01' })
    await userEvent.press(button('Today'))
    expect(onDateChange).toHaveBeenCalledWith(TODAY)
  })
})

describe('a swipe', () => {
  /** Drives the pan by hand: down at 200, 300, then moved by dx, dy. */
  async function swipe(dx: number, dy: number, active = 1): Promise<boolean> {
    const area = screen.getByTestId('calendar-swipe')
    const touch = (moved: boolean, time: number): object => ({
      nativeEvent: { touches: Array.from({ length: active }, () => ({})) },
      touchHistory: {
        numberActiveTouches: active,
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: time,
        touchBank: [
          {
            touchActive: true,
            startPageX: 200,
            startPageY: 300,
            startTimeStamp: 1,
            previousPageX: 200,
            previousPageY: 300,
            previousTimeStamp: 1,
            currentPageX: 200 + (moved ? dx : 0),
            currentPageY: 300 + (moved ? dy : 0),
            currentTimeStamp: time,
          },
        ],
      },
    })
    const handlers = area.props as Record<string, (event: object) => unknown>
    handlers.onStartShouldSetResponderCapture!(touch(false, 1))
    const takes = handlers.onMoveShouldSetResponderCapture!(touch(true, 2)) as boolean
    if (takes) {
      await act(async () => {
        handlers.onResponderGrant!(touch(true, 3))
        handlers.onResponderMove!(touch(true, 4))
        handlers.onResponderRelease!(touch(true, 5))
      })
    }
    return takes
  }

  it('that starts on an event does not open it with the click that ends it', async () => {
    jest.useFakeTimers()
    try {
      const { onAddAt } = await show()
      const empty = screen.getByTestId('empty 2027-01-05', { includeHiddenElements: true })
      await swipe(-120, 0)
      await fireEvent.press(empty)
      expect(onAddAt).not.toHaveBeenCalled()
      await act(() => jest.advanceTimersByTimeAsync(1))
      await fireEvent.press(empty)
      expect(onAddAt).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it('to the left shows what comes next, to the right what was before', async () => {
    const { onDateChange } = await show({ view: 'week' })
    expect(await swipe(-120, 10)).toBe(true)
    expect(onDateChange).toHaveBeenLastCalledWith('2027-01-12')
    expect(await swipe(120, -10)).toBe(true)
    expect(onDateChange).toHaveBeenLastCalledWith('2026-12-29')
  })

  it('leaves scrolling and small moves alone', async () => {
    const { onDateChange } = await show()
    expect(await swipe(-30, 90)).toBe(false)
    expect(await swipe(-5, 0)).toBe(false)
    // Taken, but let go too early.
    expect(await swipe(-20, 0)).toBe(true)
    expect(onDateChange).not.toHaveBeenCalled()
  })

  it('is not taken over by the scrolling below it', async () => {
    await show()
    const handlers = screen.getByTestId('calendar-swipe').props as Record<
      string,
      (event: object) => unknown
    >
    expect(handlers.onResponderTerminationRequest!({})).toBe(false)
  })

  it('leaves two fingers alone', async () => {
    await show()
    expect(await swipe(-120, 0, 2)).toBe(false)
  })
})

describe('the days on top', () => {
  it('in Day is the week, with the chosen day and today marked', async () => {
    const { onDateChange, onViewChange } = await show({ date: TOMORROW })

    const days = within(screen.getByTestId('calendar-days')).getAllByRole('button')
    expect(labels(days)).toEqual([
      'Sunday, January 3',
      'Monday, January 4',
      'Tuesday, January 5, today',
      'Wednesday, January 6',
      'Thursday, January 7',
      'Friday, January 8',
      'Saturday, January 9',
    ])
    expect(days[3]).toBeSelected()
    expect(days[2]).not.toBeSelected()

    await userEvent.press(days[5]!)
    expect(onDateChange).toHaveBeenCalledWith('2027-01-08')
    expect(onViewChange).not.toHaveBeenCalled()
  })

  it.each(['week', 'three-days'] as const)('in %s opens a day', async (view) => {
    const { onDateChange, onViewChange } = await show({ view })

    const day = button('Thursday, January 7')
    expect(day).toHaveStyle({ minHeight: 44 })
    await userEvent.press(day)

    expect(onDateChange).toHaveBeenCalledWith('2027-01-07')
    expect(onViewChange).toHaveBeenCalledWith('day')
  })

  it('shortens the weekdays when they would touch', async () => {
    setWindow({ width: 320, fontScale: 2 })
    await show({ view: 'week' })
    expect(button('Tuesday, January 5, today')).toHaveTextContent('T5')
  })
})

describe('the hour grid', () => {
  const block = (name: string | RegExp): ReturnType<typeof screen.getByRole> => button(name)

  it('reads all-day events first, then the others by time', async () => {
    await show()
    const all = labels(screen.getAllByRole('button')).filter((label) => /January 5, /.test(label))
    expect(all).toEqual([
      'Tuesday, January 5, today',
      'Book fair, Tuesday, January 5, all day',
      'Haircut, Tuesday, January 5, 1:30 to 2:30 PM, Mill Lane, fixed',
      'Pottery class, Tuesday, January 5, 5:30 to 6:30 PM',
      'Late show, Tuesday, January 5, 10:30 PM to 12:30 AM',
    ])
  })

  it('stands an event at its time, in its colour', async () => {
    await show()
    const pottery = block(/^Pottery class/)
    expect(pottery).toHaveStyle({ top: 17.5 * DAY_HOUR, height: DAY_HOUR })
    expect(within(pottery).getByTestId('event-face')).toHaveStyle({
      backgroundColor: eventColor({ color: 'teal', colorHex: null }, 'light'),
    })
    expect(within(pottery).getByText('5:30 to 6:30 PM')).toBeOnTheScreen()
  })

  it('marks a fixed one with an edge and a pin', async () => {
    await show()
    const haircut = block(/^Haircut/)
    expect(within(haircut).getByTestId('event-edge')).toBeOnTheScreen()
    expect(within(haircut).getByTestId('event-pin')).toBeOnTheScreen()
    expect(within(haircut).getByText('1:30 PM, Mill Lane')).toBeOnTheScreen()
    expect(within(block(/^Pottery/)).queryByTestId('event-edge')).toBeNull()
  })

  it('writes on a light calendar colour in near black, its pin and edge too', async () => {
    jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue('dark')
    const event = { ...HAIRCUT, colorHex: '#f6bf26' }
    await show({}, { events: [event] })

    const haircut = block(/^Haircut/)
    expect(within(haircut).getByTestId('event-face')).toHaveStyle({
      backgroundColor: eventColor(event, 'dark'),
    })
    expect(within(haircut).getByText('Haircut')).toHaveStyle({ color: 'rgb(5, 5, 5)' })
    expect(within(haircut).getByTestId('event-edge')).toHaveStyle({
      backgroundColor: 'rgb(5, 5, 5)',
    })
  })

  it('shows on the next day what runs past midnight', async () => {
    const { onOpenEvent } = await show({ date: TOMORROW })
    const rest = block('Late show, Wednesday, January 6, until 12:30 AM')
    // Half an hour is less than a finger needs, and there is room below.
    expect(rest).toHaveStyle({ top: 0, height: 44 })
    await userEvent.press(rest)
    expect(onOpenEvent).toHaveBeenCalledWith(LATE_SHOW)
  })

  it('puts overlapping events beside each other', async () => {
    const swim = makeEvent('Swim', at('17:45'), at('18:15'))
    await show({}, { events: [POTTERY, swim] })
    expect(block(/^Pottery/)).toHaveStyle({ left: '0%', width: '50%' })
    expect(block(/^Swim/)).toHaveStyle({ left: '50%', width: '50%' })
  })

  it.each(['day', 'three-days', 'week'] as const)(
    'gives a short event 44 points in %s, and never a neighbour',
    async (view) => {
      const short = makeEvent('Short', at('10:00'), at('10:05'))
      const tight = makeEvent('Tight', at('13:00'), at('13:10'))
      const after = makeEvent('After', at('13:30'), at('15:00'))
      await show({ view }, { events: [short, tight, after] })
      const box = (name: RegExp): { top: number; height: number } =>
        ReactNative.StyleSheet.flatten(block(name).props.style as object) as {
          top: number
          height: number
        }
      expect(box(/^Short/).height).toBeCloseTo(44)
      expect(box(/^Tight/).top + box(/^Tight/).height).toBeLessThanOrEqual(box(/^After/).top)
    },
  )

  it('opens an event, all-day ones too', async () => {
    const { onOpenEvent } = await show()
    const fair = block(/^Book fair/)
    expect(fair).toHaveStyle({ minHeight: 44 })
    await userEvent.press(fair)
    expect(onOpenEvent).toHaveBeenLastCalledWith(FAIR)
    await userEvent.press(block(/^Pottery/))
    expect(onOpenEvent).toHaveBeenLastCalledWith(POTTERY)
  })

  it('hides the hours and the line at now from a screen reader', async () => {
    await show()
    expect(screen.queryByText('5 PM')).toBeNull()
    expect(screen.getByText('5 PM', { includeHiddenElements: true })).toBeOnTheScreen()
    expect(screen.queryByTestId('calendar-now')).toBeNull()
    expect(screen.getByTestId('calendar-now', { includeHiddenElements: true })).toHaveStyle({
      top: (16 + 52 / 60) * DAY_HOUR - 1,
    })
  })

  it('writes the hours of a 24-hour clock', async () => {
    await show({ use24h: true })
    expect(screen.getByText('17:00', { includeHiddenElements: true })).toBeOnTheScreen()
    expect(block('Pottery class, Tuesday, January 5, 17:30 to 18:30')).toBeOnTheScreen()
  })

  it('has the line at now on today only', async () => {
    const { update } = await show({ view: 'week' })
    expect(screen.getAllByTestId('calendar-now', { includeHiddenElements: true })).toHaveLength(1)
    await update({ view: 'week', date: '2027-02-01' })
    expect(screen.queryByTestId('calendar-now', { includeHiddenElements: true })).toBeNull()
  })

  it('makes room for larger hours', async () => {
    const hour = (): number =>
      (
        ReactNative.StyleSheet.flatten(
          screen.getByText('5 PM', { includeHiddenElements: true }).props.style as object,
        ) as { width: number }
      ).width
    const { unmount } = await render(<CalendarScreen {...makeProps()} />)
    const plain = hour()
    await unmount()
    setWindow({ fontScale: 2 })
    await render(<CalendarScreen {...makeProps()} />)
    expect(hour()).toBeGreaterThan(plain)
  })

  it('says when nothing is planned', async () => {
    await show({}, { events: [] })
    expect(screen.getByText('Nothing planned')).toBeOnTheScreen()
  })
})

describe('the place in the grid', () => {
  const ready = (events = EVENTS): CalendarRange => makeRange({ events })
  const NOW_PLACE = (15 + 52 / 60) * DAY_HOUR

  it('opens an hour before now', async () => {
    await show()
    expect(lastPlace()).toBeCloseTo(NOW_PLACE)
  })

  it('takes its place again once it is laid out', async () => {
    await show()
    scrollTo.mockClear()
    await fireEvent(screen.getByTestId('calendar-grid'), 'contentSizeChange', 390, 1400)
    expect(lastPlace()).toBeCloseTo(NOW_PLACE)
  })

  it('waits for the events of another day, and opens an hour before the first', async () => {
    const loading = makeRange({ status: 'loading' })
    const { update } = await show({ date: '2027-02-01', range: loading })
    await fireEvent(screen.getByTestId('calendar-grid'), 'contentSizeChange', 390, 1400)
    // Before there is a place to keep, scrolling counts for nothing.
    await scrollGrid(900)
    expect(scrollTo).not.toHaveBeenCalled()

    const run = makeEvent('Run', at('10:00', '2027-02-01'), null)
    await update({ date: '2027-02-01', range: ready([run]) })
    expect(lastPlace()).toBe(9 * DAY_HOUR)
  })

  it('stays when the date changes and events load', async () => {
    const { update } = await show()
    await scrollGrid(300)
    scrollTo.mockClear()
    await update({ date: '2027-02-01', range: makeRange({ status: 'loading' }) })
    await update({ date: '2027-02-01', range: ready() })
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('is the same hour in another view', async () => {
    const { update } = await show()
    await scrollGrid(6 * DAY_HOUR)
    await update({ view: 'agenda' })
    await update({ view: 'week' })
    await fireEvent(screen.getByTestId('calendar-grid'), 'contentSizeChange', 390, 1000)
    expect(lastPlace()).toBeCloseTo(6 * SIZES.week.hour)
  })

  it('goes back to now with Today, also when today is on show', async () => {
    await render(<Held {...makeProps({ range: ready() })} />)
    await scrollGrid(0)
    scrollTo.mockClear()
    await userEvent.press(button('Today'))
    expect(lastPlace()).toBeCloseTo(NOW_PLACE)
  })
})

describe('the month picker', () => {
  async function open(over: Partial<CalendarProps> = {}): Promise<Shown> {
    const shown = await show(over)
    await userEvent.press(button(/choose a date$/))
    return shown
  }

  it('opens from the month name and picks a day', async () => {
    const { onDateChange } = await open()
    expect(screen.getByRole('header', { name: 'January 2027' })).toBeOnTheScreen()
    const picker = within(screen.getByTestId('month-picker'))
    expect(picker.getByRole('button', { name: 'Tuesday, January 5, today' })).toBeSelected()

    await userEvent.press(button('Next month'))
    const day = button('Sunday, February 14')
    expect(day).toHaveStyle({ minHeight: 44 })
    await userEvent.press(day)

    expect(onDateChange).toHaveBeenCalledWith('2027-02-14')
    expect(screen.queryByRole('button', { name: 'Next month' })).toBeNull()
  })

  it('goes back over the turn of the year', async () => {
    await open()
    await userEvent.press(button('Previous month'))
    expect(screen.getByRole('header', { name: 'December 2026' })).toBeOnTheScreen()
  })

  it('closes without picking', async () => {
    const { onDateChange } = await open()
    await userEvent.press(button('Close'))
    expect(screen.queryByRole('button', { name: 'Next month' })).toBeNull()
    expect(onDateChange).not.toHaveBeenCalled()
  })

  it('closes by the back gesture of the phone', async () => {
    await open()
    await fireEvent(screen.getByTestId('month-picker'), 'requestClose')
    expect(screen.queryByTestId('month-picker')).toBeNull()
  })

  it('closes by a press beside it', async () => {
    await open()
    await userEvent.press(screen.getByTestId('month-backdrop', { includeHiddenElements: true }))
    expect(screen.queryByTestId('month-picker')).toBeNull()
  })
})

describe('the agenda', () => {
  it('draws a line above each day after the first', async () => {
    const events = [POTTERY, makeEvent('Swim', at('09:00', TOMORROW), null)]
    await show({ view: 'agenda' }, { events })

    const [first, second] = screen.getAllByRole('header')
    expect(first).not.toHaveStyle({ borderTopWidth: 1 })
    expect(second).toHaveStyle({ borderTopWidth: 1 })
  })

  const SKETCH = makeEvent('Sketching', at('19:15'), at('19:45'), {
    tracked: true,
    seriesId: 'sketching',
    color: 'orange',
  })
  const events = [
    SKETCH,
    HAIRCUT,
    makeEvent('Dance', at('18:00', TOMORROW), at('19:30', TOMORROW)),
    makeEvent('Picnic', at('12:00', '2027-01-09'), null),
  ]

  it('lists the days that have something', async () => {
    const { onOpenEvent } = await show({ view: 'agenda', habits: HABITS }, { events })

    expect(labels(screen.getAllByRole('header'))).toEqual([
      'Today, Tuesday, January 5',
      'Tomorrow, Wednesday, January 6',
      'Saturday, January 9',
    ])
    expect(screen.getByText('30 min, 1 of 3 this week')).toBeOnTheScreen()
    const haircut = button('Haircut, 1:30 PM, 1 hr, Mill Lane, fixed')
    expect(within(haircut).getByTestId('event-pin')).toBeOnTheScreen()

    const row = button(/^Sketching/)
    expect(row).toHaveStyle({ minHeight: 44 })
    expect(within(row).getByTestId('event-bar')).toHaveStyle({
      backgroundColor: eventColor({ color: 'orange', colorHex: null }, 'light'),
    })
    await userEvent.press(row)
    expect(onOpenEvent).toHaveBeenCalledWith(SKETCH)
  })

  it('says when nothing is planned', async () => {
    await show({ view: 'agenda' }, { events: [] })
    expect(screen.getByText('Nothing planned')).toBeOnTheScreen()
    expect(screen.queryByRole('header')).toBeNull()
  })

  it('draws only a part of a long list', async () => {
    const many = Array.from({ length: 400 }, (_, i) =>
      makeEvent(`Task ${i}`, at('17:00'), at('17:30')),
    )
    await show({ view: 'agenda' }, { events: many })
    const drawn = screen.getAllByRole('button', { name: /^Task/ }).length
    expect(drawn).toBeGreaterThan(5)
    expect(drawn).toBeLessThan(100)
  })

  it('puts the time above the title when text is large', async () => {
    const { update } = await show({ view: 'agenda' }, { events })
    expect(screen.getAllByTestId('agenda-row-text')[0]).toHaveStyle({ flexDirection: 'row' })
    setWindow({ fontScale: 2 })
    await update({ view: 'agenda', date: TOMORROW })
    expect(screen.getAllByTestId('agenda-row-text')[0]).toHaveStyle({ flexDirection: 'column' })
  })

  it('opens at the first event that is not over', async () => {
    const jump = jest
      .spyOn(ReactNative.SectionList.prototype, 'scrollToLocation')
      .mockImplementation(() => undefined)
    await show({ view: 'agenda' }, { events })
    const list = screen.getByTestId('calendar-agenda')
    await fireEvent(list, 'contentSizeChange', 390, 900)
    await fireEvent(list, 'contentSizeChange', 390, 1200)
    expect(jump).toHaveBeenCalledTimes(1)
    expect(jump).toHaveBeenCalledWith(
      expect.objectContaining({ sectionIndex: 0, itemIndex: 2, animated: false }),
    )
  })

  it('opens again with Today, also when today is on show', async () => {
    const jump = jest
      .spyOn(ReactNative.SectionList.prototype, 'scrollToLocation')
      .mockImplementation(() => undefined)
    await show({ view: 'agenda' }, { events })
    await fireEvent(screen.getByTestId('calendar-agenda'), 'contentSizeChange', 390, 900)

    await userEvent.press(button('Today'))
    await fireEvent(screen.getByTestId('calendar-agenda'), 'contentSizeChange', 390, 900)

    expect(jump).toHaveBeenCalledTimes(2)
  })

  it('opens at a picked date, also when today comes later in the list', async () => {
    const jump = jest.spyOn(ReactNative.SectionList.prototype, 'scrollToLocation')
    const earlier = makeEvent('Walk', at('09:00', '2027-01-04'), null)
    await show({ view: 'agenda', date: '2027-01-04' }, { events: [earlier, ...events] })
    await fireEvent(screen.getByTestId('calendar-agenda'), 'contentSizeChange', 390, 900)
    expect(jump).not.toHaveBeenCalled()
  })

  it('stays where it is when that row is not drawn yet', async () => {
    await show({ view: 'agenda' }, { events })
    const failed = { index: 40, highestMeasuredFrameIndex: 14, averageItemLength: 56 }
    await fireEvent(screen.getByTestId('calendar-agenda'), 'scrollToIndexFailed', failed)
    expect(button(/^Haircut/)).toBeOnTheScreen()
  })

  it('stays at the top when that is where it opens', async () => {
    const jump = jest.spyOn(ReactNative.SectionList.prototype, 'scrollToLocation')
    await show({ view: 'agenda', date: TOMORROW }, { events })
    await fireEvent(screen.getByTestId('calendar-agenda'), 'contentSizeChange', 390, 900)
    expect(jump).not.toHaveBeenCalled()
  })
})

describe('loading and trouble', () => {
  it.each(['day', 'agenda'] as const)('says that %s is loading', async (view) => {
    await show({ view }, { status: 'loading', events: [] })
    expect(screen.getByRole('progressbar', { name: 'Loading your calendar' })).toBeOnTheScreen()
    expect(screen.queryByText('Nothing planned')).toBeNull()
    expect(button('Next ' + (view === 'day' ? 'day' : '7 days'))).toBeOnTheScreen()
  })

  it('offers another try when loading failed', async () => {
    const { range } = await show({}, { status: 'error', events: [] })
    expect(screen.getByText('Your calendar did not load. Check your connection.')).toBeOnTheScreen()
    await userEvent.press(button('Try again'))
    expect(range.retry).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('radio', { name: 'Week' })).toBeOnTheScreen()
  })

  it('says that other days need a connection', async () => {
    await show({}, { status: 'error', events: [], stale: 'offline' })
    expect(
      screen.getByText("You're offline. These days need a connection to load."),
    ).toBeOnTheScreen()
    expect(button('Try again')).toBeOnTheScreen()
  })

  it.each([
    ['offline', 'failed', 'Some days need a connection.'],
    ['failed', 'failed', 'Some days did not load.'],
    [null, 'loading', 'Some days are loading.'],
    ['offline', 'loading', 'Some days are loading.'],
  ] as const)('says when some days are missing, %s, %s', async (stale, partial, line) => {
    await show({}, { stale, partial })
    expect(screen.getByText(line)).toBeOnTheScreen()
  })

  it('says it is offline and when the events were loaded', async () => {
    await show({}, { stale: 'offline', loadedAtMs: Date.parse(at('07:40')) })
    expect(screen.getByText('Offline. Loaded at 7:40 AM.')).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('says when what is shown was kept from before', async () => {
    await show({}, { stale: 'kept', loadedAtMs: Date.parse(at('07:40')) })
    expect(screen.getByText('Loaded at 7:40 AM.')).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('names the day of an older load', async () => {
    await show({}, { stale: 'offline', loadedAtMs: Date.parse(at('07:40', '2027-01-04')) })
    expect(screen.getByText('Offline. Loaded on Monday, Jan 4 at 7:40 AM.')).toBeOnTheScreen()
  })

  it('says when a refresh failed, with a way to try again', async () => {
    const { range } = await show({}, { stale: 'failed' })
    expect(screen.getByText('Could not refresh. Loaded at 4:50 PM.')).toBeOnTheScreen()
    await userEvent.press(button('Try again'))
    expect(range.refresh).toHaveBeenCalledTimes(1)
  })

  it('says when events are left out', async () => {
    await show({ view: 'agenda' }, { truncated: true })
    expect(screen.getByText('Some events are left out.')).toBeOnTheScreen()
  })

  it('says so when the days before the week did not load, and never that nothing is planned', async () => {
    const { range } = await show({}, { events: [], incomplete: true })
    expect(screen.getByText('Some events are left out.')).toBeOnTheScreen()
    expect(screen.queryByText('Nothing planned')).toBeNull()
    await userEvent.press(button('Try again'))
    expect(range.refresh).toHaveBeenCalledTimes(1)
  })

  describe('with habit counts from before', () => {
    const LINE = 'Habit counts loaded at 7:40 AM.'
    const counted = (failed: boolean): Partial<CalendarProps> => ({
      habits: HABITS,
      olderHabits: { loadedAtMs: Date.parse(at('07:40')), failed },
    })
    const events = [
      makeEvent('Sketching', at('17:30'), null, { tracked: true, seriesId: 'sketching' }),
    ]

    it.each([true, false])('says their time in the agenda, failed: %s', async (failed) => {
      await show({ view: 'agenda', ...counted(failed) }, { events })
      expect(screen.getByText(/1 of 3 this week/)).toBeOnTheScreen()
      expect(screen.getByText(LINE)).toBeOnTheScreen()
      expect(screen.queryAllByRole('button', { name: 'Try again' })).toHaveLength(failed ? 1 : 0)
    })

    it('says their time as well when the events are old, but less so', async () => {
      const loadedAtMs = Date.parse(at('08:00'))
      const { update } = await show(
        { view: 'agenda', ...counted(true) },
        { events, stale: 'offline', loadedAtMs },
      )
      expect(screen.getByText(LINE)).toBeOnTheScreen()
      expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1)
      await update({ range: makeRange({ events, stale: 'failed', loadedAtMs }) })
      expect(screen.getByText(LINE)).toBeOnTheScreen()
      expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1)
    })

    it('says nothing of them where none are shown, or when all of it is as old', async () => {
      const { update } = await show({ ...counted(true) }, { events })
      expect(screen.queryByText(LINE)).toBeNull()
      await update({ view: 'agenda', range: makeRange({ events: [POTTERY] }) })
      expect(screen.queryByText(LINE)).toBeNull()
      const loadedAtMs = Date.parse(at('07:40'))
      await update({ view: 'agenda', range: makeRange({ events, stale: 'offline', loadedAtMs }) })
      expect(screen.queryByText(LINE)).toBeNull()
    })
  })

  it.each([
    ['day', 'calendar-grid'],
    ['agenda', 'calendar-agenda'],
  ] as const)('refreshes %s by pulling down', async (view, id) => {
    const { range } = await show({ view }, { refreshing: true })
    const control = screen.getByTestId(id).props.refreshControl as ReactElement<{
      refreshing: boolean
      onRefresh: () => void
    }>
    expect(control.props.refreshing).toBe(true)
    control.props.onRefresh()
    expect(range.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('the narrow blocks of Week', () => {
  it('give their words the whole width, cut without dots', async () => {
    await show({ view: 'week' }, { events: [POTTERY] })

    const face = screen.getByTestId('event-face')
    expect(face).toHaveStyle({ paddingRight: 0, paddingLeft: 3 })
    expect(within(face).getByText('Pottery class')).toHaveProp('ellipsizeMode', 'clip')
  })
})

describe('what is drawn stays small', () => {
  it.each(['three-days', 'week'] as const)('has no pin in %s', async (view) => {
    await show({ view }, { events: [HAIRCUT] })
    const haircut = button(/^Haircut/)
    expect(within(haircut).getByTestId('event-edge')).toBeOnTheScreen()
    expect(within(haircut).queryByTestId('event-pin')).toBeNull()
  })

  it('caps how far the text of a block grows', async () => {
    setWindow({ fontScale: 3 })
    const long = makeEvent('Workshop', at('09:00'), at('17:00'))
    await show({ view: 'week' }, { events: [long] })
    const title = within(button(/^Workshop/)).getByText('Workshop')
    expect(title.props.maxFontSizeMultiplier).toBe(SIZES.week.maxTextScale)
  })

  it('holds the all-day row to three rows and scrolls the rest', async () => {
    await show()
    expect(screen.getByTestId('all-day-row')).toHaveStyle({ maxHeight: 132 })
  })

  it('does not say nothing is planned while some days are missing', async () => {
    await show({}, { events: [], partial: 'failed' })
    expect(screen.getByText('Some days did not load.')).toBeOnTheScreen()
    expect(screen.queryByText('Nothing planned')).toBeNull()
  })
})

describe('the demo mark', () => {
  it('shows only for the demo', async () => {
    const { update } = await show()
    expect(screen.queryByText('Demo')).toBeNull()

    await update({ demo: true })

    expect(screen.getByText('Demo')).toBeOnTheScreen()
  })
})
