import { render, screen, userEvent } from '@testing-library/react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { useSession } from '@/data/session-store'

import { SignInScreen } from './SignInScreen'

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
}

it('says that signing in comes next, and starts the demo', async () => {
  useSession.setState({ mode: 'signed-out' })
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <SignInScreen />
    </SafeAreaProvider>,
  )
  expect(screen.getByRole('header', { name: 'Cybond' })).toBeOnTheScreen()
  expect(screen.getByText(/^Signing in comes next\./)).toBeOnTheScreen()

  await userEvent.press(screen.getByRole('button', { name: 'Try the demo' }))

  expect(useSession.getState().mode).toBe('demo')
})
