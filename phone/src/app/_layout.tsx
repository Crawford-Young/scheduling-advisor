import '../../global.css'
import { useEffect, type ReactElement } from 'react'
import { useFonts } from 'expo-font'
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router'
import * as SplashScreen from 'expo-splash-screen'
import { StatusBar } from 'expo-status-bar'
import { Geist_400Regular } from '@expo-google-fonts/geist/400Regular'
import { Geist_500Medium } from '@expo-google-fonts/geist/500Medium'
import { Geist_600SemiBold } from '@expo-google-fonts/geist/600SemiBold'
import { Geist_700Bold } from '@expo-google-fonts/geist/700Bold'
import { GeistMono_500Medium } from '@expo-google-fonts/geist-mono/500Medium'
import { useSession } from '@/data/session-store'
import { useRestore } from '@/data/useRestore'
import { UnreadableScreen } from '@/features/sign-in/UnreadableScreen'
import { useTheme } from '@/theme/useTheme'

void SplashScreen.preventAutoHideAsync()

export default function RootLayout(): ReactElement | null {
  const [loaded, error] = useFonts({
    Geist_400Regular,
    Geist_500Medium,
    Geist_600SemiBold,
    Geist_700Bold,
    GeistMono_500Medium,
  })
  const { scheme, color } = useTheme()
  const mode = useSession((session) => session.mode)
  const unreadable = useRestore()
  // A font that will not load must not hold the app shut: the system font stands in.
  const ready = (loaded || error !== null) && (mode !== 'starting' || unreadable)

  useEffect(() => {
    if (ready) void SplashScreen.hideAsync()
  }, [ready])

  if (!ready) return null
  if (unreadable) return <UnreadableScreen />

  const base = scheme === 'dark' ? DarkTheme : DefaultTheme

  return (
    <ThemeProvider
      value={{
        ...base,
        colors: {
          ...base.colors,
          primary: color('foreground'),
          background: color('background'),
          card: color('background'),
          text: color('foreground'),
          border: color('border'),
        },
      }}
    >
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Protected guard={mode !== 'signed-out'}>
          <Stack.Screen name="(app)" />
        </Stack.Protected>
        <Stack.Protected guard={mode === 'signed-out'}>
          <Stack.Screen name="sign-in" />
        </Stack.Protected>
        {/* Last, so that it is never where the app starts; open to all, as a sign-in ends here. */}
        <Stack.Screen name="oauth/callback" />
      </Stack>
      <StatusBar style="auto" />
    </ThemeProvider>
  )
}
