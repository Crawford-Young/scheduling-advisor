import { useMemo, type ReactElement } from 'react'
import { Text, View } from 'react-native'
import { MIN_BLOCK_MINUTES } from '@/pure/calendar-layout'
import { MINUTES_PER_HOUR, partsByDay, type DayParts } from '@/pure/calendar-parts'
import { localDateOf } from '@/pure/days'
import { formatTimeRange } from '@/pure/event-time'
import type { ScheduleEvent } from '@/pure/types'
import type { GridSizes } from './sizes'
import type { Proposed } from './types'

const BORDER = 2
/** Its time where the events beside it have no second line. */
const SUB = { fontSize: 11.5, lineHeight: 15 }

export interface ProposedLayerProps {
  readonly proposed: Proposed
  readonly days: readonly DayParts[]
  readonly sizes: GridSizes
  readonly timeZone: string
  readonly use24h: boolean
}

/** The event that is being made, where it would be. Its form says the same to a screen reader. */
export function ProposedLayer(props: ProposedLayerProps): ReactElement {
  const { proposed, days, sizes, timeZone, use24h } = props
  const { title, startAt, endAt } = proposed
  const placed = useMemo(() => {
    const event = { ...proposed, id: '', localDate: localDateOf(startAt, timeZone) }
    const dates = days.map((day) => day.date)
    return partsByDay([event as ScheduleEvent], dates, timeZone).map((day) => day.timed)
  }, [proposed, startAt, days, timeZone])
  const points = (minutes: number): number => (minutes / MINUTES_PER_HOUR) * sizes.hour

  return (
    <View aria-hidden className="absolute inset-0" style={{ pointerEvents: 'none' }}>
      {placed.flatMap((parts, index) =>
        parts.map(({ date, startMinute, endMinute }) => (
          <View
            key={date}
            testID="proposed-event"
            className="absolute flex-row flex-wrap gap-x-2 overflow-hidden border-2 border-accent bg-accent-subtle"
            style={{
              top: points(startMinute),
              left: `${(index / days.length) * 100}%`,
              width: `${100 / days.length}%`,
              height: points(Math.max(MIN_BLOCK_MINUTES, endMinute - startMinute)),
              borderRadius: sizes.radius,
              paddingHorizontal: Math.max(0, sizes.padX - BORDER),
            }}
          >
            <Text
              maxFontSizeMultiplier={sizes.maxTextScale}
              className="font-sans-semibold text-accent-subtle-foreground"
              style={{ ...sizes.title, letterSpacing: sizes.letterSpacing }}
            >
              {title.trim() || 'New event'}
            </Text>
            {sizes.tight ? null : (
              <Text
                maxFontSizeMultiplier={sizes.maxTextScale}
                className="font-sans text-accent-subtle-foreground"
                style={sizes.sub ?? SUB}
              >
                {formatTimeRange(startAt, endAt, timeZone, use24h)}
              </Text>
            )}
          </View>
        )),
      )}
    </View>
  )
}
