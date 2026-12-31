import type { ReactElement } from 'react'
import { Alert, Text } from 'react-native'
import Constants from 'expo-constants'
import { Button } from '@/components/Button'
import { NotHereYet } from '@/components/NotHereYet'
import { useSession } from '@/data/session-store'
import { useSignedInData } from '@/data/signed-in-context'
import { useProfile } from '@/data/useProfile'
import { UNREADABLE_TEXT, waitingText } from '@/features/check-in-queue/left-text'
import { useCheckInQueue } from '@/features/check-in-queue/useCheckInQueue'
import { RemindersRow } from './RemindersRow'

function Demo(): ReactElement {
  const leave = useSession((session) => session.leaveDemo)

  return (
    <>
      <Text className="py-4 text-center font-sans text-base text-foreground">
        This is the demo. Its events are made up, and nothing you do here leaves this phone.
      </Text>
      <Button label="Leave demo" look="outline" onPress={() => void leave()} />
    </>
  )
}

function CheckInsLeft(): ReactElement {
  const { waitingCount, unreadableCount } = useCheckInQueue(useSignedInData()?.queue ?? null)
  const look = 'text-center font-sans text-base text-foreground'

  return (
    <>
      {waitingCount > 0 ? <Text className={look}>{waitingText(waitingCount)}</Text> : null}
      {unreadableCount > 0 ? <Text className={look}>{UNREADABLE_TEXT}</Text> : null}
    </>
  )
}

function Account(): ReactElement {
  const { signingOut, signOut } = useSession()
  const name = useProfile().data?.name ?? null

  const ask = (): void =>
    Alert.alert('Sign out of Cybond on this phone?', undefined, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Sign out', style: 'destructive', onPress: () => void signOut() },
    ])

  return (
    <>
      <Text className="py-4 text-center font-sans-semibold text-lg text-foreground">
        {name ?? 'You are signed in.'}
      </Text>
      <CheckInsLeft />
      <Button
        label={signingOut ? 'Signing out…' : 'Sign out'}
        look="outline"
        busy={signingOut}
        onPress={ask}
      />
    </>
  )
}

export function MeScreen(): ReactElement {
  const version = Constants.expoConfig?.version
  const signedIn = useSession((session) => session.mode === 'signed-in')

  return (
    <NotHereYet title="Me" line="Your profile and most settings will show here.">
      <RemindersRow />
      {signedIn ? <Account /> : <Demo />}
      {version ? (
        <Text className="pt-4 font-sans text-sm text-muted-foreground">{`Version ${version}`}</Text>
      ) : null}
    </NotHereYet>
  )
}
