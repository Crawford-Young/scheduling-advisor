import type { ReactElement } from 'react'
import { ScrollView, Text } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Button } from '@/components/Button'
import { useSession } from '@/data/session-store'

export function SignInScreen(): ReactElement {
  const insets = useSafeAreaInsets()
  const startDemo = useSession((session) => session.startDemo)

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
        Signing in comes next. Until then, you can look around with made-up events.
      </Text>
      <Button label="Try the demo" onPress={() => void startDemo()} />
    </ScrollView>
  )
}
