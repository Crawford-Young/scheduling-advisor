import { useMemo, type ReactElement } from 'react'
import { Text, View } from 'react-native'
import { MIN_BLOCK_MINUTES } from '@/pure/calendar-layout'
import { MINUTES_PER_HOUR, partsByDay, type DayParts } from '@/pure/calendar-parts'
import { formatDayLabel, zonedTime } from '@/pure/days'
import { formatTimeRange } from '@/pure/event-time'
import { radii } from '@/theme/tokens'
import { EventFace } from './EventFace'
import type { GridSizes } from './sizes'
import type { Dragged } from './useEventDrag'

const LIFT_SHADOW = '0 4px 12px rgba(0, 0, 0, 0.35)'
const MAX_TIME_SCALE = 2

interface Clock {
  readonly dragged: Dragged
  readonly timeZone: string
  readonly use24h: boolean
}

export interface DragLayerProps extends Clock {
  readonly days: readonly DayParts[]
  readonly sizes: GridSizes
}

/** The dragged event over the day columns, at the full width of each day it falls on. */
export function DragLayer(props: DragLayerProps): ReactElement {
  const { dragged, days, sizes, timeZone, use24h } = props
  const { event, time } = dragged
  const placed = useMemo(() => {
    const dates = days.map((day) => day.date)
    return partsByDay([{ ...event, ...time }], dates, timeZone).map((day) => day.timed)
  }, [event, time, days, timeZone])
  const points = (minutes: number): number => (minutes / MINUTES_PER_HOUR) * sizes.hour

  return (
    <View
      testID="drag-layer"
      aria-hidden
      className="absolute inset-0"
      style={{ pointerEvents: 'none' }}
    >
      {placed.flatMap((parts, index) =>
        parts.map((part) => (
          <View
            key={part.date}
            testID="drag-piece"
            className="absolute"
            style={{
              top: points(part.startMinute),
              left: `${(index / days.length) * 100}%`,
              width: `${100 / days.length}%`,
              borderRadius: sizes.radius,
              boxShadow: LIFT_SHADOW,
            }}
          >
            <EventFace
              part={part}
              sizes={sizes}
              height={points(Math.max(MIN_BLOCK_MINUTES, part.endMinute - part.startMinute))}
              sub={formatTimeRange(time.startAt, time.endAt, timeZone, use24h)}
            />
          </View>
        )),
      )}
    </View>
  )
}

export interface DragTimeProps extends Clock {
  /** Names the day too, where the grid shows more than one. */
  readonly withDay: boolean
}

/** The time the event would get, at the top of the grid, where no finger or edge hides it. */
export function DragTime({ dragged, withDay, timeZone, use24h }: DragTimeProps): ReactElement {
  const { startAt, endAt } = dragged.time
  const time = formatTimeRange(startAt, endAt, timeZone, use24h)
  const day = formatDayLabel(zonedTime(startAt, timeZone).date)

  return (
    <View
      aria-hidden
      className="absolute left-2 right-2 top-2 items-center"
      style={{ pointerEvents: 'none' }}
    >
      <View
        className="border border-border bg-surface-raised px-3 py-1.5"
        style={{ borderRadius: radii.lg, boxShadow: LIFT_SHADOW }}
      >
        <Text
          testID="drag-time"
          maxFontSizeMultiplier={MAX_TIME_SCALE}
          className="text-center font-sans-semibold text-sm text-foreground"
        >
          {withDay ? `${day}, ${time}` : time}
        </Text>
      </View>
    </View>
  )
}
