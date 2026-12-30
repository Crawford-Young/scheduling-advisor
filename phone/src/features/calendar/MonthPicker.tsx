import { useState, type ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ChevronLeft, ChevronRight, X } from 'lucide-react-native'
import { ScreenModal } from '@/components/ScreenModal'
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

export interface MonthPickerProps {
  readonly date: string
  readonly today: string
  readonly onPick: (date: string) => void
  readonly onClose: () => void
}

/** A month from the top of the screen, opened at the month of the date. */
export function MonthPicker({ date, today, onPick, onClose }: MonthPickerProps): ReactElement {
  const insets = useSafeAreaInsets()
  const [month, setMonth] = useState(date)

  return (
    // No animation, so there is none to reduce.
    <ScreenModal
      testID="month-picker"
      transparent
      statusBarTranslucent
      animationType="none"
      onRequestClose={onClose}
    >
      <Pressable
        testID="month-backdrop"
        aria-hidden
        onPress={onClose}
        className="absolute inset-0 bg-background/70"
      />
      <View
        accessibilityViewIsModal
        className="rounded-b-xl border-b border-border bg-background px-1.5 pb-3"
        style={{ paddingTop: insets.top }}
      >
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
          <IconButton label="Close" Icon={X} onPress={onClose} />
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
    </ScreenModal>
  )
}
