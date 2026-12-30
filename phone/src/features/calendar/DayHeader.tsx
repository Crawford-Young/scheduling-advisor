import type { ReactElement } from 'react'
import { Pressable, Text, useWindowDimensions, View } from 'react-native'
import { weekdayShort } from '@/pure/calendar'
import { formatDayLabel, weekdayLetter } from '@/pure/days'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { MAX_STRIP_SCALE } from './sizes'

/** The widest short weekday at its plain size, with a little air. */
const WEEKDAY_WIDTH = 28
const DAY_OF_MONTH_AT = 8

export interface DayHeaderProps {
  readonly dates: readonly string[]
  readonly today: string
  /** The chosen day where the row is for choosing one; null where each day has a column below. */
  readonly selected: string | null
  /** The room for the hours that the columns below leave free. */
  readonly gutter: number
  readonly endGap: number
  readonly onPress: (date: string) => void
}

export function DayHeader(props: DayHeaderProps): ReactElement {
  const { dates, today, selected, gutter, endGap, onPress } = props
  const { width, fontScale } = useWindowDimensions()
  const wordWidth = WEEKDAY_WIDTH * Math.min(fontScale, MAX_STRIP_SCALE)
  const fits = (width - gutter - endGap) / dates.length >= wordWidth

  return (
    <View
      testID="calendar-days"
      className="flex-row border-b border-border pb-2 pt-2"
      style={{ paddingLeft: gutter, paddingRight: endGap }}
    >
      {dates.map((date) => {
        const isToday = date === today
        const isFull = selected === null ? isToday : date === selected
        const ring = isFull || isToday ? 'border-2 border-accent' : ''

        return (
          <Pressable
            key={date}
            accessibilityRole="button"
            accessibilityState={{ selected: date === selected }}
            accessibilityLabel={`${formatDayLabel(date)}${isToday ? ', today' : ''}`}
            accessibilityHint={selected === null ? 'Opens the day' : undefined}
            onPress={() => onPress(date)}
            className="flex-1 items-center gap-0.5 active:opacity-80"
            style={{ minHeight: MIN_TOUCH_TARGET }}
          >
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={MAX_STRIP_SCALE}
              className="font-sans text-xs text-muted-foreground"
            >
              {fits ? weekdayShort(date) : weekdayLetter(date)}
            </Text>
            <View
              className={`min-h-[34px] min-w-[34px] items-center justify-center rounded-full ${ring} ${
                isFull ? 'bg-accent' : ''
              }`}
            >
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={MAX_STRIP_SCALE}
                className={`text-base leading-5 ${
                  isFull
                    ? 'font-sans-semibold text-accent-foreground'
                    : 'font-sans-medium text-foreground'
                }`}
              >
                {Number(date.slice(DAY_OF_MONTH_AT))}
              </Text>
            </View>
          </Pressable>
        )
      })}
    </View>
  )
}
