import type { ReactElement } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { partLabel, type DayParts } from '@/pure/calendar-parts'
import type { ScheduleEvent } from '@/pure/types'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { EventFace } from './EventFace'
import type { GridSizes } from './sizes'

const FACE_GAP = 4
/** More than this scroll, so that the hours keep their room. */
const ROWS_SHOWN = 3

export interface AllDayRowProps {
  readonly days: readonly DayParts[]
  readonly sizes: GridSizes
  readonly gutter: number
  readonly timeZone: string
  readonly use24h: boolean
  readonly onOpenEvent: (event: ScheduleEvent) => void
}

/** The all-day events, above the hours. Nothing when there are none. */
export function AllDayRow(props: AllDayRowProps): ReactElement | null {
  const { days, sizes, gutter, timeZone, use24h, onOpenEvent } = props
  if (days.every((day) => day.allDay.length === 0)) return null

  return (
    <ScrollView
      testID="all-day-row"
      className="grow-0 border-b border-border"
      style={{ maxHeight: ROWS_SHOWN * MIN_TOUCH_TARGET }}
    >
      <View className="flex-row" style={{ paddingRight: sizes.endGap }}>
        <View aria-hidden className="justify-center pr-1.5" style={{ width: gutter }}>
          <Text
            maxFontSizeMultiplier={sizes.maxTextScale}
            className="text-right font-sans text-muted-foreground"
            style={{ fontSize: sizes.hourText }}
          >
            All day
          </Text>
        </View>
        {days.map(({ date, allDay }) => (
          <View key={date} className="flex-1">
            {allDay.map((part) => (
              <Pressable
                key={part.event.id}
                accessibilityRole="button"
                accessibilityLabel={partLabel(part, timeZone, use24h)}
                onPress={() => onOpenEvent(part.event)}
                className="justify-center px-px active:opacity-80"
                style={{ minHeight: MIN_TOUCH_TARGET }}
              >
                <EventFace
                  part={part}
                  sizes={sizes}
                  height={MIN_TOUCH_TARGET - FACE_GAP}
                  sub={part.event.location ?? 'All day'}
                />
              </Pressable>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  )
}
