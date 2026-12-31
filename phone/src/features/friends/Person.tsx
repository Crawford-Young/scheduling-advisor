import type { ReactElement } from 'react'
import { Text, View } from 'react-native'
import { Avatar } from '@/components/Avatar'
import { nameOf } from '@/pure/friends'
import type { Friend } from '@/pure/types'

/** "@bo", unless that is the name shown already. */
export function handleOf(person: Friend): string | undefined {
  const { username } = person
  return username === null || username === nameOf(person) ? undefined : `@${username}`
}

/** Someone's picture and name. */
export function Person({ person }: { readonly person: Friend }): ReactElement {
  const handle = handleOf(person)

  return (
    <View className="flex-1 flex-row items-center gap-3">
      <Avatar person={person} />
      <View className="flex-1">
        <Text className="font-sans-semibold text-base leading-[22px] text-foreground">
          {nameOf(person)}
        </Text>
        {handle === undefined ? null : (
          <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
            {handle}
          </Text>
        )}
      </View>
    </View>
  )
}
