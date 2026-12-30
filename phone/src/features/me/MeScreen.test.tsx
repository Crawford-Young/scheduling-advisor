import { render, screen, userEvent } from '@testing-library/react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { useSession } from '@/data/session-store'
import { MeScreen } from './MeScreen'

const mockConstants: { expoConfig: { version: string } | null } = { expoConfig: null }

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

async function renderMe(): Promise<void> {
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <MeScreen />
    </SafeAreaProvider>,
  )
}

describe('MeScreen', () => {
  it('shows the version from the app config', async () => {
    mockConstants.expoConfig = { version: '9.8.7' }

    await renderMe()

    expect(screen.getByText('Version 9.8.7')).toBeOnTheScreen()
  })

  it('leaves the version line out when the config has none', async () => {
    mockConstants.expoConfig = null

    await renderMe()

    expect(screen.queryByText(/^Version/)).toBeNull()
  })
  it('says that this is the demo, and leaves it', async () => {
    useSession.setState({ mode: 'demo' })
    await renderMe()
    expect(screen.getByText(/^This is the demo\./)).toBeOnTheScreen()

    await userEvent.press(screen.getByRole('button', { name: 'Leave demo' }))

    expect(useSession.getState().mode).toBe('signed-out')
  })
})
