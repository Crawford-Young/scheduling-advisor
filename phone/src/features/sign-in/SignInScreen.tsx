import type { ReactElement } from 'react'
import { Platform, ScrollView, Text, View } from 'react-native'
import Constants, { ExecutionEnvironment } from 'expo-constants'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Button } from '@/components/Button'
import { useSession } from '@/data/session-store'
import { noticeText } from './notice-text'

/** Why this copy of the app can't sign in, or null when it can. */
function whyDemoOnly(): string | null {
  if (Platform.OS === 'web') {
    return 'The browser version shows the demo only. Its events are made up.'
  }
  // The browser comes back to an address that only the installed app has.
  if (
    Platform.OS === 'android' &&
    Constants.executionEnvironment === ExecutionEnvironment.StoreClient
  ) {
    return 'Signing in does not work in Expo Go on Android. Install the Cybond app file (APK) to sign in. Until then, you can look around with made-up events.'
  }
  return null
}

export function SignInScreen(): ReactElement {
  const insets = useSafeAreaInsets()
  const { notice, signingIn, signIn, startDemo } = useSession()
  const demoOnly = whyDemoOnly()

  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="grow justify-center gap-6 px-6"
      contentContainerStyle={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
    >
      <Text accessibilityRole="header" className="font-sans-bold text-3xl text-foreground">
        Cybond
      </Text>
      <Text className="font-sans text-base text-muted-foreground">
        {demoOnly ?? 'Sign in to see your own calendar, or look around with made-up events.'}
      </Text>
      {notice === null ? null : (
        <View className="rounded-lg border border-border bg-surface p-4">
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="font-sans text-base text-foreground"
          >
            {noticeText(notice)}
          </Text>
        </View>
      )}
      <View className="gap-3">
        {demoOnly === null ? (
          <Button
            label={signingIn ? 'Signing in…' : 'Sign in with Cybond'}
            busy={signingIn}
            onPress={() => void signIn()}
          />
        ) : null}
        <Button
          label="Try the demo"
          look={demoOnly === null ? 'outline' : 'solid'}
          onPress={() => void startDemo()}
        />
      </View>
    </ScrollView>
  )
}
