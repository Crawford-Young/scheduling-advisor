import { useState, type ReactElement } from 'react'
import { Linking, Pressable, Text, View } from 'react-native'
import {
  AlignLeft,
  Clock,
  Dumbbell,
  ExternalLink,
  ListChecks,
  MapPin,
  Square,
  SquareCheck,
  StickyNote,
} from 'lucide-react-native'
import { Announced } from '@/components/Announced'
import { Title } from '@/components/Overlay'
import { Fact, Line } from '@/features/calendar/EventDetails'
import { whenLines } from '@/pure/calendar-parts'
import { formatDose } from '@/pure/format-dose'
import type { ChecklistItem, FriendPublicEvent, PlanItem, SharedDetail } from '@/pure/types'
import { eventColor } from '@/theme/event-colors'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const TICK_SIZE = 18
const TITLE = 'font-sans-semibold text-base leading-6 text-foreground'
const QUIET = 'font-sans text-sm leading-5 text-muted-foreground'

/** Typed by someone else, so it says where it goes, and only https can be opened. */
function SharedLink({
  label,
  url,
}: {
  readonly label: string
  readonly url: string
}): ReactElement {
  const [failed, setFailed] = useState(false)
  const words = (
    <>
      <Text className="font-sans-medium text-base leading-6 text-accent-text">{label || url}</Text>
      {label ? <Text className={QUIET}>{url}</Text> : null}
    </>
  )
  if (!/^https:\/\//i.test(url)) return <View>{words}</View>

  return (
    <>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={label ? `${label}, ${url}` : url}
        onPress={() => {
          setFailed(false)
          void Linking.openURL(url).catch(() => setFailed(true))
        }}
        className="justify-center active:opacity-60"
        style={{ minHeight: MIN_TOUCH_TARGET }}
      >
        {words}
      </Pressable>
      {failed ? <Announced text="This link did not open." className={QUIET} /> : null}
    </>
  )
}

function Item({ item }: { readonly item: ChecklistItem }): ReactElement {
  const { color } = useTheme()
  const Tick = item.done ? SquareCheck : Square

  return (
    <View
      accessible
      accessibilityLabel={`${item.text}, ${item.done ? 'done' : 'not done'}`}
      className="flex-row gap-2"
    >
      <View className="pt-0.5">
        <Tick size={TICK_SIZE} color={color('muted-foreground')} />
      </View>
      <Text className="flex-1 font-sans text-base leading-6 text-foreground">{item.text}</Text>
    </View>
  )
}

function Exercise({ item }: { readonly item: PlanItem }): ReactElement {
  const { name, variant, dose, cues } = item

  return (
    <View>
      <Text className="font-sans-medium text-base leading-6 text-foreground">{name}</Text>
      {variant ? <Text className={QUIET}>{variant}</Text> : null}
      <Text className={QUIET}>{formatDose(dose)}</Text>
      {dose.kind === 'circuit'
        ? dose.parts.map((part) => (
            <Text key={part.id} className={QUIET}>{`${part.name}, ${formatDose(part.dose)}`}</Text>
          ))
        : null}
      {cues.map((cue, index) => (
        <Text key={index} className={QUIET}>
          {cue}
        </Text>
      ))}
    </View>
  )
}

/** Null for a kind this version doesn't know. */
function Detail({ detail }: { readonly detail: SharedDetail }): ReactElement | null {
  switch (detail.kind) {
    case 'note':
      return (
        <Fact Icon={StickyNote}>
          <Line text={detail.text} />
        </Fact>
      )
    case 'checklist':
      return (
        <Fact Icon={ListChecks}>
          <View className="gap-1.5">
            {detail.label ? <Text className={TITLE}>{detail.label}</Text> : null}
            {detail.items.map((item, index) => (
              <Item key={index} item={item} />
            ))}
          </View>
        </Fact>
      )
    case 'link':
      return (
        <Fact Icon={ExternalLink}>
          <SharedLink label={detail.label} url={detail.url} />
        </Fact>
      )
    case 'exercise':
      return (
        <Fact Icon={Dumbbell}>
          <View className="gap-4">
            {detail.plan.routes.map((route) => (
              <View key={route.id} className="gap-3">
                <Text className={TITLE}>{route.name}</Text>
                {route.items.map((item) => (
                  <Exercise key={item.id} item={item} />
                ))}
              </View>
            ))}
          </View>
        </Fact>
      )
    default:
      return null
  }
}

export interface FriendEventProps {
  readonly event: FriendPublicEvent
  readonly today: string
  readonly timeZone: string
  readonly use24h: boolean
}

/** All that a friend shares of an event. There is nothing here to change it with. */
export function FriendEvent({ event, today, timeZone, use24h }: FriendEventProps): ReactElement {
  const { scheme } = useTheme()
  const { title, location, description, details } = event
  const fill = eventColor({ color: event.color, colorHex: null }, scheme)

  return (
    <View testID="friend-event" className="gap-5 pb-4 pt-1">
      <View className="flex-row gap-3">
        <View className="w-1 rounded-full" style={{ backgroundColor: fill }} />
        <View className="flex-1">
          <Title className="font-sans-bold text-xl leading-7 text-foreground">{title}</Title>
        </View>
      </View>
      <Fact Icon={Clock}>
        {whenLines(event, today, timeZone, use24h).map((line) => (
          <Line key={line} text={line} />
        ))}
      </Fact>
      {location ? (
        <Fact Icon={MapPin}>
          <Line text={location} />
        </Fact>
      ) : null}
      {description ? (
        <Fact Icon={AlignLeft}>
          <Line text={description} />
        </Fact>
      ) : null}
      {details.map((detail) => (
        <Detail key={detail.id} detail={detail} />
      ))}
    </View>
  )
}
