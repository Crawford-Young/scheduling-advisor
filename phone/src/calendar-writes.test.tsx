import 'react-native-gesture-handler/jestSetup'
import { act, fireEvent, screen } from '@testing-library/react-native'
import { renderRouter } from 'expo-router/testing-library'

import { createSessionStore, type Session } from '@/data/session-store'
import type { SignedIn } from '@/data/signed-in'
import { createFakePhone, type FakePhone } from '@/data/testing'
import { at, makeEvent } from '@/features/calendar/testing'

let mockApp: SignedIn
let mockSession: ReturnType<typeof createSessionStore>

jest.mock('expo-crypto', () => ({ randomUUID: () => 'made-by-the-phone' }))
jest.mock('expo-font', () => ({
  ...jest.requireActual<typeof import('expo-font')>('expo-font'),
  useFonts: () => [true, null],
}))
jest.mock('expo-splash-screen', () => ({ preventAutoHideAsync: jest.fn(), hideAsync: jest.fn() }))
jest.mock('@/auth/phone-auth', () => ({ getPhoneAuth: jest.fn() }))
jest.mock('@/data/signed-in', () => ({
  ...jest.requireActual<typeof import('@/data/signed-in')>('@/data/signed-in'),
  getSignedIn: () => mockApp,
}))
jest.mock('@/data/session-store', () => ({
  ...jest.requireActual<typeof import('@/data/session-store')>('@/data/session-store'),
  useSession: (read: (session: Session) => unknown = (session) => session) => mockSession(read),
}))
// The router's test library puts an empty module in its place. Nothing moves here.
Object.assign(jest.requireMock<object>('react-native-reanimated'), {
  useReducedMotion: () => true,
  isSharedValue: () => false,
})
jest
  .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockImplementation(
    () => ({ timeZone: 'UTC', hourCycle: 'h12' }) as Intl.ResolvedDateTimeFormatOptions,
  )

const SWIM = makeEvent('Swim', at('15:00'), at('16:00'))
const SEEN = { startAt: SWIM.startAt, endAt: SWIM.endAt, allDay: false }

let phone: FakePhone

async function settle(): Promise<void> {
  for (let step = 0; step < 3; step += 1) await act(() => jest.advanceTimersByTimeAsync(1_000))
}

/** The last one of that name: a sheet comes after the screen it is over. */
async function press(name: string | RegExp): Promise<void> {
  await fireEvent.press(screen.getAllByRole('button', { name }).at(-1)!)
  await settle()
}

const type = (title: string): Promise<void> =>
  fireEvent.changeText(screen.getByLabelText('Title'), title)
const block = (title: string) => screen.queryByRole('button', { name: new RegExp(`^${title}`) })

beforeEach(async () => {
  jest.useFakeTimers({ now: Date.parse(at('12:05')) })
  phone = createFakePhone()
  phone.hold([SWIM])
  mockApp = phone.start()
  mockSession = createSessionStore(phone.store, () => mockApp)
  await renderRouter('./src/app', { initialUrl: '/' })
  await settle()
  await press('Sign in with Cybond')
  await press(/^Calendar, tab/)
})

afterEach(() => {
  jest.useRealTimers()
})

it('creates an event, and shows it', async () => {
  await press('Add event')
  await type('Water the plants')
  await press('Add event')

  expect(phone.writes).toEqual([
    {
      method: 'POST',
      path: '/events',
      query: {},
      body: expect.objectContaining<object>({
        id: 'made-by-the-phone',
        title: 'Water the plants',
        startAt: at('12:15'),
        endAt: at('13:00'),
      }) as object,
    },
  ])
  expect(block('Water the plants')).toBeOnTheScreen()
})

it('edits an event, and shows what it is then', async () => {
  await press(/^Swim/)
  await press('Edit')
  await type('Laps')
  await press('Save')

  expect(phone.writes).toEqual([
    {
      method: 'PATCH',
      path: '/events/Swim',
      query: {},
      body: { scope: 'event', timeSeen: SEEN, title: 'Laps' },
    },
  ])
  expect(screen.getByRole('header', { name: 'Laps' })).toBeOnTheScreen()
  await press('Close')
  expect(block('Laps')).toBeOnTheScreen()
  expect(block('Swim')).toBeNull()
})

it('deletes an event, which leaves the calendar', async () => {
  await press(/^Swim/)
  await press('Delete')
  await press('Delete event')

  expect(phone.writes).toEqual([
    { method: 'DELETE', path: '/events/Swim', query: { scope: 'event' }, body: undefined },
  ])
  expect(screen.queryByRole('header', { name: 'Swim' })).toBeNull()
  expect(block('Swim')).toBeNull()
})

it.each(['a new event', 'an event'])('signs out with the form of %s open', async (form) => {
  if (form === 'an event') {
    await press(/^Swim/)
    await press('Edit')
  } else await press('Add event')
  await type('Water the plants')

  await act(() => mockSession.getState().signOut())
  await settle()

  expect(mockSession.getState().mode).toBe('signed-out')
  expect(screen.getByRole('button', { name: 'Sign in with Cybond' })).toBeOnTheScreen()
  expect(screen.queryByLabelText('Title')).toBeNull()
  expect(phone.writes).toEqual([])
})
