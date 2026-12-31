import 'react-native-gesture-handler/jestSetup'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { act, screen, userEvent } from '@testing-library/react-native'
import * as ReactNative from 'react-native'
import { renderRouter, testRouter } from 'expo-router/testing-library'
import { useFonts } from 'expo-font'
import * as SplashScreen from 'expo-splash-screen'
import { useSession } from '@/data/session-store'
import { colors, rgb } from '@/theme/tokens'

// The router's stand-in leaves out what the gestures of the calendar ask for.
Object.assign(jest.requireMock<object>('react-native-reanimated'), { isSharedValue: () => false })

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

/** Long enough for the kept choice and the demo's answers to be read. */
async function settle(): Promise<void> {
  await act(() => jest.advanceTimersByTimeAsync(100))
}

async function openApp(initialUrl = '/'): Promise<void> {
  await renderRouter('./src/app', { initialUrl })
  await settle()
}

/** As the phone is after the demo was started and the app closed. */
async function chooseDemo(): Promise<void> {
  await useSession.getState().startDemo()
  useSession.setState({ mode: 'starting' })
}

afterEach(() => jest.restoreAllMocks())

beforeEach(async () => {
  jest.clearAllMocks()
  mockUseFonts.mockReturnValue([true, null])
  await AsyncStorage.clear()
  await chooseDemo()
})

describe('the app', () => {
  it('has five tabs, each with a role and a name, and starts on Today', async () => {
    await openApp()

    for (const name of TABS) {
      expect(screen.getByRole('button', { name: spoken(name) })).toBeOnTheScreen()
    }
    expect(screen.getByRole('button', { name: spoken('Today') })).toBeSelected()
    expect(await screen.findByText('Morning stretch')).toBeOnTheScreen()
  })

  it('leaves the word "tab" to Android, whose tabs have that role', async () => {
    jest.replaceProperty(ReactNative.Platform, 'OS', 'android')

    await openApp()

    expect(screen.getByLabelText('Calendar')).toBeOnTheScreen()
  })

  it('opens Calendar on the demo’s day', async () => {
    await openApp()

    await userEvent.press(screen.getByRole('button', { name: spoken('Calendar') }))
    await settle()

    expect(screen.getByRole('radio', { name: 'Day' })).toBeChecked()
    expect(screen.getByRole('button', { name: /^Morning stretch, / })).toBeOnTheScreen()
  })

  it('opens Cy on the newest chat', async () => {
    await openApp()

    await userEvent.press(screen.getByRole('button', { name: spoken('Cy') }))

    expect(screen.getByRole('header', { name: 'Cy' })).toBeOnTheScreen()
    await settle()
    expect(screen.getByLabelText('You: When can I take a walk today?')).toBeOnTheScreen()
  })

  it.each(['light', 'dark'] as const)(
    'colours the selected tab as foreground and the others as muted in %s',
    async (scheme) => {
      jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue(scheme)

      await openApp()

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

  it('shows the made-up habits on Habits, marked as the demo', async () => {
    await openApp()

    await userEvent.press(screen.getByRole('button', { name: spoken('Habits') }))
    await settle()

    expect(screen.getByRole('header', { name: 'Habits' })).toBeOnTheScreen()
    expect(screen.getByText(/done this week\.$/)).toBeOnTheScreen()
    expect(screen.getByLabelText(/^Read a chapter: /)).toBeOnTheScreen()
    expect(screen.getByText('Demo')).toBeOnTheScreen()
    expect(screen.queryByText('Not here yet')).toBeNull()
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
  it('keeps the splash screen up until it knows whether anyone is signed in', async () => {
    let answer!: (kept: string | null) => void
    const kept = new Promise<string | null>((resolve) => (answer = resolve))
    jest.mocked(AsyncStorage.getItem).mockReturnValueOnce(kept)

    await openApp()

    expect(screen.queryByRole('button')).toBeNull()
    expect(SplashScreen.hideAsync).not.toHaveBeenCalled()

    answer(null)
    await settle()
    expect(screen.getByRole('button', { name: 'Try the demo' })).toBeOnTheScreen()
    expect(SplashScreen.hideAsync).toHaveBeenCalled()
  })
})

describe('signing in', () => {
  it('comes first on a new phone, and the demo opens the tabs', async () => {
    await AsyncStorage.clear()
    await openApp()
    expect(screen.queryByRole('button', { name: spoken('Today') })).toBeNull()
    expect(SplashScreen.hideAsync).toHaveBeenCalled()

    await userEvent.press(screen.getByRole('button', { name: 'Try the demo' }))
    await settle()

    expect(screen.getByRole('button', { name: spoken('Today') })).toBeSelected()
    expect(screen.queryByRole('button', { name: 'Try the demo' })).toBeNull()
  })

  it('comes back after the demo is left, which can then be started again', async () => {
    await openApp()
    await userEvent.press(screen.getByRole('button', { name: spoken('Me') }))
    await userEvent.press(screen.getByRole('button', { name: 'Leave demo' }))
    await settle()

    expect(screen.queryByRole('button', { name: spoken('Today') })).toBeNull()
    expect(await AsyncStorage.getAllKeys()).toEqual([])

    await userEvent.press(screen.getByRole('button', { name: 'Try the demo' }))
    await settle()
    expect(screen.getByRole('button', { name: spoken('Today') })).toBeSelected()
    expect(screen.getByText('Morning stretch')).toBeOnTheScreen()
  })

  it('cannot be walked around with a link into the app', async () => {
    await AsyncStorage.clear()
    await openApp('/session/e1')
    expect(screen.getByRole('button', { name: 'Try the demo' })).toBeOnTheScreen()
  })
})

describe('a session', () => {
  it('goes back to the screen it was opened from', async () => {
    await openApp()
    await userEvent.press(screen.getByRole('button', { name: spoken('Calendar') }))
    await testRouter.push('/session/e1')
    await settle()
    expect(screen.getByRole('header', { name: 'Session' })).toBeOnTheScreen()

    await userEvent.press(screen.getByRole('button', { name: 'Go back' }))
    await settle()

    expect(screen.queryByRole('header', { name: 'Session' })).toBeNull()
    expect(screen.getByRole('radio', { name: 'Day' })).toBeOnTheScreen()
  })

  it('goes back to Today when a link opened it', async () => {
    await openApp('/session/e1')
    expect(screen.getByRole('header', { name: 'Session' })).toBeOnTheScreen()

    await userEvent.press(screen.getByRole('button', { name: 'Go back' }))
    await settle()

    expect(screen.queryByRole('header', { name: 'Session' })).toBeNull()
    expect(screen.getByRole('button', { name: spoken('Today') })).toBeSelected()
  })
})

describe('friends', () => {
  const press = async (name: string | RegExp): Promise<void> => {
    await userEvent.press(screen.getByRole('button', { name }))
    await settle()
  }

  it("goes from Me to the friends and to one's week, and back the same way", async () => {
    await openApp()
    await press(spoken('Me'))
    await press('Friends, 1 request waiting')
    expect(screen.getByText('Requests to you')).toBeOnTheScreen()
    await press('Robin Vale, @robinv')
    expect(screen.getByRole('header', { name: 'Robin Vale' })).toBeOnTheScreen()
    expect(screen.getByRole('button', { name: /^Market day, All day/ })).toBeOnTheScreen()
    await press('Back')
    expect(screen.getByText('Requests to you')).toBeOnTheScreen()
    await press('Back')
    expect(screen.getByText('Version 0.1.0')).toBeOnTheScreen()
  })

  it('is back at the list, without the friend, after one is removed', async () => {
    await openApp('/friends')
    await press('Robin Vale, @robinv')
    await press('Remove friend')
    await act(() => jest.advanceTimersByTimeAsync(1_000))
    await press('Remove')
    expect(screen.getByRole('header', { name: 'Friends' })).toBeOnTheScreen()
    expect(screen.queryByText('Robin Vale')).toBeNull()
    await press('Back')
    expect(screen.getByRole('button', { name: spoken('Me') })).toBeSelected()
  })

  it("goes to the list from a week that a link opened, and shows no stranger's", async () => {
    await openApp('/friends/nobody')
    expect(screen.getByText("This week can't be shown.")).toBeOnTheScreen()
    await press('Go back')
    expect(screen.getByText('Requests to you')).toBeOnTheScreen()
  })

  it('needs someone who is signed in', async () => {
    await AsyncStorage.clear()
    await openApp('/friends')
    expect(screen.getByRole('button', { name: 'Try the demo' })).toBeOnTheScreen()
  })
})
