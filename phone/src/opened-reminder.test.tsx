import 'react-native-gesture-handler/jestSetup'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { act, screen, userEvent } from '@testing-library/react-native'
import { Alert } from 'react-native'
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

const wait = (ms = 200): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))

async function reminderOf(title: string): Promise<OpenedNotification> {
  const week = await createDemoSource().getSchedule(RANGE)
  if (!week.ok) throw new Error('No week')
  const event = week.data.events.find((one) => one.title === title && one.checkIn === null)
  return { mode: 'demo', eventId: event!.id }
}

async function openApp(): Promise<ReturnType<typeof renderRouter>> {
  const app = renderRouter('./src/app', { initialUrl: '/' })
  await app
  await wait()
  return app
}

async function tap(title: string): Promise<void> {
  const opened = await reminderOf(title)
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
