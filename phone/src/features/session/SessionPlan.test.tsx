import { cloneElement } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react-native'
import * as ReactNative from 'react-native'
import { AccessibilityInfo, AppState, type AppStateStatus } from 'react-native'
import * as Haptics from 'expo-haptics'
import * as KeepAwake from 'expo-keep-awake'
import type { EventDetail, Plan } from '@/pure/types'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { SessionPlan } from './SessionPlan'
import type { SessionProps } from './types'
import {
  armCircles,
  calfRaise,
  deadBug,
  eventWith,
  kitchenCircuit,
  planOf,
  twoRoutes,
  wallSit,
} from './testing'

jest.mock('@/components/ExerciseDiagram', () => ({ ExerciseDiagram: () => null }))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))
let mockReducedMotion = false
// Its native half is missing in Jest.
jest.mock('react-native-reanimated', () => ({ useReducedMotion: () => mockReducedMotion }))
jest.mock('expo-haptics', () => ({
  ...jest.requireActual<object>('expo-haptics'),
  impactAsync: jest.fn(async () => undefined),
  notificationAsync: jest.fn(async () => undefined),
}))
jest.mock('expo-keep-awake', () => ({
  activateKeepAwakeAsync: jest.fn(async () => undefined),
  deactivateKeepAwake: jest.fn(async () => undefined),
}))

const NOW = Date.parse('2027-03-02T16:05:00.000Z')
const SECOND = 1000
const HOUR = 3600 * SECOND
const onBack = jest.fn()
const onFinish = jest.fn()
let announced: jest.SpyInstance
let store: KeyValueStore
let appListeners: Set<(state: AppStateStatus) => void>

function screenFor(event: EventDetail): React.ReactElement<SessionProps> {
  return (
    <SessionPlan
      event={event}
      timeZone="UTC"
      use24h={false}
      store={store}
      runKey="run.demo.event-1"
      onBack={onBack}
      onFinish={onFinish}
    />
  )
}

async function show(plan: Plan | null, fields: Partial<EventDetail> = {}): Promise<void> {
  await render(screenFor(eventWith(plan, fields)))
}

const button = (name: string | RegExp): ReturnType<typeof screen.getByRole> =>
  screen.getByRole('button', { name })

/** Half a second after the tap before it: closer ones are taken for one tap. */
async function press(name: string | RegExp): Promise<void> {
  jest.setSystemTime(Date.now() + SECOND / 2)
  await fireEvent.press(button(name))
}

const widthOf = (testID: string): unknown =>
  ReactNative.StyleSheet.flatten(
    screen.getByTestId(testID, { includeHiddenElements: true }).props.style as object,
  )

const pass = (seconds: number): Promise<void> =>
  act(() => jest.advanceTimersByTimeAsync(seconds * SECOND))

/** The app sleeps: time goes on and no timer runs. */
async function away(seconds: number): Promise<void> {
  jest.setSystemTime(Date.now() + seconds * SECOND)
  await act(() => appListeners.forEach((listener) => listener('active')))
}

const said = (): string[] => announced.mock.calls.map(([text]: string[]) => text ?? '')

const buzzes = (): number =>
  jest.mocked(Haptics.impactAsync).mock.calls.length +
  jest.mocked(Haptics.notificationAsync).mock.calls.length

beforeEach(() => {
  jest.clearAllMocks()
  mockReducedMotion = false
  jest.useFakeTimers({ now: NOW })
  store = createMemoryStore()
  appListeners = new Set()
  announced = jest
    .spyOn(AccessibilityInfo, 'announceForAccessibilityWithOptions')
    .mockImplementation(() => undefined)
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    appListeners.add(listener)
    return { remove: () => void appListeners.delete(listener) }
  })
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe('the header', () => {
  it('names the session and its time', async () => {
    await show(planOf(calfRaise))

    expect(screen.getByRole('header', { name: 'Garage session' })).toBeOnTheScreen()
    expect(screen.getByText('4:00 to 4:45 PM')).toBeOnTheScreen()
    await press('Back')
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('gives no clock times for an all-day event, or one without a start', async () => {
    await show(planOf(calfRaise), { allDay: true })
    expect(screen.getByText('All day')).toBeOnTheScreen()
    await screen.unmount()

    await show(planOf(calfRaise), { startAt: null, endAt: null })
    expect(screen.queryByText(/AM|PM|All day/)).toBeNull()
  })

  it('counts the finished exercises', async () => {
    await show(planOf(calfRaise, wallSit))
    const bar = screen.getByRole('progressbar', { name: 'Exercises done' })
    expect(bar).toHaveAccessibilityValue({ min: 0, max: 2, now: 0, text: '0 of 2' })

    await press('All sets done')

    expect(bar).toHaveAccessibilityValue({ min: 0, max: 2, now: 1, text: '1 of 2' })
  })
})

describe('the bar', () => {
  it('is as wide as the part that is done', async () => {
    await show(planOf(calfRaise, wallSit, armCircles, deadBug))
    expect(widthOf('session-bar')).toEqual({ width: '0%' })
    await press('All sets done')
    expect(widthOf('session-bar')).toEqual({ width: '25%' })
  })
})

describe('picking a route', () => {
  it('asks first when there are several, by name', async () => {
    await show(twoRoutes)
    expect(screen.queryByRole('button', { name: 'Finish and check in' })).toBeNull()
    expect(screen.queryByText('Calf raise')).toBeNull()

    await press('Quick version, 1 item')

    expect(screen.getByText('Dead bug')).toBeOnTheScreen()
    await press('Finish and check in')
    expect(onFinish).toHaveBeenCalledWith({ routeId: 'quick', doneItemIds: [] })
  })

  it('lets another be picked until something is done', async () => {
    await show(twoRoutes)
    await press('Long version, 3 items')
    await press('Pick another version')
    await press('Quick version, 1 item')
    await press('Set done')

    expect(screen.queryByRole('button', { name: 'Pick another version' })).toBeNull()
  })

  it('does not ask when there is one', async () => {
    await show(planOf(calfRaise))
    expect(screen.queryByRole('button', { name: 'Pick another version' })).toBeNull()
    expect(screen.getByText('Calf raise')).toBeOnTheScreen()
  })
})

describe('a session without exercises', () => {
  it.each([
    ['no plan', null],
    ['no routes', { routes: [] }],
    ['no exercises', planOf()],
  ])('says so: %s', async (_, plan) => {
    await show(plan)
    expect(screen.getByText('This session has no exercises.')).toBeOnTheScreen()
    await press('Back')
    expect(onBack).toHaveBeenCalled()
  })
})

describe('sets', () => {
  it('counts them, and rests in between', async () => {
    await show(planOf(calfRaise, wallSit))
    expect(screen.getByText('Set 1 of 3')).toBeOnTheScreen()
    expect(screen.getByText('3 sets of 10 to 12, rest 60 s')).toBeOnTheScreen()
    expect(screen.queryByRole('timer')).toBeNull()

    await press('Set done')
    expect(screen.getByText('Next: set 2 of 3')).toBeOnTheScreen()
    expect(screen.getByRole('timer', { name: 'Rest, 1 min left' })).toHaveTextContent(/1:00$/)

    await pass(15)
    expect(screen.getByRole('timer')).toHaveTextContent(/0:45$/)

    await press('Skip')
    expect(screen.getByText('Set 2 of 3')).toBeOnTheScreen()
    expect(screen.queryByRole('timer')).toBeNull()

    await press('Set done')
    await press('Skip')
    await press('Set done')
    expect(button('Calf raise, 3 sets of 10 to 12, rest 60 s, done')).toBeOnTheScreen()
    expect(screen.getByText('Back flat on the wall')).toBeOnTheScreen()
  })
})

describe('a timer', () => {
  it('starts with a lead-in, pauses and goes on', async () => {
    await show(planOf(wallSit, armCircles))
    expect(screen.getByRole('timer', { name: 'Hold, 30 s left' })).toHaveTextContent(/0:30$/)

    await press('Start')
    expect(screen.getByRole('timer', { name: 'Get ready, 5 s left' })).toBeOnTheScreen()
    await pass(17)
    expect(screen.getByRole('timer', { name: 'Hold, 18 s left' })).toHaveTextContent(/0:18$/)

    await press('Pause')
    await pass(100)
    expect(screen.getByRole('timer', { name: 'Hold, paused, 18 s left' })).toBeOnTheScreen()

    await press('Resume')
    await pass(3)
    expect(screen.getByRole('timer', { name: 'Hold, 15 s left' })).toBeOnTheScreen()
  })

  it('moves at least four times a second', async () => {
    await show(planOf(armCircles))
    await press('Start')
    const before = widthOf('timer-bar')
    await pass(0.25)
    expect(widthOf('timer-bar')).not.toEqual(before)
  })

  it('buzzes once per change and says each one once', async () => {
    await show(planOf(wallSit, armCircles))
    await press('Start')
    expect(buzzes()).toBe(0)

    await pass(5)
    expect(buzzes()).toBe(1)
    await pass(30)
    expect(buzzes()).toBe(2)
    await pass(50)
    expect(buzzes()).toBe(4)
    expect(said()).toEqual([
      'Get ready 5 s',
      'Hold 1 of 2',
      'Rest 20 s',
      'Hold 2 of 2',
      'Wall sit done. Next: Arm circles.',
    ])
  })

  it('is right after the background, with one buzz at most', async () => {
    await show(planOf(wallSit, armCircles))
    await press('Start')

    await away(65)

    expect(screen.getByRole('timer', { name: 'Hold, 20 s left' })).toBeOnTheScreen()
    expect(screen.getByText('Set 2 of 2')).toBeOnTheScreen()
    expect(buzzes()).toBe(1)
    await pass(1)
    expect(buzzes()).toBe(1)
  })

  it('goes on when the phone cannot buzz', async () => {
    jest.mocked(Haptics.impactAsync).mockRejectedValue(new Error('no motor'))
    await show(planOf(wallSit))
    await press('Start')
    await pass(6)
    expect(screen.getByRole('timer', { name: 'Hold, 29 s left' })).toBeOnTheScreen()
  })

  it('keeps the screen on only while it runs', async () => {
    const started = jest.spyOn(globalThis, 'setInterval')
    const cleared = jest.spyOn(globalThis, 'clearInterval')
    const on = jest.mocked(KeepAwake.activateKeepAwakeAsync)
    const off = jest.mocked(KeepAwake.deactivateKeepAwake)
    on.mockRejectedValueOnce(new Error('no window'))
    off.mockRejectedValueOnce(new Error('was not on'))
    await show(planOf(wallSit))
    expect(on).not.toHaveBeenCalled()

    await press('Start')
    await pass(3)
    expect(on).toHaveBeenCalledTimes(1)
    expect(off).not.toHaveBeenCalled()

    await press('Pause')
    expect(off).toHaveBeenCalledTimes(1)

    await press('Resume')
    expect(on).toHaveBeenCalledTimes(2)
    await screen.unmount()
    expect(off).toHaveBeenCalledTimes(2)
    expect(started).toHaveBeenCalledTimes(2)
    for (const { value } of started.mock.results) expect(cleared).toHaveBeenCalledWith(value)
    expect(appListeners.size).toBe(0)
  })

  it('shows the part of a circuit under way', async () => {
    await show(planOf(kitchenCircuit))
    expect(screen.getByText('Hands wide')).toBeOnTheScreen()

    await press('Start')
    await press('Skip')
    expect(screen.getByLabelText('Counter push, 1 set of 8, now')).toBeOnTheScreen()

    await press('Next')
    expect(screen.getByLabelText('Tiptoe hold, 1 hold of 15 s, now')).toBeOnTheScreen()
    expect(screen.getByLabelText('Counter push, 1 set of 8')).toBeOnTheScreen()
    // This part has no cue of its own.
    expect(screen.getByText('No break between the two')).toBeOnTheScreen()
  })
})

describe('a timed exercise started by accident', () => {
  it('can be marked done in one tap', async () => {
    await show(planOf(wallSit, armCircles))
    await press('Start')
    await press('Mark done')
    expect(button(/^Wall sit.*, done$/)).toBeOnTheScreen()
  })

  it('can be started over in one tap', async () => {
    await show(planOf(wallSit, armCircles))
    expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull()
    await press('Start')
    await pass(20)
    await press('Start over')
    expect(screen.getByRole('timer', { name: 'Get ready, 5 s left' })).toBeOnTheScreen()
  })

  it('has neither during a rest between sets', async () => {
    await show(planOf(calfRaise))
    await press('Set done')
    expect(screen.queryByRole('button', { name: /Start over|Mark done/ })).toBeNull()
  })
})

describe('Finish', () => {
  it('runs once', async () => {
    await show(planOf(calfRaise))
    const finish = button('Finish and check in')
    await fireEvent.press(finish)
    await fireEvent.press(finish)
    expect(onFinish).toHaveBeenCalledTimes(1)
  })
})

describe('the list', () => {
  it('opens any exercise, and goes to the next open one when one is done', async () => {
    await show(planOf(calfRaise, wallSit, armCircles))

    await press('Arm circles, 1 min, not done')
    await press('Mark done')
    expect(button('Arm circles, 1 min, done')).toBeOnTheScreen()
    expect(screen.getByText('Set 1 of 3')).toBeOnTheScreen()

    await press('Finish and check in')
    expect(onFinish).toHaveBeenCalledWith({ routeId: 'only', doneItemIds: ['arm-circles'] })
  })

  it('takes a done one back', async () => {
    await show(planOf(deadBug, armCircles))
    await press('All sets done')
    await press('Dead bug, 2 sets of 6, done')
    expect(screen.getByText('Done')).toBeOnTheScreen()

    await press('Mark not done')

    expect(screen.getByText('Set 1 of 2')).toBeOnTheScreen()
  })

  it('shows no clock on a done one', async () => {
    await show(planOf(wallSit, armCircles))
    expect(screen.getByRole('timer')).toBeOnTheScreen()
    await press('Mark done')
    await press(/^Wall sit.*, done$/)
    expect(screen.queryByRole('timer')).toBeNull()
  })

  it('says when all are done', async () => {
    await show(planOf(armCircles))
    await press('Mark done')

    expect(screen.getByText('All exercises done.')).toBeOnTheScreen()
    await press('Finish and check in')
    expect(onFinish).toHaveBeenCalledWith({ routeId: 'only', doneItemIds: ['arm-circles'] })
  })

  it('shows every cue: the first by the picture, the others below', async () => {
    await show(planOf(calfRaise))
    expect(screen.getByText('Rise slowly')).toBeOnTheScreen()
    expect(screen.getByText('Pause at the top')).toBeOnTheScreen()
  })

  it.each([false, true])(
    'brings the exercise that opens into view once, reduced motion: %s',
    async (isReduced) => {
      mockReducedMotion = isReduced
      const scrollTo = jest.fn()
      await show(planOf(calfRaise, wallSit))
      jest
        .spyOn(ReactNative.ScrollView.prototype as { scrollTo: () => void }, 'scrollTo')
        .mockImplementation(scrollTo)
      await press('All sets done')
      const laidOutAt = (y: number): Promise<void> =>
        fireEvent(screen.getByTestId('open-exercise'), 'layout', {
          nativeEvent: { layout: { x: 0, y, width: 390, height: 400 } },
        })
      await laidOutAt(140)
      expect(scrollTo).toHaveBeenCalledWith({ y: 128, animated: !isReduced })

      await laidOutAt(160)
      expect(scrollTo).toHaveBeenCalledTimes(1)
    },
  )

  it('names the variant of an exercise', async () => {
    await show(planOf({ ...calfRaise, variant: 'On one leg' }))
    expect(screen.getByText('On one leg')).toBeOnTheScreen()
  })

  it('stays as it is when the app goes to the background', async () => {
    await show(planOf(wallSit))
    await press('Start')
    jest.setSystemTime(Date.now() + 15 * SECOND)
    await act(() => appListeners.forEach((listener) => listener('background')))
    expect(buzzes()).toBe(0)
  })

  it('does nothing with a saved run that arrives after leaving', async () => {
    let answer: (value: string | null) => void = () => undefined
    const reading = new Promise<string | null>((resolve) => {
      answer = resolve
    })
    jest.spyOn(store, 'getItem').mockReturnValue(reading)
    await show(planOf(calfRaise))
    await screen.unmount()
    await act(() => answer(null))
    expect(said()).toEqual([])
  })

  it('puts the buttons under each other for large text', async () => {
    jest
      .spyOn(ReactNative.Dimensions, 'get')
      .mockReturnValue({ width: 390, height: 844, scale: 2, fontScale: 2 })
    await show(planOf(calfRaise))
    expect(screen.getByTestId('exercise-buttons')).toHaveStyle({ flexDirection: 'column' })
  })
})

describe('a restart', () => {
  it('goes on with the same session', async () => {
    await show(planOf(calfRaise, wallSit, armCircles))
    await press('All sets done')
    await press('Start')
    await pass(1)
    await screen.unmount()

    jest.setSystemTime(Date.now() + 10 * SECOND)
    await show(planOf(calfRaise, wallSit, armCircles))

    expect(button(/^Calf raise.*, done$/)).toBeOnTheScreen()
    expect(screen.getByRole('timer', { name: 'Hold, 24 s left' })).toBeOnTheScreen()
    expect(buzzes()).toBe(0)
  })

  it('shows no exercises, only that it is loading, before the saved run is read', async () => {
    let answer: (value: string | null) => void = () => undefined
    store = {
      ...store,
      getItem: () => new Promise((resolve) => (answer = resolve)),
    }
    await show(planOf(calfRaise))

    expect(screen.getByLabelText('Loading your session')).toBeOnTheScreen()
    expect(screen.getByText('Garage session')).toBeOnTheScreen()
    expect(screen.queryByText('Calf raise')).toBeNull()
    expect(screen.queryByRole('progressbar', { name: 'Exercises done' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Finish and check in' })).toBeNull()

    // The app comes back before the store has answered.
    await away(1)
    await act(() => answer(null))
    expect(screen.getByText('Calf raise')).toBeOnTheScreen()
  })

  it('leaves the screen alone when the store answers after it is gone', async () => {
    let answer: (value: string | null) => void = () => undefined
    store = { ...store, getItem: () => new Promise((resolve) => (answer = resolve)) }
    await show(planOf(calfRaise))
    await screen.unmount()
    await act(() => answer(null))
    expect(screen.queryByText('Calf raise')).toBeNull()
  })

  it('starts fresh the day after', async () => {
    await show(planOf(calfRaise, wallSit))
    await press('All sets done')
    await screen.unmount()
    jest.setSystemTime(NOW + 25 * HOUR)

    await show(planOf(calfRaise, wallSit))
    expect(screen.getByText('Set 1 of 3')).toBeOnTheScreen()
  })

  it('starts fresh when the plan changes, and only then', async () => {
    const plan = planOf(calfRaise, wallSit)
    await show(plan)
    await press('All sets done')

    await screen.rerender(screenFor(eventWith(planOf(calfRaise, wallSit), { title: 'New name' })))
    expect(button(/^Calf raise.*, done$/)).toBeOnTheScreen()

    await screen.rerender(screenFor(eventWith(planOf(deadBug, calfRaise))))
    expect(screen.getByText('Set 1 of 2')).toBeOnTheScreen()
    expect(button(/^Calf raise.*, not done$/)).toBeOnTheScreen()
  })

  it('starts fresh for a run kept under another key', async () => {
    const event = eventWith(planOf(calfRaise, wallSit))
    await show(event.plan)
    await press('All sets done')

    await screen.rerender(cloneElement(screenFor(event), { runKey: 'run.demo.event-2' }))
    expect(screen.getByText('Set 1 of 3')).toBeOnTheScreen()
  })

  it('stops the clock when the check-in opens', async () => {
    await show(planOf(wallSit, armCircles))
    await press('Start')
    await pass(10)
    await press('Finish and check in')
    await pass(300)

    expect(onFinish).toHaveBeenCalledWith({ routeId: 'only', doneItemIds: [] })
    expect(screen.getByRole('timer', { name: 'Hold, paused, 25 s left' })).toBeOnTheScreen()
  })
})
