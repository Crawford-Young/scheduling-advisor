import { useState, type ReactElement, type ReactNode } from 'react'
import { Pressable, Text, View } from 'react-native'
import { ChevronLeft, ChevronRight } from 'lucide-react-native'
import { addMonths, monthLabel, monthWeeks } from '@/pure/calendar'
import { formatDayLabel, weekDates, weekdayLetter } from '@/pure/days'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { IconButton } from './IconButton'
import { MAX_STRIP_SCALE } from './sizes'

const DAY_OF_MONTH_AT = 8

interface DateCellProps {
  readonly date: string
  readonly isToday: boolean
  readonly isSelected: boolean
  readonly onPick: (date: string) => void
}

function DateCell({ date, isToday, isSelected, onPick }: DateCellProps): ReactElement {
  const ring = isToday || isSelected ? 'border-2 border-accent' : ''

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: isSelected }}
      accessibilityLabel={`${formatDayLabel(date)}${isToday ? ', today' : ''}`}
      onPress={() => onPick(date)}
      className="flex-1 items-center justify-center active:opacity-80"
      style={{ minHeight: MIN_TOUCH_TARGET }}
    >
      <View
        className={`min-h-[38px] min-w-[38px] items-center justify-center rounded-full ${ring} ${
          isSelected ? 'bg-accent' : ''
        }`}
      >
        <Text
          numberOfLines={1}
          maxFontSizeMultiplier={MAX_STRIP_SCALE}
          className={`text-base leading-5 ${
            isSelected
              ? 'font-sans-semibold text-accent-foreground'
              : 'font-sans-medium text-foreground'
          }`}
        >
          {Number(date.slice(DAY_OF_MONTH_AT))}
        </Text>
      </View>
    </Pressable>
  )
}

export interface MonthGridProps {
  readonly date: string
  readonly today: string
  readonly onPick: (date: string) => void
  /** After the buttons for the months. */
  readonly children?: ReactNode
}

/** The days of a month to pick one from, opened at the month of the date. */
export function MonthGrid({ date, today, onPick, children }: MonthGridProps): ReactElement {
  const [month, setMonth] = useState(date)

  return (
    <View>
      <View className="flex-row items-center">
        <Text
          accessibilityRole="header"
          className="flex-1 pl-2.5 font-sans-bold text-xl text-foreground"
        >
          {monthLabel(month)}
        </Text>
        <IconButton
          label="Previous month"
          Icon={ChevronLeft}
          onPress={() => setMonth(addMonths(month, -1))}
        />
        <IconButton
          label="Next month"
          Icon={ChevronRight}
          onPress={() => setMonth(addMonths(month, 1))}
        />
        {children}
      </View>
      <View aria-hidden className="flex-row py-1">
        {weekDates(date).map((day) => (
          <Text
            key={day}
            maxFontSizeMultiplier={MAX_STRIP_SCALE}
            className="flex-1 text-center font-sans text-xs text-muted-foreground"
          >
            {weekdayLetter(day)}
          </Text>
        ))}
      </View>
      {monthWeeks(month).map((week, row) => (
        <View key={row} className="flex-row">
          {week.map((day, column) =>
            day === null ? (
              <View key={column} className="flex-1" />
            ) : (
              <DateCell
                key={column}
                date={day}
                isToday={day === today}
                isSelected={day === date}
                onPick={onPick}
              />
            ),
          )}
        </View>
      ))}
    </View>
  )
}
