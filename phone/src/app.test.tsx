import { act, screen, userEvent } from '@testing-library/react-native'
import * as ReactNative from 'react-native'
import { renderRouter } from 'expo-router/testing-library'
import { useFonts } from 'expo-font'
import * as SplashScreen from 'expo-splash-screen'
import { colors, rgb } from '@/theme/tokens'

jest.mock('expo-font', () => ({
  ...jest.requireActual<typeof import('expo-font')>('expo-font'),
  useFonts: jest.fn(),
}))
jest.mock('expo-splash-screen', () => ({ preventAutoHideAsync: jest.fn(), hideAsync: jest.fn() }))

// A built app reads its config from app.json; Jest has no build, so hand it the same file.
jest.mock('expo-constants', () => {
  const actual = jest.requireActual<typeof import('expo-constants')>('expo-constants')
  const { expo } = jest.requireActual<{ expo: object }>('../app.json')
  const constants = Object.create(actual.default, { expoConfig: { value: expo } }) as object
  return { ...actual, __esModule: true, default: constants }
})

const mockUseFonts = jest.mocked(useFonts)

const TABS = ['Today', 'Calendar', 'Habits', 'Cy', 'Me'] as const

/** What VoiceOver reads for a tab. */
function spoken(name: (typeof TABS)[number]): string {
  return `${name}, tab, ${TABS.indexOf(name) + 1} of 5`
}

async function openApp(): Promise<void> {
  await renderRouter('./src/app')
  await act(() => jest.runOnlyPendingTimersAsync())
}

afterEach(() => jest.restoreAllMocks())

beforeEach(() => {
  jest.clearAllMocks()
  mockUseFonts.mockReturnValue([true, null])
})

describe('the app', () => {
  it('has five tabs, each with a role and a name, and starts on Today', async () => {
    await openApp()

    for (const name of TABS) {
      expect(screen.getByRole('button', { name: spoken(name) })).toBeOnTheScreen()
    }
    expect(screen.getByRole('button', { name: spoken('Today') })).toBeSelected()
    expect(screen.getByRole('header', { name: 'Today' })).toBeOnTheScreen()
    expect(screen.getByText('Not here yet')).toBeOnTheScreen()
  })

  it('leaves the word "tab" to Android, whose tabs have that role', async () => {
    jest.replaceProperty(ReactNative.Platform, 'OS', 'android')

    await openApp()

    expect(screen.getByLabelText('Calendar')).toBeOnTheScreen()
  })

  it.each(['Calendar', 'Habits', 'Cy'] as const)(
    'opens %s, which is not here yet',
    async (name) => {
      await openApp()

      await userEvent.press(screen.getByRole('button', { name: spoken(name) }))

      expect(screen.getByRole('header', { name })).toBeOnTheScreen()
      expect(screen.getByText('Not here yet')).toBeOnTheScreen()
    },
  )

  it.each(['light', 'dark'] as const)(
    'colours the selected tab as foreground and the others as muted in %s',
    async (scheme) => {
      jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue(scheme)

      await openApp()

      // The label "Today" is in the tree twice: the screen's heading and the tab's own label.
      expect(screen.getAllByText('Today').at(-1)).toHaveStyle({
        color: rgb(colors[scheme].foreground),
      })
      expect(screen.getAllByText('Calendar').at(-1)).toHaveStyle({
        color: rgb(colors[scheme]['muted-foreground']),
      })
    },
  )

  it('gives the tab labels a line tall enough for their descenders', async () => {
    await openApp()

    expect(screen.getAllByText('Cy').at(-1)).toHaveStyle({ fontSize: 11, lineHeight: 16 })
  })

  it.each([
    ['normal', 1, 58],
    ['large', 1.25, 62],
    ['the largest', 3, 64.4],
  ])('fits the tab bar to %s text, under a top border', async (_size, fontScale, height) => {
    jest
      .spyOn(ReactNative.Dimensions, 'get')
      .mockReturnValue({ width: 390, height: 844, scale: 2, fontScale })

    await openApp()

    const [list] = screen.container.queryAll((node) => node.props.role === 'tablist')
    expect(list?.parent).toHaveStyle({ height, borderTopWidth: 1 })
    expect(screen.getAllByText('Cy').at(-1)).toHaveProp('maxFontSizeMultiplier', 1.4)
  })

  it('shows the app version on Me', async () => {
    await openApp()

    await userEvent.press(screen.getByRole('button', { name: spoken('Me') }))

    expect(screen.getByRole('header', { name: 'Me' })).toBeOnTheScreen()
    expect(screen.getByText('Version 0.1.0')).toBeOnTheScreen()
  })

  it('keeps the splash screen up until the fonts are ready', async () => {
    mockUseFonts.mockReturnValue([false, null])

    await openApp()

    expect(screen.queryByRole('button', { name: spoken('Today') })).toBeNull()
    expect(SplashScreen.hideAsync).not.toHaveBeenCalled()
  })

  it('opens with the system font when the fonts fail', async () => {
    mockUseFonts.mockReturnValue([false, new Error('no font')])

    await openApp()

    expect(screen.getByRole('button', { name: spoken('Today') })).toBeOnTheScreen()
    expect(SplashScreen.hideAsync).toHaveBeenCalled()
  })
})
