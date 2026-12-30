import 'react-native-gesture-handler/jestSetup'
import { createRef, type ReactElement } from 'react'
import { act, fireEvent, render, screen, userEvent } from '@testing-library/react-native'
import * as Haptics from 'expo-haptics'
import {
  AppState,
  Platform,
  RefreshControl,
  ScrollView,
  type ScrollViewInstance,
} from 'react-native'
import {
  createGestureController,
  type GestureController,
} from 'react-native-gesture-handler/jest-utils'
import { partsByDay } from '@/pure/calendar-parts'
import type { ScheduleEvent } from '@/pure/types'
import { SIZES } from './sizes'
import { at, makeEvent, TODAY, TOMORROW } from './testing'
import { TimeGrid, type TimeGridProps } from './TimeGrid'

jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(() => Promise.resolve()),
  ImpactFeedbackStyle: { Light: 'light' },
}))

const DATES = ['2027-01-04', TODAY, TOMORROW]
/** 100 points a day, 50 an hour. */
const WIDTH = 300
const HEIGHT = 600
const HOUR = SIZES['three-days'].hour
const CONTENT = 24 * HOUR + 28
const FRAME_MS = 16

const POTTERY = makeEvent('pottery', at('12:00'), at('13:00'))
const HAIRCUT = makeEvent('haircut', at('12:00'), at('14:00'), { fixed: true })
const LATE = makeEvent('late', at('22:30', '2027-01-04'), at('01:00'))

interface Grid {
  readonly onDrop: jest.Mock
  readonly onOpenEvent: jest.Mock
  readonly placeRef: { current: number | null }
  readonly update: (over: GridChange) => Promise<void>
  readonly unmount: () => Promise<void>
}

interface GridChange {
  readonly events?: readonly ScheduleEvent[]
  readonly dates?: readonly string[]
  readonly onDrop?: TimeGridProps['onDrop']
}

let scrollTo: jest.Mock

async function show(change: GridChange = {}): Promise<Grid> {
  const onDrop = jest.fn()
  const onOpenEvent = jest.fn()
  const placeRef = { current: 600 }
  function grid({ events = [POTTERY], dates = DATES, ...over }: GridChange): ReactElement {
    return (
      <TimeGrid
        days={partsByDay(events, dates, 'UTC')}
        ready
        sizes={SIZES['three-days']}
        gutter={52}
        today={TODAY}
        nowMs={Date.parse(at('16:52'))}
        timeZone="UTC"
        use24h={false}
        placeRef={placeRef}
        openings={0}
        refreshControl={<RefreshControl refreshing={false} />}
        onOpenEvent={onOpenEvent}
        onAddAt={jest.fn()}
        proposed={null}
        onDrop={onDrop}
        {...over}
      />
    )
  }
  const { rerender, unmount } = await render(grid(change))
  const layout = (width: number, height: number): object => ({
    nativeEvent: { layout: { x: 0, y: 0, width, height } },
  })
  await fireEvent(screen.getByTestId('calendar-grid'), 'layout', layout(352, HEIGHT))
  await fireEvent(screen.getByTestId('calendar-columns'), 'layout', layout(WIDTH, 24 * HOUR))
  return {
    onDrop,
    onOpenEvent,
    placeRef,
    unmount,
    update: async (next) => {
      await rerender(grid({ ...change, ...next }))
    },
  }
}

interface Finger {
  readonly by: (dx: number, dy: number, pointers?: number) => Promise<void>
  readonly up: () => Promise<void>
  readonly cancel: () => Promise<void>
}

const DOWN = { x: 20, y: 25, absoluteX: 200, absoluteY: 300, numberOfPointers: 1 }

/** Holds the part of an event on a day until it lifts, 20 points in and 25 down. */
async function hold(id: string, date = TODAY, down = DOWN): Promise<Finger> {
  let gesture!: GestureController
  await act(async () => {
    gesture = createGestureController(`drag ${id} ${date}`)
    gesture.begin(down)
    gesture.activate(down)
  })
  let last = down
  return {
    by: (dx, dy, pointers = 1) =>
      act(async () => {
        last = {
          x: down.x + dx,
          y: down.y + dy,
          absoluteX: down.absoluteX + dx,
          absoluteY: down.absoluteY + dy,
          numberOfPointers: pointers,
        }
        gesture.update(last)
      }),
    up: () => act(async () => gesture.end(last)),
    cancel: () => act(async () => gesture.cancel(last)),
  }
}

const ghost = (): ReturnType<typeof screen.queryByTestId> =>
  screen.queryByTestId('drag-layer', { includeHiddenElements: true })
const pieces = (): ReturnType<typeof screen.getAllByTestId> =>
  screen.getAllByTestId('drag-piece', { includeHiddenElements: true })
const label = (): ReturnType<typeof screen.getByTestId> =>
  screen.getByTestId('drag-time', { includeHiddenElements: true })
const block = (name = /^pottery/): ReturnType<typeof screen.getByRole> =>
  screen.getByRole('button', { name })

beforeAll(async () => {
  const ref = createRef<ScrollViewInstance>()
  const { unmount } = await render(<ScrollView ref={ref} />)
  scrollTo = ref.current!.scrollTo as jest.Mock
  await unmount()
}, 60_000)
beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
})
afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

describe('dragging an event', () => {
  it('lifts it after a hold, marks its place and shows its new time by quarters', async () => {
    await show()
    expect(ghost()).toBeNull()

    const finger = await hold('pottery')
    expect(Haptics.impactAsync).toHaveBeenCalledTimes(1)
    expect(Haptics.impactAsync).toHaveBeenCalledWith('light')
    expect(block()).toHaveStyle({ opacity: 0.4 })
    expect(label()).toHaveTextContent('Tuesday, January 5, 12:00 to 1:00 PM')
    expect(pieces()[0]).toHaveStyle({ top: 12 * HOUR, left: '33.33333333333333%' })

    await finger.by(0, 20)
    expect(label()).toHaveTextContent('Tuesday, January 5, 12:30 to 1:30 PM')
    expect(pieces()[0]).toHaveStyle({ top: 12.5 * HOUR })

    await finger.by(100, 20)
    expect(label()).toHaveTextContent('Wednesday, January 6, 12:30 to 1:30 PM')
    expect(pieces()[0]).toHaveStyle({ left: '66.66666666666666%' })
    expect(Haptics.impactAsync).toHaveBeenCalledTimes(1)
  })

  it('names only the time where one day is shown', async () => {
    await show({ dates: [TODAY] })
    await hold('pottery')
    expect(label()).toHaveTextContent('12:00 to 1:00 PM')
  })

  it('gives the event and its new time when it is let go', async () => {
    const { onDrop, onOpenEvent } = await show()
    const finger = await hold('pottery')
    await finger.by(-100, -50)
    await finger.up()

    expect(onDrop).toHaveBeenCalledTimes(1)
    expect(onDrop).toHaveBeenCalledWith(POTTERY, {
      startAt: at('11:00', '2027-01-04'),
      endAt: at('12:00', '2027-01-04'),
      allDay: false,
    })
    expect(ghost()).toBeNull()
    expect(block()).not.toHaveStyle({ opacity: 0.4 })
    expect(onOpenEvent).not.toHaveBeenCalled()
  })

  it('gives nothing when it ends where it was', async () => {
    const { onDrop } = await show()
    const finger = await hold('pottery')
    await finger.by(0, 50)
    await finger.by(0, 2)
    await finger.up()
    expect(onDrop).not.toHaveBeenCalled()
    expect(ghost()).toBeNull()
  })

  it.each([
    ['saved', true],
    ['refused', false],
  ])('stays where it was dropped until the change is %s', async (_name, works) => {
    let settle!: () => void
    const saving = new Promise<void>((resolve, reject) => {
      settle = works ? resolve : () => reject(new Error('refused'))
    })
    await show({ onDrop: () => saving })
    const finger = await hold('pottery')
    await finger.by(0, 50)
    await finger.up()
    expect(pieces()[0]).toHaveStyle({ top: 13 * HOUR })
    expect(screen.queryByTestId('drag-time', { includeHiddenElements: true })).toBeNull()

    await act(async () => settle())
    expect(ghost()).toBeNull()
  })

  it('keeps a new drag when an older change is saved', async () => {
    let settle!: () => void
    const saving = new Promise<void>((resolve) => {
      settle = resolve
    })
    await show({ onDrop: () => saving })
    const first = await hold('pottery')
    await first.by(0, 50)
    await first.up()
    await hold('pottery')
    await act(async () => settle())
    expect(ghost()).not.toBeNull()
  })

  it('drags fixed and overlapping events at the full width of a day', async () => {
    const { onDrop } = await show({ events: [HAIRCUT, POTTERY] })
    const finger = await hold('pottery')
    expect(pieces()[0]).toHaveStyle({ width: `${100 / 3}%` })
    await finger.cancel()

    const other = await hold('haircut')
    await other.by(0, 50)
    await other.up()
    expect(onDrop).toHaveBeenCalledWith(HAIRCUT, expect.objectContaining({ startAt: at('13:00') }))
  })

  it('keeps the length of an event over midnight, held by its morning', async () => {
    const { onDrop } = await show({ events: [LATE] })
    const finger = await hold('late', TODAY)
    expect(pieces()).toHaveLength(2)
    await finger.by(100, 25)
    expect(pieces()).toHaveLength(2)
    await finger.up()
    expect(onDrop).toHaveBeenCalledWith(LATE, {
      startAt: at('23:00'),
      endAt: at('01:30', TOMORROW),
      allDay: false,
    })
  })

  it('goes on when the phone has no haptics', async () => {
    jest.mocked(Haptics.impactAsync).mockRejectedValueOnce(new Error('none'))
    await show()
    await hold('pottery')
    expect(ghost()).not.toBeNull()
  })
})

describe('a tap and a scroll', () => {
  it('opens the event with a tap, and not with the press that ends a drag', async () => {
    const { onOpenEvent } = await show()
    const finger = await hold('pottery')
    await finger.up()
    await fireEvent.press(block())
    expect(onOpenEvent).not.toHaveBeenCalled()

    await act(async () => jest.runOnlyPendingTimers())
    await userEvent.setup({ advanceTimers: jest.advanceTimersByTime }).press(block())
    expect(onOpenEvent).toHaveBeenCalledWith(POTTERY)
  })

  it('never lifts for a finger that moved before the hold', async () => {
    await show()
    await act(async () => {
      const gesture = createGestureController(`drag pottery ${TODAY}`)
      gesture.begin(DOWN)
      gesture.fail(DOWN)
    })
    expect(ghost()).toBeNull()
    expect(Haptics.impactAsync).not.toHaveBeenCalled()
  })

  it('stops the scroll and the swipe while an event is held, and only then', async () => {
    await show()
    const grid = screen.getByTestId('calendar-grid')
    const face = screen.getByTestId('event-hold')
    const letsGo = (): boolean => (face.props.onResponderTerminationRequest as () => boolean)()
    expect(grid.props.scrollEnabled).toBe(true)
    expect(letsGo()).toBe(true)

    const finger = await hold('pottery')
    expect(grid.props.scrollEnabled).toBe(false)
    expect(letsGo()).toBe(false)

    await finger.up()
    expect(grid.props.scrollEnabled).toBe(true)
    expect(letsGo()).toBe(true)
  })

  it('takes the touch from the control in a browser only', async () => {
    await show()
    const takes = (): boolean =>
      (screen.getByTestId('event-hold').props.onStartShouldSetResponder as () => boolean)()
    expect(takes()).toBe(false)
    jest.replaceProperty(Platform, 'OS', 'web')
    expect(takes()).toBe(true)
  })

  it('has nothing to hold where nothing takes a drop', async () => {
    const { onOpenEvent } = await show({ onDrop: undefined })
    expect(screen.queryByTestId('event-hold')).toBeNull()
    await fireEvent.press(block())
    expect(onOpenEvent).toHaveBeenCalledWith(POTTERY)
  })
})

describe('near an edge', () => {
  /** The finger starts 125 points down the grid: noon, 10 AM being at the top. */
  it('scrolls down with the finger still, and the event goes along', async () => {
    const { placeRef } = await show()
    const finger = await hold('pottery')
    scrollTo.mockClear()
    await act(async () => jest.advanceTimersByTime(10 * FRAME_MS))
    expect(scrollTo).not.toHaveBeenCalled()

    await finger.by(0, 460)
    const before = label().props.children as string
    await act(async () => jest.advanceTimersByTime(500))
    const [{ y, animated }] = scrollTo.mock.calls.at(-1) as [{ y: number; animated: boolean }]
    expect(animated).toBe(false)
    expect(y).toBeGreaterThan(500)
    expect(placeRef.current).toBeCloseTo((y / HOUR) * 60)
    expect(label().props.children).not.toBe(before)

    await act(async () => jest.advanceTimersByTime(5000))
    expect(scrollTo).toHaveBeenLastCalledWith({ y: CONTENT - HEIGHT, animated: false })
    await finger.up()
    scrollTo.mockClear()
    await act(async () => jest.advanceTimersByTime(500))
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('scrolls up to midnight', async () => {
    await show()
    const finger = await hold('pottery')
    await finger.by(0, -140)
    await act(async () => jest.advanceTimersByTime(5000))
    expect(scrollTo).toHaveBeenLastCalledWith({ y: 0, animated: false })
  })
})

describe('a drag that is cut off', () => {
  async function moved(change?: GridChange): Promise<readonly [Grid, Finger]> {
    const grid = await show(change)
    const finger = await hold('pottery')
    await finger.by(0, 50)
    return [grid, finger]
  }

  async function expectBack({ onDrop }: Grid, finger: Finger): Promise<void> {
    expect(ghost()).toBeNull()
    await finger.by(0, 100)
    await finger.up()
    expect(ghost()).toBeNull()
    expect(onDrop).not.toHaveBeenCalled()
  }

  it('puts the event back when the touch is cancelled', async () => {
    const [{ onDrop }, finger] = await moved()
    await finger.cancel()
    expect(ghost()).toBeNull()
    expect(onDrop).not.toHaveBeenCalled()
  })

  it('puts it back at a second finger on it', async () => {
    const [grid, finger] = await moved()
    await finger.by(0, 60, 2)
    await expectBack(grid, finger)
  })

  it('puts it back at a second finger anywhere on the grid', async () => {
    const [grid, finger] = await moved()
    const touch = (count: number): object => ({
      nativeEvent: { touches: Array.from({ length: count }, () => ({})) },
    })
    await fireEvent(screen.getByTestId('calendar-columns'), 'touchStart', touch(1))
    expect(ghost()).not.toBeNull()
    await fireEvent(screen.getByTestId('calendar-columns'), 'touchStart', touch(2))
    await expectBack(grid, finger)
  })

  it('puts it back when another event is held too', async () => {
    const [grid, finger] = await moved({ events: [POTTERY, HAIRCUT] })
    await hold('haircut')
    await expectBack(grid, finger)
  })

  it('puts it back when the app is left', async () => {
    const listen = jest.spyOn(AppState, 'addEventListener')
    const [grid, finger] = await moved()
    const tell = listen.mock.calls.at(-1)![1] as (state: string) => void
    await act(async () => tell('active'))
    expect(ghost()).not.toBeNull()
    await act(async () => tell('inactive'))
    await expectBack(grid, finger)
  })

  it.each([
    ['the event is gone', { events: [] }],
    ['the event has another time', { events: [{ ...POTTERY, startAt: at('12:30') }] }],
    ['other days are shown', { dates: ['2027-01-03', '2027-01-04', TODAY] }],
  ])('puts it back when %s', async (_name, change) => {
    const [{ update, onDrop }, finger] = await moved()
    await update(change)
    expect(ghost()).toBeNull()
    // The block that is gone took its gesture with it.
    if (screen.queryAllByTestId('event-hold').length > 0) await finger.up()
    expect(onDrop).not.toHaveBeenCalled()
  })

  it('goes on through a reload that changes nothing, and gives the newest event', async () => {
    const [{ update, onDrop }, finger] = await moved()
    const renamed = { ...POTTERY, title: 'Clay' }
    await update({ events: [renamed] })
    expect(ghost()).not.toBeNull()
    await finger.up()
    expect(onDrop).toHaveBeenCalledWith(renamed, expect.objectContaining({ startAt: at('13:00') }))
  })

  it('stops with the grid', async () => {
    const [{ unmount, onDrop }] = await moved()
    await unmount()
    scrollTo.mockClear()
    jest.advanceTimersByTime(500)
    expect(scrollTo).not.toHaveBeenCalled()
    expect(onDrop).not.toHaveBeenCalled()
  })
})
