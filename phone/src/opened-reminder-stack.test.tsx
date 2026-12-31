/** A tapped reminder, over the app's real routes: what the stack looks like afterwards. */
import 'react-native-gesture-handler/jestSetup'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { act, screen } from '@testing-library/react-native'
import { router } from 'expo-router'
import { renderRouter } from 'expo-router/testing-library'
import { useFonts } from 'expo-font'
import { Alert } from 'react-native'

import { useSession } from '@/data/session-store'
import { createDemoSource } from '@/demo/demo-source'
import { addDays, todayIn, weekStartOf } from '@/pure/days'
import { getPhoneNotifications } from '@/features/reminders/phone-notifications'
import type { FakeNotifications } from '@/features/reminders/testing'

// The router's stand-in leaves out what the gestures of the calendar ask for.
Object.assign(jest.requireMock<object>('react-native-reanimated'), { isSharedValue: () => false })

jest.mock('expo-font', () => ({
  ...jest.requireActual<typeof import('expo-font')>('expo-font'),
  useFonts: jest.fn(),
}))
jest.mock('expo-splash-screen', () => ({ preventAutoHideAsync: jest.fn(), hideAsync: jest.fn() }))
// Made with the mock: the reminders of the demo ask for it as soon as they are imported.
jest.mock('@/features/reminders/phone-notifications', () => {
  const testing = jest.requireActual<typeof import('@/features/reminders/testing')>(
    '@/features/reminders/testing',
  )
  const fake = testing.createFakeNotifications()
  return { getPhoneNotifications: () => fake }
})
jest.mock('expo-constants', () => {
  const actual = jest.requireActual<typeof import('expo-constants')>('expo-constants')
  const { expo } = jest.requireActual<{ expo: object }>('../app.json')
  const constants = Object.create(actual.default, { expoConfig: { value: expo } }) as object
  return { ...actual, __esModule: true, default: constants }
})

async function settle(): Promise<void> {
  await act(() => jest.advanceTimersByTimeAsync(500))
}

/** An event of the demo that has no session, so its reminder leads to the calendar. */
async function calendarEvent(): Promise<string> {
  const source = createDemoSource()
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const from = weekStartOf(todayIn(Date.now(), zone))
  const answer = await source.getSchedule({ from, to: addDays(from, 6) })
  const found = answer.ok && answer.data.events.find((one) => !one.hasPlan && !one.tracked)
  if (!found) throw new Error('the demo has no such event')
  return found.id
}

interface State {
  readonly routes: readonly { readonly name: string; readonly state?: State }[]
}

/** The screens of the stack that has the tabs, bottom first. */
function stackOfTabs(state: State): readonly string[] {
  const names = state.routes.map(({ name }) => name)
  if (names.includes('(tabs)')) return names
  return state.routes.flatMap((route) => (route.state ? stackOfTabs(route.state) : []))
}

beforeEach(async () => {
  jest.useFakeTimers({ now: new Date('2027-01-05T12:00:00') })
  jest.mocked(useFonts).mockReturnValue([true, null])
  await AsyncStorage.clear()
  await useSession.getState().startDemo()
  useSession.setState({ mode: 'starting' })
})

afterEach(() => {
  jest.useRealTimers()
})

it.each([
  ['the friends', ['/friends']],
  ["a friend's week", ['/friends', '/friends/00000000-0000-4000-8009-000000000001']],
  ['a session', ['/session/e1']],
  ['a tab', ['/habits']],
])('leaves only the tabs, on the calendar, from %s', async (_from, ways) => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
  const app = await renderRouter('./src/app', { initialUrl: '/' })
  await settle()
  for (const way of ways) {
    await act(async () => router.navigate(way))
    await settle()
  }
  const eventId = await calendarEvent()
  await act(async () =>
    (getPhoneNotifications() as FakeNotifications).tap({ mode: 'demo', eventId }),
  )
  await settle()
  const leave = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === 'Leave')
  await act(async () => void leave?.onPress?.())
  await settle()
  alert.mockRestore()

  expect(screen).toHavePathname('/calendar')
  expect(stackOfTabs(app.getRouterState() as State)).toEqual(['(tabs)'])
})
