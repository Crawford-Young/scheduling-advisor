import type { ReactElement, ReactNode } from 'react'
import { ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  AlignLeft,
  Clock,
  MapPin,
  Move,
  Pencil,
  Pin,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { hasSession, sessionLabel } from '@/features/session/way-in'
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

/** A line about an event, after the picture of what it says. */
export function Fact({ Icon, testID, children }: FactProps): ReactElement {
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

export function Line({ text }: { readonly text: string }): ReactElement {
  return (
    <Text selectable className="font-sans text-base leading-6 text-foreground">
      {text}
    </Text>
  )
}

/** An event, with the ways to its session or its check-in, to its form and to delete it. */
export function EventDetails(props: EventDetailsProps): ReactElement {
  const { event, description, today, timeZone, use24h } = props
  const { onOpenSession, onEdit, onDelete, trouble, onClose } = props
  const insets = useSafeAreaInsets()
  const { scheme } = useTheme()
  // While the event loads there may be nothing to do with it yet.
  const hasActions = Boolean(trouble || onEdit || onDelete) || hasSession(event)

  return (
    <View
      testID="event-details"
      onAccessibilityEscape={onClose}
      className="flex-1 bg-background"
      style={{ paddingTop: insets.top }}
    >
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
      {hasActions ? (
        <View
          testID="event-actions"
          className="gap-3 border-t border-border px-4 pt-3"
          style={{ paddingBottom: Math.max(insets.bottom, BOTTOM_ROOM) }}
        >
          {trouble ? (
            <Announced text={trouble} className="font-sans text-base text-foreground" />
          ) : null}
          {hasSession(event) ? (
            <Button label={sessionLabel(event)} onPress={() => onOpenSession(event)} />
          ) : null}
          <View className="flex-row flex-wrap gap-3">
            {onEdit ? (
              <Button label="Edit" look="outline" icon={Pencil} className="grow" onPress={onEdit} />
            ) : null}
            {onDelete ? (
              <Button
                label="Delete"
                look="outline"
                icon={Trash2}
                className="grow"
                onPress={onDelete}
              />
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  )
}
