import type { ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { StaleNotice } from '@/components/StaleNotice'
import { Sheet } from '@/features/calendar/Sheet'
import type { Cy } from '@/data/useCy'
import { formatDayTitle, localDateOf } from '@/pure/days'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'

export interface ChatListProps extends Pick<Cy, 'chats' | 'chatId' | 'use24h'> {
  readonly today: string
  readonly timeZone: string
  readonly onOpen: (chatId: string) => void
  readonly onClose: () => void
}

function Chats(props: Omit<ChatListProps, 'onClose'>): ReactElement {
  const { chats, chatId, today, timeZone, use24h, onOpen } = props
  const { items, stale, loadedAtMs, reload } = chats
  if (items === null) {
    if (stale === null) {
      return (
        <Text accessibilityRole="progressbar" className="py-3 font-sans text-sm text-foreground">
          Loading your chats
        </Text>
      )
    }
    return (
      <View className="items-start gap-3 py-3">
        <Announced text="Your chats did not load." className="font-sans text-sm text-foreground" />
        <Button label="Try again" onPress={reload} />
      </View>
    )
  }
  return (
    <>
      {stale === null ? null : (
        <View className="items-start gap-2 pb-2">
          <StaleNotice {...{ stale, loadedAtMs, today, timeZone, use24h }} refresh={reload} />
        </View>
      )}
      {items.length === 0 ? (
        <Text className="py-3 font-sans text-sm text-muted-foreground">No chats yet.</Text>
      ) : null}
      {items.map(({ id, title, updatedAt }) => {
        const date = localDateOf(updatedAt, timeZone)
        return (
          <Pressable
            key={id}
            accessibilityRole="button"
            accessibilityState={{ selected: id === chatId }}
            onPress={() => onOpen(id)}
            className="justify-center border-b border-border py-2.5 active:opacity-80"
            style={{ minHeight: MIN_TOUCH_TARGET }}
          >
            <Text
              numberOfLines={2}
              className="font-sans-medium text-[15px] leading-5 text-foreground"
            >
              {title ?? 'Chat without a title'}
            </Text>
            <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
              {date === today ? 'Today' : formatDayTitle(date)}
            </Text>
          </Pressable>
        )
      })}
    </>
  )
}

/** The chats of before, the last used first. */
export function ChatList({ onClose, ...props }: ChatListProps): ReactElement {
  return (
    <Sheet onClose={onClose}>
      <Text accessibilityRole="header" className="pb-1 font-sans-bold text-lg text-foreground">
        Your chats
      </Text>
      <Chats {...props} />
    </Sheet>
  )
}
