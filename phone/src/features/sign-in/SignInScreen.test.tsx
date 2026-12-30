import { render, screen, userEvent } from '@testing-library/react-native'
import { ExecutionEnvironment } from 'expo-constants'
import { Platform } from 'react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { useSession } from '@/data/session-store'

import { SignInScreen } from './SignInScreen'

const mockConstants = { executionEnvironment: 'bare' }
const signIn = jest.fn(async () => undefined)

jest.mock('@/auth/phone-auth', () => ({ getPhoneAuth: jest.fn() }))
jest.mock('expo-constants', () => ({
  __esModule: true,
  ExecutionEnvironment:
    jest.requireActual<typeof import('expo-constants')>('expo-constants').ExecutionEnvironment,
  get default() {
    return mockConstants
  },
}))

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
}

async function open(): Promise<void> {
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <SignInScreen />
    </SafeAreaProvider>,
  )
}

const signInButton = () => screen.queryByRole('button', { name: 'Sign in with Cybond' })

beforeEach(() => {
  signIn.mockClear()
  mockConstants.executionEnvironment = ExecutionEnvironment.Bare
  useSession.setState({ mode: 'signed-out', signingIn: false, notice: null, signIn })
})
afterEach(() => jest.restoreAllMocks())

it('offers to sign in', async () => {
  await open()
  expect(screen.getByRole('header', { name: 'Cybond' })).toBeOnTheScreen()
  expect(screen.queryByRole('alert')).toBeNull()

  await userEvent.press(screen.getByRole('button', { name: 'Sign in with Cybond' }))

  expect(signIn).toHaveBeenCalledTimes(1)
})

it('starts the demo', async () => {
  await open()
  await userEvent.press(screen.getByRole('button', { name: 'Try the demo' }))
  expect(useSession.getState().mode).toBe('demo')
})

it('is busy while the browser is open, and takes no second tap', async () => {
  useSession.setState({ signingIn: true })
  await open()
  const button = screen.getByRole('button', { name: 'Signing in…' })
  expect(button).toBeBusy()
  expect(button).toBeDisabled()

  await userEvent.press(button)

  expect(signIn).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Try the demo' })).toBeEnabled()
})

it('says why the person is here again', async () => {
  useSession.setState({ notice: { kind: 'ended' } })
  await open()
  expect(screen.getByRole('alert')).toHaveTextContent('You were signed out. Sign in again.')
})

it('sends Expo Go on Android to the app file, because the browser cannot come back to it', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  mockConstants.executionEnvironment = ExecutionEnvironment.StoreClient
  await open()
  expect(signInButton()).toBeNull()
  expect(
    screen.getByText(/^Signing in does not work in Expo Go on Android\. Install the Cybond app/),
  ).toBeOnTheScreen()
})

it('signs in from the installed Android app, and from Expo Go on an iPhone', async () => {
  mockConstants.executionEnvironment = ExecutionEnvironment.StoreClient
  await open()
  expect(signInButton()).toBeOnTheScreen()
  await screen.unmount()

  jest.replaceProperty(Platform, 'OS', 'android')
  mockConstants.executionEnvironment = ExecutionEnvironment.Bare
  await open()
  expect(signInButton()).toBeOnTheScreen()
})

it('has only the demo in a browser, and says so', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  await open()
  expect(signInButton()).toBeNull()
  expect(screen.getByText(/^The browser version shows the demo only\./)).toBeOnTheScreen()
  expect(screen.getByRole('button', { name: 'Try the demo' })).toBeOnTheScreen()
})
