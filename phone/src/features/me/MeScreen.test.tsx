import { act, render, screen, userEvent } from '@testing-library/react-native'
import { router } from 'expo-router'
import { Alert } from 'react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { DataProvider } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import type { ApiResult, CybondSource } from '@/data/source'
import { describeStays } from '@/data/testing-stays'
import { createDemoSource } from '@/demo/demo-source'
import type { FriendRequest, Friends, Profile } from '@/pure/types'
import { useReminders } from '@/features/reminders/useReminders'
import { createMemoryStore } from '@/storage/key-value'

import { MeScreen } from './MeScreen'

const mockConstants: { expoConfig: { version: string } | null } = { expoConfig: null }

jest.mock('expo-router', () => ({ router: { navigate: jest.fn() } }))
jest.mock('@/auth/phone-auth', () => ({ getPhoneAuth: jest.fn() }))
jest.mock('@/features/reminders/useReminders', () => ({ useReminders: jest.fn() }))
jest.mock('expo-constants', () => ({
  __esModule: true,
  get default() {
    return mockConstants
  },
}))

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
}
const PROFILE: Profile = {
  name: 'Sam',
  timeZone: 'Etc/UTC',
  massUnit: 'kg',
  distanceUnit: 'km',
  use24h: true,
}
const signOut = jest.fn(async () => undefined)

const requests = (count: number): Friends => ({
  friends: [],
  incoming: Array.from({ length: count }, (_, index): FriendRequest => ({
    friendshipId: `r${index}`,
    name: 'Ash Rowan',
    username: null,
    image: null,
    requestedAt: '2027-01-01T00:00:00.000Z',
  })),
  outgoing: [],
})

async function renderMe(
  profile?: ApiResult<Profile>,
  friends: ApiResult<Friends> = { ok: true, data: requests(1) },
): Promise<void> {
  const makeSource = ({ timeZone }: { readonly timeZone: string }): CybondSource => {
    const demo = createDemoSource({ timeZone })
    return profile === undefined
      ? demo
      : { ...demo, getProfile: async () => profile, getFriends: async () => friends }
  }
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <DataProvider
        mode={profile === undefined ? 'demo' : 'live'}
        makeSource={makeSource}
        store={createMemoryStore()}
      >
        <MeScreen />
      </DataProvider>
    </SafeAreaProvider>,
  )
  // The profile comes in.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
}

beforeEach(() => {
  mockConstants.expoConfig = { version: '9.8.7' }
  signOut.mockClear()
  jest.mocked(useReminders).mockReturnValue({
    available: true,
    on: false,
    allowed: 'yes',
    turnOn: async () => undefined,
    turnOff: async () => undefined,
  })
  useSession.setState({ mode: 'demo', signingOut: false, signOut })
})
afterEach(() => jest.restoreAllMocks())

describe('MeScreen', () => {
  it('shows the version from the app config', async () => {
    await renderMe()
    expect(screen.getByText('Version 9.8.7')).toBeOnTheScreen()
  })

  it('leaves the version line out when the config has none', async () => {
    mockConstants.expoConfig = null
    await renderMe()
    expect(screen.queryByText(/^Version/)).toBeNull()
  })

  it('says that this is the demo, and leaves it', async () => {
    await renderMe()
    expect(screen.getByText(/^This is the demo\./)).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()

    await userEvent.press(screen.getByRole('button', { name: 'Leave demo' }))

    expect(useSession.getState().mode).toBe('signed-out')
  })
})

it.each([
  ['the demo', 'demo', 'Leave demo'],
  ['a signed-in person', 'signed-in', 'Sign out'],
] as const)(
  'has friends, reminders and the way out for %s, in that order',
  async (_who, mode, leave) => {
    useSession.setState({ mode })
    await renderMe(mode === 'demo' ? undefined : { ok: true, data: PROFILE })

    const row = screen.getByRole('switch', { name: 'Reminders on this phone' })
    const named = screen.container.queryAll((node) => node.props.accessibilityLabel !== undefined)
    expect(row).toBeOnTheScreen()
    expect(named.map(({ props }) => props.accessibilityLabel as string)).toEqual([
      'Friends, 1 request waiting',
      'Reminders on this phone',
      leave,
    ])
  },
)

describe('MeScreen, signed in', () => {
  beforeEach(() => useSession.setState({ mode: 'signed-in' }))

  it.each([
    [0, 'Friends'],
    [1, 'Friends, 1 request waiting'],
    [2, 'Friends, 2 requests waiting'],
  ])('opens the friends, with %d requests waiting', async (count, name) => {
    await renderMe({ ok: true, data: PROFILE }, { ok: true, data: requests(count) })
    await userEvent.press(screen.getByRole('button', { name }))
    expect(router.navigate).toHaveBeenCalledWith('/friends')
  })

  it('has the way to the friends, and to sign out, when they did not load', async () => {
    await renderMe({ ok: true, data: PROFILE }, { ok: false, error: { kind: 'refused' } })
    expect(screen.getByRole('button', { name: 'Friends' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled()
  })

  it('shows who is signed in, and the version', async () => {
    await renderMe({ ok: true, data: PROFILE })
    expect(await screen.findByText('Sam')).toBeOnTheScreen()
    expect(screen.getByText('Version 9.8.7')).toBeOnTheScreen()
    expect(screen.queryByText(/demo/)).toBeNull()
  })

  it.each([
    ['has no name', { ok: true, data: { ...PROFILE, name: null } }],
    ['did not load', { ok: false, error: { kind: 'refused' } }],
  ] as const)('can still be left when the profile %s', async (_why, profile) => {
    await renderMe(profile)
    expect(await screen.findByText('You are signed in.')).toBeOnTheScreen()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled()
  })

  it('asks before it signs out', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
    await renderMe({ ok: true, data: PROFILE })
    await userEvent.press(screen.getByRole('button', { name: 'Sign out' }))
    expect(signOut).not.toHaveBeenCalled()

    const [title, , buttons] = alert.mock.calls[0]!
    expect(title).toBe('Sign out of Cybond on this phone?')
    expect(buttons).toMatchObject([
      { text: 'Cancel', style: 'cancel' },
      { text: 'Sign out', style: 'destructive' },
    ])
    expect(buttons![0]!.onPress).toBeUndefined()
    await act(async () => void buttons![1]!.onPress!())
    expect(signOut).toHaveBeenCalledTimes(1)
  })

  it('is busy while it signs out', async () => {
    useSession.setState({ signingOut: true })
    await renderMe({ ok: true, data: PROFILE })
    const button = screen.getByRole('button', { name: 'Signing out…' })
    expect(button).toBeBusy()
    expect(button).toBeDisabled()
  })
})

const NOW = Date.parse('2027-01-05T12:00:00.000Z')

describeStays({
  name: 'Me',
  screen: <MeScreen />,
  saved: { friends: requests(2), profile: PROFILE },
  savedAtMs: NOW - 60_000,
  nowMs: NOW,
  stays: ['Friends, 2 requests waiting', 'Leave demo'],
  freshWhen: [
    'only the week fails',
    'only the profile fails',
    'only the habits fail',
    'only the habits hang',
    "only a friend's week fails",
  ],
})
