import AsyncStorage from '@react-native-async-storage/async-storage'
import { act, screen, userEvent } from '@testing-library/react-native'
import { Alert, BackHandler, Platform } from 'react-native'
import { focusManager } from '@tanstack/react-query'
import { renderRouter } from 'expo-router/testing-library'
import type { ApiFailure, CybondSource } from '@/data/source'
import { useSession } from '@/data/session-store'
import { createDemoSource } from '@/demo/demo-source'
import type { EventDetail } from '@/pure/types'

jest.mock('expo-font', () => ({
  ...jest.requireActual<typeof import('expo-font')>('expo-font'),
  useFonts: () => [true, null],
}))
jest.mock('expo-splash-screen', () => ({ preventAutoHideAsync: jest.fn(), hideAsync: jest.fn() }))
jest.mock('expo-keep-awake', () => ({
  activateKeepAwakeAsync: jest.fn(async () => undefined),
  deactivateKeepAwake: jest.fn(async () => undefined),
}))
jest.mock('@/demo/demo-source', () => ({ createDemoSource: jest.fn() }))

// The router's test library puts an empty module in its place. Nothing moves here.
Object.assign(jest.requireMock<object>('react-native-reanimated'), { useReducedMotion: () => true })

const { createDemoSource: makeDemo } =
  jest.requireActual<typeof import('@/demo/demo-source')>('@/demo/demo-source')

const STRENGTH = 'Strength at home'
const READ = 'Read a chapter'
const EXERCISES = ['Warm up', 'Squat', 'Side plank', 'Step ups', 'Finisher'] as const
/** A Tuesday. */
const at = (hour: number, minute = 0): Date => new Date(2027, 0, 5, hour, minute)

/** What the app asks. A test replaces an answer; the rest is the demo's. */
let source: CybondSource
let alert: jest.SpyInstance<void, Parameters<typeof Alert.alert>>

const wait = (ms = 100): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))

async function openApp(initialUrl = '/'): Promise<void> {
  await renderRouter('./src/app', { initialUrl })
  await wait()
}

async function press(name: string | RegExp): Promise<void> {
  // Closer to the tap before it, it would be taken for the same tap.
  await wait(500)
  await userEvent.press(screen.getByRole('button', { name }))
  await wait()
}

const choose = async (name: string): Promise<void> => {
  await userEvent.press(screen.getByRole('radio', { name }))
}

const has = (role: 'button' | 'header', name: string | RegExp): boolean =>
  screen.queryByRole(role, { name }) !== null

/** From Today to the first exercise of the longer version. */
async function startStrength(): Promise<void> {
  await openApp()
  await press(`Open session, ${STRENGTH}`)
  await press(/^Full/)
}

async function openForm(): Promise<void> {
  await startStrength()
  await press('Mark done')
  await press('Finish and check in')
}

async function openDayForm(): Promise<void> {
  jest.setSystemTime(at(20, 40))
  source = makeDemo()
  await openApp()
  await press(`Check in, ${READ}`)
}

const failSaving = (error: ApiFailure): jest.SpyInstance =>
  jest.spyOn(source, 'saveCheckIn').mockResolvedValue({ ok: false, error })
const failLoading = (error: ApiFailure): jest.SpyInstance =>
  jest.spyOn(source, 'getEvent').mockResolvedValue({ ok: false, error })

/** Presses a button of the question that is up. */
async function answerAlert(text: string): Promise<void> {
  const buttons = alert.mock.calls.at(-1)?.[2] ?? []
  await act(async () => void buttons.find((button) => button.text === text)?.onPress?.())
  await wait()
}

/** Whether an iPhone's swipe leaves the screen on top. */
function canSwipeBack(): boolean {
  const screens = screen.container.queryAll(
    (node) => typeof node.props.gestureEnabled === 'boolean',
  )
  return screens.at(-1)?.props.gestureEnabled !== false
}

beforeEach(async () => {
  jest.useFakeTimers()
  jest.setSystemTime(at(17, 0))
  jest.mocked(createDemoSource).mockImplementation(() => source)
  source = makeDemo()
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
  await AsyncStorage.clear()
  await useSession.getState().startDemo()
})

afterEach(() => jest.restoreAllMocks())

describe('a session with a plan', () => {
  it('goes from Today through the exercises and the check-in, back to a Today that shows it', async () => {
    const save = jest.spyOn(source, 'saveCheckIn')
    await startStrength()
    expect(screen.getByRole('header', { name: STRENGTH })).toBeOnTheScreen()
    expect(screen.getByText('5:30 to 6:30 PM')).toBeOnTheScreen()
    expect(canSwipeBack()).toBe(true)
    for (const name of EXERCISES) {
      expect(screen.getByRole('header', { name })).toBeOnTheScreen()
      await press(name === 'Squat' ? 'All sets done' : 'Mark done')
    }

    await press('Finish and check in')
    expect(screen.getByRole('header', { name: 'Check in' })).toBeOnTheScreen()
    expect(screen.getByRole('radio', { name: 'Done' })).toBeChecked()
    expect(canSwipeBack()).toBe(false)
    const tap = new Date().toISOString()
    await press('Save')

    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0]?.[1]).toMatchObject({ kind: 'session', routeId: 'full' })
    const { checkedInAt } = save.mock.calls[0]![1]
    expect(Date.parse(checkedInAt) - Date.parse(tap)).toBeLessThan(1_000)
    expect(screen.getByRole('header', { name: "That's 2 of 3" })).toBeOnTheScreen()
    expect(screen.getByText('One more fits on Thursday at 5:30 PM.')).toBeOnTheScreen()
    expect(screen.getByLabelText(`Next, ${READ}, 9:00 PM`)).toBeOnTheScreen()
    await wait(2_000)
    expect(screen.getByRole('header', { name: "That's 2 of 3" })).toBeOnTheScreen()

    await press('Back to Today')
    expect(screen.getByLabelText(new RegExp(`^${STRENGTH}, done at 5:0\\d PM`))).toBeOnTheScreen()
    expect(has('button', `Open session, ${STRENGTH}`)).toBe(false)
    const kept = await AsyncStorage.getAllKeys()
    expect(kept.filter((key) => key.includes('run'))).toEqual([])
  })

  it('keeps the count on the last screen when only the habits fail to load again', async () => {
    await openForm()
    const load = jest
      .spyOn(source, 'getHabits')
      .mockResolvedValue({ ok: false, error: { kind: 'server', status: 500 } })
    await choose('Done')
    await press('Save')
    await wait(10_000)
    expect(load).toHaveBeenCalled()
    expect(has('header', "That's 2 of 3")).toBe(true)
  })

  it('goes on where it was when the app was closed in the middle', async () => {
    await startStrength()
    await press('Mark done')
    await press('Set done')
    expect(screen.getByRole('timer', { name: /^Rest, / })).toBeOnTheScreen()

    await screen.unmount()
    await openApp()
    await press(`Open session, ${STRENGTH}`)

    expect(screen.getByRole('header', { name: 'Squat' })).toBeOnTheScreen()
    expect(screen.getByRole('button', { name: /^Warm up, .*, done$/ })).toBeOnTheScreen()
    expect(screen.getByRole('timer', { name: /^Rest, / })).toBeOnTheScreen()
  })

  it('goes back from the check-in to the exercises, as they were', async () => {
    await openForm()

    await press('Back')

    expect(alert).not.toHaveBeenCalled()
    expect(screen.getByRole('header', { name: 'Squat' })).toBeOnTheScreen()
    expect(screen.getByRole('button', { name: /^Warm up, .*, done$/ })).toBeOnTheScreen()
    await press('Back')
    expect(has('button', `Open session, ${STRENGTH}`)).toBe(true)
  })
})

it('goes on with a session of the demo at midnight, when its week is made anew', async () => {
  jest.setSystemTime(at(23, 58))
  source = makeDemo()
  jest.mocked(createDemoSource).mockImplementation(() => makeDemo())
  const day = await source.getSchedule({ from: '2027-01-05', to: '2027-01-05' })
  const id = day.ok ? day.data.events.find(({ title }) => title === STRENGTH)?.id : undefined
  await openApp(`/session/${id}`)
  await press(/^Full/)
  await press('Mark done')
  const progress = () => screen.getByRole('progressbar', { name: 'Exercises done' })
  expect(progress()).toHaveAccessibilityValue({ now: 1 })

  await wait(180_000)
  // Back from another app, the event is loaded again, with the new day.
  await act(async () => focusManager.setFocused(false))
  await wait(600_000)
  await act(async () => focusManager.setFocused(true))
  await wait(1_500)
  await act(async () => focusManager.setFocused(undefined))
  expect(progress()).toHaveAccessibilityValue({ now: 1 })
})

describe('a plan that changes while the check-in is open', () => {
  type Items = NonNullable<EventDetail['plan']>['routes'][number]['items']
  const added = (items: Items): Items => [{ ...items[1]!, id: 'new', name: 'New step' }, ...items]
  const swapped = ([first, second, ...rest]: Items): Items => [second!, first!, ...rest]

  it.each([
    ['a step added', added],
    ['two swapped', swapped],
  ])('sends exactly what the person saw: %s', async (_, change) => {
    await openForm()
    await userEvent.clear(screen.getByLabelText('Squat, set 1, reps'))
    await userEvent.type(screen.getByLabelText('Squat, set 1, reps'), '7')
    const getEvent = source.getEvent
    const load = jest.spyOn(source, 'getEvent').mockImplementation(async (id) => {
      const loaded = await getEvent(id)
      if (!loaded.ok || loaded.data.plan === null) return loaded
      const { plan } = loaded.data
      const routes = plan.routes.map((route) => ({ ...route, items: change(route.items) }))
      return { ok: true, data: { ...loaded.data, plan: { ...plan, routes } } }
    })
    // Back in the app after more than a minute, which loads the event again.
    await wait(61_000)
    await act(async () => focusManager.setFocused(false))
    await act(async () => focusManager.setFocused(true))
    await wait()
    expect(load).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('New step')).toBeNull()

    const save = jest.spyOn(source, 'saveCheckIn')
    await choose('Done')
    await press('Save')

    const request = save.mock.calls[0]![1]
    const results = request.kind === 'session' ? request.results : []
    expect(results.map(({ itemId }) => itemId)).toEqual([
      'warm-up',
      'squat',
      'side-plank',
      'intervals',
      'circuit',
    ])
    expect(results[1]).toMatchObject({ actual: { kind: 'sets', reps: [7, 8, 8] } })
  })
})

describe('an event without a plan', () => {
  it('goes straight to the check-in, and then to Today', async () => {
    await openDayForm()
    expect(canSwipeBack()).toBe(false)
    await choose('Did it')

    await press('Save')
    // Its habit has no weekly target to count to, and nothing else is left today.
    expect(screen.getByRole('header', { name: "That's done" })).toBeOnTheScreen()
    expect(screen.getByText('The next one is tomorrow at 9:00 PM.')).toBeOnTheScreen()

    await press('Back to Today')
    expect(screen.getByLabelText(new RegExp(`^${READ}, done at 8:4\\d PM`))).toBeOnTheScreen()
  })

  it('says so when a newer check-in stays', async () => {
    await openDayForm()
    jest.spyOn(source, 'saveCheckIn').mockResolvedValue({
      ok: true,
      data: {
        outcome: 'kept_newer',
        checkIn: {
          kind: 'day',
          answer: 'didnt',
          note: null,
          checkedInAt: at(20, 50).toISOString(),
        },
      },
    })
    await choose('Did it')

    await press('Save')

    expect(screen.getByRole('header', { name: 'Checked in' })).toBeOnTheScreen()
    expect(
      screen.getByText('This event already had a newer check-in, and that one stays.'),
    ).toBeOnTheScreen()
  })

  it('asks before it leaves what was entered', async () => {
    await openDayForm()
    await choose('Did it')

    await press('Back')
    expect(alert).toHaveBeenCalledTimes(1)
    expect(has('header', 'Check in')).toBe(true)

    await answerAlert('Leave')
    expect(has('header', 'Check in')).toBe(false)
    expect(has('button', `Check in, ${READ}`)).toBe(true)
  })

  it("asks on Android's back button too", async () => {
    jest.replaceProperty(Platform, 'OS', 'android')
    const handlers: Parameters<typeof BackHandler.addEventListener>[1][] = []
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_, handler) => {
      handlers.push(handler)
      return { remove: () => void handlers.splice(handlers.indexOf(handler), 1) }
    })
    await openDayForm()
    await choose('Did it')

    // Android asks the last one first.
    await act(async () => void handlers.at(-1)?.({} as never))

    expect(alert).toHaveBeenCalledTimes(1)
    expect(has('header', 'Check in')).toBe(true)
  })
})

describe('a check-in that is not saved', () => {
  it('keeps the form as typed, and the session', async () => {
    await openForm()
    const failing = failSaving({ kind: 'server', status: 500 })
    await choose('Done')
    await userEvent.type(screen.getByLabelText('Squat, set 1, reps'), '1')
    const typed = screen.getByLabelText('Squat, set 1, reps').props.value as string

    await press('Save')

    expect(screen.getByText(/^This phone couldn't save it/)).toBeOnTheScreen()
    expect(screen.getByLabelText('Squat, set 1, reps')).toHaveDisplayValue(typed)
    const kept = await AsyncStorage.getAllKeys()
    expect(kept.filter((key) => key.startsWith('cybond.run.demo.2027-01-05.'))).toHaveLength(1)

    failing.mockRestore()
    await press('Save')
    expect(has('header', "That's 2 of 3")).toBe(true)
  })

  it('shows one that was refused for good, and loads the event again', async () => {
    await openForm()
    failSaving({ kind: 'refused', status: 409, code: 'plan_mismatch' })
    const load = jest.spyOn(source, 'getEvent')
    await choose('Done')

    await press('Save')

    expect(screen.getByRole('header', { name: 'Check-in not accepted' })).toBeOnTheScreen()
    expect(screen.getByText(/^The plan changed/)).toBeOnTheScreen()
    expect(screen.getByText('Squat')).toBeOnTheScreen()
    expect(load).toHaveBeenCalledTimes(1)
    expect(canSwipeBack()).toBe(false)

    await press('OK')
    expect(has('button', `Open session, ${STRENGTH}`)).toBe(true)
  })

  it('shows a refused one of an event without a plan', async () => {
    await openDayForm()
    failSaving({ kind: 'refused', status: 409, code: 'session_check_in_exists' })
    await choose('Did it')
    await press('Save')

    expect(screen.getByText('Did it')).toBeOnTheScreen()
  })
})

describe('opening', () => {
  it('shows that the event is being loaded, with a way back', async () => {
    jest.spyOn(source, 'getEvent').mockReturnValue(new Promise(() => undefined))
    await openApp()
    await press(`Open session, ${STRENGTH}`)

    expect(screen.getByRole('progressbar', { name: 'Loading your session' })).toBeOnTheScreen()
    await press('Back')
    expect(has('button', `Open session, ${STRENGTH}`)).toBe(true)
  })

  it('says that an event is gone, which Today then drops', async () => {
    await openApp()
    failLoading({ kind: 'refused', status: 404, code: 'not_found' })
    jest.spyOn(source, 'getSchedule').mockImplementation(async ({ from, to }) => ({
      ok: true,
      data: { timeZone: 'UTC', from, to, events: [], truncated: false },
    }))

    await press(`Open session, ${STRENGTH}`)
    expect(screen.getByText('This event is no longer in your calendar.')).toBeOnTheScreen()
    expect(has('button', 'Try again')).toBe(false)

    await press('Go back')
    expect(has('button', `Open session, ${STRENGTH}`)).toBe(false)
  })

  it.each([
    [{ kind: 'offline' }, "You're offline, and this event isn't loaded yet."],
    [{ kind: 'unauthorized', status: 401 }, 'This event did not load.'],
  ] as const)('can be tried again after %j', async (failure, words) => {
    await openApp()
    const failing = failLoading(failure)
    await press(`Open session, ${STRENGTH}`)
    await wait(1_500)
    expect(screen.getByText(words)).toBeOnTheScreen()
    expect(has('button', 'Back')).toBe(true)

    failing.mockRestore()
    await press('Try again')

    expect(has('header', STRENGTH)).toBe(true)
  })

  it('keeps an event on the screen when a reload says it is gone', async () => {
    await startStrength()
    failLoading({ kind: 'refused', status: 404, code: 'not_found' })
    failSaving({ kind: 'refused', status: 409, code: 'clock_ahead' })
    await press('Mark done')
    await press('Finish and check in')
    await choose('Done')
    await press('Save')
    // The event was loaded again, and is gone; what was entered is still shown.
    expect(has('header', 'Check-in not accepted')).toBe(true)

    await press('OK')
    await press(`Open session, ${STRENGTH}`)
    expect(has('button', 'Go back')).toBe(true)
  })

  it('works from a link, and closes to Today', async () => {
    const day = await source.getSchedule({ from: '2027-01-05', to: '2027-01-05' })
    const id = day.ok ? day.data.events.find(({ title }) => title === READ)?.id : undefined
    await openApp(`/session/${id}`)
    await choose("Didn't")
    await press('Save')
    await press('Back to Today')

    expect(screen.getByLabelText(new RegExp(`^${READ}, not done`))).toBeOnTheScreen()
  })
})
