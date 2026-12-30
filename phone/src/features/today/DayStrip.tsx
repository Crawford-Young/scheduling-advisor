import type { ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { formatDayLabel, weekdayLetter, weekDates } from '@/pure/days'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'

/** Seven days share the width, so their text grows with the system's only this far. */
const MAX_TEXT_SCALE = 1.6
const DAY_OF_MONTH_AT = 8

export interface DayStripProps {
  readonly today: string
  readonly selected: string
  readonly busy: ReadonlySet<string>
  readonly onSelect: (date: string) => void
}

/** The week of today, Sunday to Saturday, to pick the day that is shown. */
export function DayStrip({ today, selected, busy, onSelect }: DayStripProps): ReactElement {
  return (
    <View className="flex-row px-1.5 pb-2">
      {weekDates(today).map((date) => {
        const isSelected = date === selected
        const label = [formatDayLabel(date)]
        if (date === today) label.push('today')
        if (busy.has(date)) label.push('has events')
        const ring = date === today || isSelected ? 'border-2 border-accent' : ''

        return (
          <Pressable
            key={date}
            accessibilityRole="button"
            accessibilityState={{ selected: isSelected }}
            accessibilityLabel={label.join(', ')}
            onPress={() => onSelect(date)}
            className="flex-1 items-center gap-0.5 active:opacity-80"
            style={{ minHeight: MIN_TOUCH_TARGET }}
          >
            <Text
              maxFontSizeMultiplier={MAX_TEXT_SCALE}
              className="font-sans text-xs text-muted-foreground"
            >
              {weekdayLetter(date)}
            </Text>
            <View
              className={`min-h-[34px] min-w-[34px] items-center justify-center rounded-full ${ring} ${
                isSelected ? 'bg-accent' : ''
              }`}
            >
              <Text
                maxFontSizeMultiplier={MAX_TEXT_SCALE}
                className={`text-base leading-5 ${
                  isSelected
                    ? 'font-sans-semibold text-accent-foreground'
                    : 'font-sans-medium text-foreground'
                }`}
              >
                {Number(date.slice(DAY_OF_MONTH_AT))}
              </Text>
            </View>
            <View
              className={`h-1 w-1 rounded-full ${busy.has(date) ? 'bg-muted-foreground' : ''}`}
            />
          </Pressable>
        )
      })}
    </View>
  )
}
