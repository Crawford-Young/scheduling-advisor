import type { ReactElement } from 'react'
import { Text } from 'react-native'
import Constants from 'expo-constants'
import { NotHereYet } from '@/components/NotHereYet'

export function MeScreen(): ReactElement {
  const version = Constants.expoConfig?.version

  return (
    <NotHereYet title="Me" line="Your account and settings will show here.">
      {version ? (
        <Text className="pt-4 font-sans text-sm text-muted-foreground">{`Version ${version}`}</Text>
      ) : null}
    </NotHereYet>
  )
}
