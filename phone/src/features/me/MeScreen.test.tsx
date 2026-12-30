import { render, screen } from '@testing-library/react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'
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
})
