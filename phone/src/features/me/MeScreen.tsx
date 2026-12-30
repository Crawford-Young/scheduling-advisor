import type { ReactElement } from 'react'
import { Text } from 'react-native'
import Constants from 'expo-constants'
import { Button } from '@/components/Button'
import { NotHereYet } from '@/components/NotHereYet'
import { useSession } from '@/data/session-store'

export function MeScreen(): ReactElement {
  const version = Constants.expoConfig?.version
  const leave = useSession((session) => session.leave)

  return (
    <NotHereYet title="Me" line="Your account and settings will show here.">
      <Text className="py-4 text-center font-sans text-base text-foreground">
        This is the demo. Its events are made up, and nothing you do here leaves this phone.
      </Text>
      <Button label="Leave demo" look="outline" onPress={() => void leave()} />
      {version ? (
        <Text className="pt-4 font-sans text-sm text-muted-foreground">{`Version ${version}`}</Text>
      ) : null}
    </NotHereYet>
  )
}
