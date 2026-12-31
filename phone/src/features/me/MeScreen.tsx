import type { ReactElement } from 'react'
import { Alert, Pressable, RefreshControl, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Constants from 'expo-constants'
import { router } from 'expo-router'
import { ChevronRight } from 'lucide-react-native'
import { Avatar } from '@/components/Avatar'
import { Button } from '@/components/Button'
import { DemoBadge } from '@/components/DemoBadge'
import { StaleNotice } from '@/components/StaleNotice'
import { useData } from '@/data/DataProvider'
import { useFriends, type FriendsState } from '@/data/friends'
import { useSession } from '@/data/session-store'
import { useSignedInData } from '@/data/signed-in-context'
import { useProfile } from '@/data/useProfile'
import { UNREADABLE_TEXT, waitingText } from '@/features/check-in-queue/left-text'
import { useCheckInQueue } from '@/features/check-in-queue/useCheckInQueue'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'
import { RemindersRow } from './RemindersRow'

const CHEVRON_SIZE = 20
const LOOK = 'font-sans text-base leading-[22px] text-foreground'

function Demo(): ReactElement {
  const leave = useSession((session) => session.leaveDemo)

  return (
    <>
      <Text className={LOOK}>
        This is the demo. Its events and friends are made up, and nothing you do here leaves this
        phone.
      </Text>
      <Button label="Leave demo" look="outline" onPress={() => void leave()} />
    </>
  )
}

function CheckInsLeft(): ReactElement {
  const { waitingCount, unreadableCount } = useCheckInQueue(useSignedInData()?.queue ?? null)

  return (
    <>
      {waitingCount > 0 ? <Text className={LOOK}>{waitingText(waitingCount)}</Text> : null}
      {unreadableCount > 0 ? <Text className={LOOK}>{UNREADABLE_TEXT}</Text> : null}
    </>
  )
}

function Account(): ReactElement {
  const { signingOut, signOut } = useSession()

  const ask = (): void =>
    Alert.alert('Sign out of Cybond on this phone?', undefined, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Sign out', style: 'destructive', onPress: () => void signOut() },
    ])

  return (
    <>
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

function Who(): ReactElement {
  const name = useProfile().data?.name ?? null

  return (
    <View className="flex-row items-center gap-4 pt-4">
      <Avatar person={{ name, username: null, image: null }} size="large" />
      <Text className="flex-1 font-sans-semibold text-lg text-foreground">
        {name ?? 'You are signed in.'}
      </Text>
    </View>
  )
}

function waitingLine(count: number): string {
  return `${count} ${count === 1 ? 'request' : 'requests'} waiting`
}

/** The way to the friends, with the requests that wait for an answer. */
function FriendsRow(state: FriendsState): ReactElement {
  const { list, stale, loadedAtMs, use24h, refresh } = state
  const { today, timeZone } = useData()
  const { color } = useTheme()
  const count = list?.incoming.length ?? 0
  const line = count === 0 ? null : waitingLine(count)

  return (
    <View className="mt-4 gap-2 border-t border-border pt-3">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={line === null ? 'Friends' : `Friends, ${line}`}
        onPress={() => router.navigate('/friends')}
        className="flex-row items-center gap-3 active:opacity-80"
        style={{ minHeight: MIN_TOUCH_TARGET }}
      >
        <View className="flex-1">
          <Text className="font-sans-medium text-base text-foreground">Friends</Text>
          {line === null ? null : (
            <Text className="font-sans text-sm text-accent-text">{line}</Text>
          )}
        </View>
        <ChevronRight size={CHEVRON_SIZE} color={color('muted-foreground')} />
      </Pressable>
      {list === null || stale === null ? null : (
        <View className="items-start gap-2">
          <StaleNotice {...{ stale, loadedAtMs, today, timeZone, use24h, refresh }} />
        </View>
      )}
    </View>
  )
}

export function MeScreen(): ReactElement {
  const version = Constants.expoConfig?.version
  const signedIn = useSession((session) => session.mode === 'signed-in')
  const friends = useFriends()
  const { top } = useSafeAreaInsets()
  const { color } = useTheme()

  return (
    <View className="flex-1 bg-background" style={{ paddingTop: top }}>
      <ScrollView
        contentContainerClassName="grow px-4 pb-6"
        refreshControl={
          <RefreshControl
            refreshing={friends.refreshing}
            onRefresh={friends.refresh}
            tintColor={color('muted-foreground')}
            colors={[color('accent-text')]}
            progressBackgroundColor={color('surface')}
          />
        }
      >
        <View className="flex-row flex-wrap items-center gap-x-2.5 pt-3">
          <Text
            accessibilityRole="header"
            className="shrink font-sans-bold text-[22px] leading-[30px] tracking-[-0.44px] text-foreground"
          >
            Me
          </Text>
          {signedIn ? null : <DemoBadge />}
        </View>
        {signedIn ? <Who /> : null}
        <FriendsRow {...friends} />
        <RemindersRow />
        <View className="items-start gap-3 pt-4">{signedIn ? <Account /> : <Demo />}</View>
        {version ? (
          <Text className="pt-6 font-sans text-sm text-muted-foreground">{`Version ${version}`}</Text>
        ) : null}
      </ScrollView>
    </View>
  )
}
