import type { ReactElement } from 'react'
import { ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Button } from '@/components/Button'
import { useSession } from '@/data/session-store'

/** In place of the whole app while the keychain keeps from it who is signed in. */
export function UnreadableScreen(): ReactElement {
  const insets = useSafeAreaInsets()
  const { restore, startOver } = useSession()

  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="grow justify-center gap-6 px-6"
      contentContainerStyle={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
    >
      <Text accessibilityRole="header" className="font-sans-bold text-3xl text-foreground">
        {"Can't read your sign-in"}
      </Text>
      <Text className="font-sans text-base text-muted-foreground">
        {
          "This phone's secure storage did not open. Try again, or restart the phone. If that does not help, sign in again."
        }
      </Text>
      <View className="gap-3">
        <Button label="Try again" onPress={() => void restore()} />
        <Button label="Sign in again" look="outline" onPress={startOver} />
      </View>
    </ScrollView>
  )
}
