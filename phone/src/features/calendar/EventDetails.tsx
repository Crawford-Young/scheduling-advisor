import type { ReactElement, ReactNode } from 'react'
import { ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { AlignLeft, Clock, MapPin, Move, Pin, X, type LucideIcon } from 'lucide-react-native'
import { Button } from '@/components/Button'
import { whenLines } from '@/pure/calendar-parts'
import { useTheme } from '@/theme/useTheme'
import { fillOf } from './event-look'
import { IconButton } from './IconButton'
import type { EventDetailsProps } from './types'

const ICON_SIZE = 20
const BOTTOM_ROOM = 16

interface FactProps {
  readonly Icon: LucideIcon
  readonly testID?: string
  readonly children: ReactNode
}

function Fact({ Icon, testID, children }: FactProps): ReactElement {
  const { color } = useTheme()

  return (
    <View testID={testID} className="flex-row gap-3">
      <View className="pt-0.5">
        <Icon size={ICON_SIZE} color={color('muted-foreground')} />
      </View>
      <View className="flex-1">{children}</View>
    </View>
  )
}

function Line({ text }: { readonly text: string }): ReactElement {
  return (
    <Text selectable className="font-sans text-base leading-6 text-foreground">
      {text}
    </Text>
  )
}

/** An event, read only, with the way to its session or its check-in. */
export function EventDetails(props: EventDetailsProps): ReactElement {
  const { event, description, today, timeZone, use24h } = props
  const { onOpenSession, onCheckIn, onClose } = props
  const insets = useSafeAreaInsets()
  const { scheme } = useTheme()

  return (
    <View className="flex-1 bg-background" style={{ paddingTop: insets.top }}>
      <View className="flex-row justify-end px-2 pt-1">
        <IconButton label="Close" Icon={X} onPress={onClose} />
      </View>
      <ScrollView className="flex-1" contentContainerClassName="gap-5 px-4 pb-6 pt-1">
        <View className="flex-row gap-3">
          <View className="w-1 rounded-full" style={{ backgroundColor: fillOf(event, scheme) }} />
          <Text
            accessibilityRole="header"
            className="flex-1 font-sans-bold text-2xl tracking-[-0.44px] text-foreground"
          >
            {event.title}
          </Text>
        </View>
        <Fact Icon={Clock}>
          {whenLines(event, today, timeZone, use24h).map((line) => (
            <Line key={line} text={line} />
          ))}
        </Fact>
        {event.location ? (
          <Fact Icon={MapPin} testID="event-place">
            <Line text={event.location} />
          </Fact>
        ) : null}
        <Fact Icon={event.fixed ? Pin : Move}>
          <Line text={event.fixed ? 'Fixed' : 'Can move'} />
        </Fact>
        {description ? (
          <Fact Icon={AlignLeft} testID="event-notes">
            <Line text={description} />
          </Fact>
        ) : null}
      </ScrollView>
      {event.hasPlan || event.tracked ? (
        <View
          className="border-t border-border px-4 pt-3"
          style={{ paddingBottom: Math.max(insets.bottom, BOTTOM_ROOM) }}
        >
          {event.hasPlan ? (
            <Button label="Open session" onPress={() => onOpenSession(event)} />
          ) : (
            <Button label="Check in" onPress={() => onCheckIn(event)} />
          )}
        </View>
      ) : null}
    </View>
  )
}
