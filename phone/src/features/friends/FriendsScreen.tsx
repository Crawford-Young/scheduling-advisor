import { useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Pressable, Text, View } from 'react-native'
import { ChevronRight } from 'lucide-react-native'
import { router } from 'expo-router'
import { Announced } from '@/components/Announced'
import { StaleNotice } from '@/components/StaleNotice'
import { useLeave } from '@/components/useLeave'
import { useData } from '@/data/DataProvider'
import { useFriends, useFriendWrites, type FriendWriteResult } from '@/data/friends'
import { isDoubleTap } from '@/pure/double-tap'
import { nameOf } from '@/pure/friends'
import type { Friend, FriendRequest, Friends } from '@/pure/types'
import { useTheme } from '@/theme/useTheme'
import { Frame, Instead, Skeleton } from './Frame'
import { handleOf, Person } from './Person'
import { RequestRow, type Answer, type RequestRowProps } from './RequestRow'

const CHEVRON_SIZE = 20

const NOT_LOADED = {
  offline: "You're offline and your friends aren't loaded yet.",
  failed: 'Your friends did not load.',
} as const

function saidOf(name: string, answer: Answer, result: FriendWriteResult): string | null {
  if (result === 'gone') return `The request from ${name} is no longer there.`
  if (result !== 'done') return null
  return answer === 'accept'
    ? `You and ${name} are friends now.`
    : `You declined the request from ${name}.`
}

const openWeek = ({ friendshipId }: Friend): void =>
  // Singular, so that a double tap does not open it twice.
  router.navigate(
    { pathname: '/friends/[friendshipId]', params: { friendshipId } },
    { dangerouslySingular: true },
  )

function FriendRow({ friend }: { readonly friend: Friend }): ReactElement {
  const { color } = useTheme()
  const label = [nameOf(friend), handleOf(friend)].filter(Boolean).join(', ')

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => openWeek(friend)}
      className="flex-row items-center gap-3 border-b border-border px-4 py-3 active:bg-surface"
    >
      <Person person={friend} />
      <ChevronRight size={CHEVRON_SIZE} color={color('muted-foreground')} />
    </Pressable>
  )
}

interface PartProps {
  readonly title: string
  readonly children: ReactNode
}

function Part({ title, children }: PartProps): ReactElement {
  return (
    <View className="pt-4">
      <Text
        accessibilityRole="header"
        className="px-4 pb-1 font-sans-bold text-[17px] leading-6 text-foreground"
      >
        {title}
      </Text>
      {children}
    </View>
  )
}

const NOBODY = (
  <Text className="px-4 text-center font-sans text-base text-muted-foreground">
    No friends yet. Add people on the Cybond site.
  </Text>
)

interface PeopleProps extends Pick<RequestRowProps, 'onAnswer'> {
  readonly list: Friends
}

function People({ list, onAnswer }: PeopleProps): ReactElement {
  const { friends, incoming, outgoing } = list
  if (friends.length + incoming.length + outgoing.length === 0) {
    return <View className="flex-1 items-center justify-center">{NOBODY}</View>
  }

  return (
    <>
      {incoming.length === 0 ? null : (
        <Part title="Requests to you">
          {incoming.map((request) => (
            <RequestRow key={request.friendshipId} request={request} onAnswer={onAnswer} />
          ))}
        </Part>
      )}
      <Part title="Your friends">
        {friends.length === 0 ? <View className="items-start py-2">{NOBODY}</View> : null}
        {friends.map((friend) => (
          <FriendRow key={friend.friendshipId} friend={friend} />
        ))}
      </Part>
      {outgoing.length === 0 ? null : (
        <Part title="Requests you sent">
          {outgoing.map((request) => (
            <View
              key={request.friendshipId}
              accessible
              className="flex-row border-b border-border px-4 py-3"
            >
              <Person person={request} />
            </View>
          ))}
        </Part>
      )}
    </>
  )
}

export function FriendsScreen(): ReactElement {
  const onBack = useLeave('/me')
  const { today, timeZone } = useData()
  const { status, list, stale, loadedAtMs, refreshing, refresh, use24h } = useFriends()
  const writes = useFriendWrites()
  const [said, setSaid] = useState<string | null>(null)
  const answeredAtMs = useRef(-Infinity)

  /** The row under a request that goes moves up, under the finger that answered it. */
  const onAnswer = (request: FriendRequest, answer: Answer): Promise<FriendWriteResult> | null => {
    if (isDoubleTap(answeredAtMs.current, Date.now())) return null
    answeredAtMs.current = Date.now()
    setSaid(null)
    return writes[answer](request.friendshipId).then((result) => {
      setSaid(saidOf(nameOf(request), answer, result))
      return result
    })
  }

  function content(): ReactElement {
    if (list !== null) return <People list={list} onAnswer={onAnswer} />
    if (status === 'loading') return <Skeleton label="Loading your friends" />
    const why = NOT_LOADED[stale === 'offline' ? 'offline' : 'failed']
    return <Instead text={why} button="Try again" onPress={refresh} />
  }

  return (
    <Frame title="Friends" onBack={onBack} refreshing={refreshing} refresh={refresh}>
      {list === null || stale === null ? null : (
        <View className="items-start gap-2 px-4 pt-2">
          <StaleNotice {...{ stale, loadedAtMs, today, timeZone, use24h, refresh }} />
        </View>
      )}
      {said === null ? null : (
        <Announced
          text={said}
          className="px-4 pt-2 font-sans text-base leading-[22px] text-foreground"
        />
      )}
      {content()}
    </Frame>
  )
}
