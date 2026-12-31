import 'react-native-gesture-handler/jestSetup'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { act, screen, userEvent } from '@testing-library/react-native'
import { Alert, BackHandler, Platform } from 'react-native'
import { renderRouter } from 'expo-router/testing-library'

import { useSession } from '@/data/session-store'
import { createDemoSource } from '@/demo/demo-source'
import {
  getPhoneNotifications,
  type OpenedNotification,
} from '@/features/reminders/phone-notifications'

// The router's stand-in leaves out what the calendar and the session ask for.
Object.assign(jest.requireMock<object>('react-native-reanimated'), {
  isSharedValue: () => false,
  useReducedMotion: () => true,
})
jest.mock('expo-font', () => ({
  ...jest.requireActual<typeof import('expo-font')>('expo-font'),
  useFonts: () => [true, null],
}))
jest.mock('expo-splash-screen', () => ({ preventAutoHideAsync: jest.fn(), hideAsync: jest.fn() }))
jest.mock('@/features/reminders/phone-notifications', () => {
  const nothing = (): Promise<void> => Promise.resolve()
  const phone = {
    allowed: () => Promise.resolve('yes'),
    ask: () => Promise.resolve('yes'),
    list: () => Promise.resolve([]),
    set: nothing,
    remove: nothing,
    removeAll: nothing,
    onOpened: jest.fn(),
  }
  return { getPhoneNotifications: () => phone }
})

const RANGE = { from: '2027-01-03', to: '2027-01-09' }
/** The tap that started the app: told as soon as somebody listens. */
let first: OpenedNotification | null
const listeners = new Set<(opened: OpenedNotification) => void>()

const NOTE = 'Note (optional)'
const wait = (ms = 200): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))

async function reminderOf(title: string, nth = 0): Promise<OpenedNotification> {
  const week = await createDemoSource().getSchedule(RANGE)
  if (!week.ok) throw new Error('No week')
  const event = week.data.events.filter((one) => one.title === title && one.checkIn === null)[nth]
  return { mode: 'demo', eventId: event!.id }
}

async function openApp(): Promise<ReturnType<typeof renderRouter>> {
  const app = renderRouter('./src/app', { initialUrl: '/' })
  await app
  await wait()
  return app
}

async function tap(title: string, nth = 0): Promise<void> {
  const opened = await reminderOf(title, nth)
  await act(async () => listeners.forEach((listener) => listener(opened)))
  await wait()
}

const press = async (name: string | RegExp): Promise<void> => {
  await wait(500)
  await userEvent.press(screen.getByRole('button', { name }))
  await wait()
}

beforeEach(async () => {
  jest.useFakeTimers()
  // A Tuesday.
  jest.setSystemTime(new Date(2027, 0, 5, 17, 0))
  first = null
  listeners.clear()
  jest.mocked(getPhoneNotifications()!.onOpened).mockImplementation((listener) => {
    listeners.add(listener)
    if (first !== null) listener(first)
    first = null
    return () => void listeners.delete(listener)
  })
  await AsyncStorage.clear()
  await useSession.getState().startDemo()
  useSession.setState({ mode: 'starting' })
})
afterEach(() => jest.restoreAllMocks())

it('starts on the session of the reminder that started the app', async () => {
  first = await reminderOf('Strength at home')
  await openApp()
  expect(screen).toHavePathname(`/session/${(await reminderOf('Strength at home')).eventId}`)
  expect(screen.getByRole('header', { name: 'Strength at home' })).toBeOnTheScreen()

  await press('Back')
  expect(screen).toHavePathname('/')
})

it('starts on the calendar with the event open, on its day', async () => {
  first = await reminderOf('Dentist')
  await openApp()
  expect(screen).toHavePathname('/calendar')
  expect(screen.getByRole('button', { name: /^Wednesday, January 6/ })).toBeSelected()
  expect(screen.getByRole('header', { name: 'Dentist' })).toBeOnTheScreen()

  await press('Close')
  await wait(1000)
  expect(screen.queryByRole('header', { name: 'Dentist' })).toBeNull()
})

it('leaves a session for the one calendar there is, once the person agrees', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
  await openApp()
  await tap('Strength at home')
  await tap('Dentist')
  expect(screen).not.toHavePathname('/calendar')

  const leave = alert.mock.calls[0]![2]!.find(({ text }) => text === 'Leave')!
  await act(async () => void leave.onPress!())
  await wait()
  expect(screen).toHavePathname('/calendar')
  expect(screen.getByRole('header', { name: 'Dentist' })).toBeOnTheScreen()
  expect(screen.container.queryAll((node) => node.props.role === 'tablist')).toHaveLength(1)
})

it('puts the details of another event away for a session', async () => {
  await openApp()
  await tap('Dentist')
  await tap('Strength at home')
  expect(screen.queryByRole('header', { name: 'Dentist' })).toBeNull()
  expect(screen.getByRole('header', { name: 'Strength at home' })).toBeOnTheScreen()
})

it('keeps a form that is open in the calendar, and shows the event after it', async () => {
  await openApp()
  await tap('Dentist')
  await press('Close')
  await press('Add event')
  await tap('Call a friend')
  expect(screen.queryByRole('header', { name: 'Call a friend' })).toBeNull()

  await press('Close')
  await wait(1000)
  expect(screen.getByRole('header', { name: 'Call a friend' })).toBeOnTheScreen()
})

it('comes back to a session that is under another, as it was left', async () => {
  await openApp()
  await tap('Read a chapter')
  await userEvent.type(screen.getByLabelText(NOTE), 'Two pages')
  await tap('Strength at home')
  expect(screen.getByRole('header', { name: 'Strength at home' })).toBeOnTheScreen()

  await tap('Read a chapter')
  expect(screen.getByLabelText(NOTE)).toHaveDisplayValue('Two pages')
  await userEvent.clear(screen.getByLabelText(NOTE))
  await press('Back')
  expect(screen.getByRole('header', { name: 'Strength at home' })).toBeOnTheScreen()
  await press('Back')
  expect(screen).toHavePathname('/')
})

it("asks only the session in front on Android's back", async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const handlers: Parameters<typeof BackHandler.addEventListener>[1][] = []
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_, handler) => {
    handlers.push(handler)
    return { remove: () => void handlers.splice(handlers.indexOf(handler), 1) }
  })
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
  const goBack = async (): Promise<void> => {
    await act(async () => void handlers.toReversed().some((handler) => handler({} as never)))
    await wait()
  }
  await openApp()
  await tap('Read a chapter')
  await userEvent.type(screen.getByLabelText(NOTE), 'Two pages')
  await tap('Strength at home')
  await goBack()
  expect(alert).not.toHaveBeenCalled()
  expect(screen.getByLabelText(NOTE)).toHaveDisplayValue('Two pages')

  await goBack()
  expect(alert).toHaveBeenCalledWith('Leave without saving?', expect.anything(), expect.anything())
})

it('goes back to the session under the one that was checked in', async () => {
  await openApp()
  await tap('Read a chapter')
  await userEvent.type(screen.getByLabelText(NOTE), 'Two pages')
  await tap('Read a chapter', 1)
  await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
  await press('Save')
  expect(screen.queryByRole('button', { name: 'Back to Today' })).toBeNull()
  await press('Back to the other session')
  expect(screen.getByLabelText(NOTE)).toHaveDisplayValue('Two pages')
})

it('shows the event after the one whose form was open and is saved', async () => {
  await openApp()
  await tap('Dentist')
  await press('Edit')
  await userEvent.type(screen.getByLabelText('Title'), ' visit')
  await tap('Call a friend')
  await press('Save')
  await press('Change it')
  await wait(1000)
  expect(screen.getByRole('header', { name: 'Call a friend' })).toBeOnTheScreen()
})
