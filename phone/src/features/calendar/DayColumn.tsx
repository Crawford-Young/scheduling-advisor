import { memo, useMemo, type ReactElement } from 'react'
import { Pressable, View, type GestureResponderEvent } from 'react-native'
import { MIN_BLOCK_MINUTES, placeParts, type PlacedPart } from '@/pure/calendar-layout'
import { MINUTES_PER_HOUR, partLabel, partTime, type DayPart } from '@/pure/calendar-parts'
import { formatTime } from '@/pure/event-time'
import { quarterAt } from '@/pure/event-form'
import type { Slot } from '@/pure/event-times'
import type { ScheduleEvent } from '@/pure/types'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { EventFace } from './EventFace'
import type { GridSizes } from './sizes'

/** Between a block and the next one, below and beside it. */
const BLOCK_GAP = 2
const NOW_LINE = 2

interface Clock {
  readonly timeZone: string
  readonly use24h: boolean
}

function subOf(part: DayPart, { timeZone, use24h }: Clock): string {
  const { event, fromBefore, toAfter } = part
  if (event.location === null || fromBefore || toAfter) return partTime(part, timeZone, use24h)
  return `${formatTime(event.startAt, timeZone, use24h)}, ${event.location}`
}

interface EventBlockProps extends Clock {
  readonly placed: PlacedPart
  readonly sizes: GridSizes
  readonly onOpenEvent: (event: ScheduleEvent) => void
}

/** The control takes the free room around a short block; what is drawn does not. */
function EventBlock(props: EventBlockProps): ReactElement {
  const { placed, sizes, onOpenEvent, ...clock } = props
  const { part, top, bottom, left, width, roomAbove, roomBelow } = placed
  const points = (minutes: number): number => (minutes / MINUTES_PER_HOUR) * sizes.hour

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={partLabel(part, clock.timeZone, clock.use24h)}
      onPress={() => onOpenEvent(part.event)}
      className="absolute active:opacity-80"
      style={{
        top: points(top - roomAbove),
        height: points(roomAbove + bottom - top + roomBelow),
        left: `${left * 100}%`,
        width: `${width * 100}%`,
        paddingTop: points(roomAbove),
        paddingRight: BLOCK_GAP,
      }}
    >
      <EventFace
        part={part}
        sizes={sizes}
        height={points(bottom - top) - BLOCK_GAP}
        sub={subOf(part, clock)}
      />
    </Pressable>
  )
}

interface EmptyPlaceProps {
  readonly day: string
  readonly hour: number
  readonly onAddAt: (slot: Slot) => void
}

/** What is behind the events of a day. A screen reader has the "Add event" button instead. */
function EmptyPlace({ day, hour, onAddAt }: EmptyPlaceProps): ReactElement {
  function add({ nativeEvent }: GestureResponderEvent): void {
    // A browser sends the click itself, which names it otherwise.
    const { locationY, offsetY } = nativeEvent as { locationY?: number; offsetY?: number }
    onAddAt({ day, minute: quarterAt(((locationY ?? offsetY ?? 0) / hour) * MINUTES_PER_HOUR) })
  }
  return (
    <Pressable
      testID={`empty ${day}`}
      aria-hidden
      accessible={false}
      focusable={false}
      tabIndex={-1}
      onPress={add}
      className="absolute inset-0"
    />
  )
}

export interface DayColumnProps extends Clock {
  readonly day: string
  readonly parts: readonly DayPart[]
  readonly sizes: GridSizes
  /** Minutes since midnight; null on every day but today. */
  readonly nowMinute: number | null
  readonly onOpenEvent: (event: ScheduleEvent) => void
  readonly onAddAt: (slot: Slot) => void
}

/** One day of the hour grid. Its blocks come in time order, which is how they are read out. */
export const DayColumn = memo(function DayColumn(props: DayColumnProps): ReactElement {
  const { day, parts, sizes, nowMinute, timeZone, use24h, onOpenEvent, onAddAt } = props
  const placed = useMemo(
    () =>
      placeParts(parts, {
        minMinutes: MIN_BLOCK_MINUTES,
        targetMinutes: (MIN_TOUCH_TARGET / sizes.hour) * MINUTES_PER_HOUR,
      }),
    [parts, sizes],
  )

  return (
    <View className="flex-1">
      <EmptyPlace day={day} hour={sizes.hour} onAddAt={onAddAt} />
      {placed.map((item) => (
        <EventBlock
          key={item.part.event.id}
          placed={item}
          sizes={sizes}
          timeZone={timeZone}
          use24h={use24h}
          onOpenEvent={onOpenEvent}
        />
      ))}
      {nowMinute === null ? null : (
        <View
          testID="calendar-now"
          aria-hidden
          className="absolute left-0 right-0"
          style={{
            pointerEvents: 'none',
            top: (nowMinute / MINUTES_PER_HOUR) * sizes.hour - NOW_LINE / 2,
            height: NOW_LINE,
          }}
        >
          {/* An edge in the page's colour: an event under it can have the line's own. */}
          <View className="absolute -bottom-px -top-px left-0 right-0 bg-background" />
          <View className="absolute -left-1.5 -top-[5px] h-3 w-3 rounded-full border border-background bg-accent-text" />
          <View className="flex-1 bg-accent-text" />
        </View>
      )}
    </View>
  )
})
