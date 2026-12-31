import type { ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { hourLabel } from '@/pure/calendar'
import { minuteLabel, minutesWith } from '@/pure/event-form'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { MAX_STRIP_SCALE } from '../sizes'
import { Chip } from './Chip'

const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
const NOON = 12
/** Six in a row: 48 points each on the narrowest phone. */
const CELL_WIDTH = '16.66%'

interface Cell {
  readonly value: number
  readonly text: string
  readonly label: string
}

interface CellsProps {
  readonly label: string
  readonly cells: readonly Cell[]
  readonly value: number
  readonly onPick: (value: number) => void
}

function Cells({ label, cells, value: chosen, onPick }: CellsProps): ReactElement {
  return (
    <View className="gap-1">
      <Text aria-hidden className="font-sans-medium text-[13px] text-muted-foreground">
        {label}
      </Text>
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={label}
        className="-mx-0.5 flex-row flex-wrap"
      >
        {cells.map(({ value, text, label: name }) => {
          const checked = value === chosen
          return (
            <Pressable
              key={value}
              accessibilityRole="radio"
              accessibilityLabel={name}
              accessibilityState={{ checked }}
              onPress={() => onPick(value)}
              className="p-0.5 active:opacity-80"
              style={{ width: CELL_WIDTH, minHeight: MIN_TOUCH_TARGET }}
            >
              <View
                className={`flex-1 items-center justify-center rounded-lg border ${
                  checked ? 'border-accent-text bg-accent-subtle' : 'border-input'
                }`}
              >
                <Text
                  numberOfLines={1}
                  maxFontSizeMultiplier={MAX_STRIP_SCALE}
                  className={`text-base ${
                    checked
                      ? 'font-sans-semibold text-accent-subtle-foreground'
                      : 'font-sans-medium text-foreground'
                  }`}
                >
                  {text}
                </Text>
              </View>
            </Pressable>
          )
        })}
      </View>
    </View>
  )
}

export interface TimeChoiceProps {
  /** Of the day. */
  readonly minute: number
  readonly use24h: boolean
  readonly onPick: (minute: number) => void
}

/** A time of the day out of what can be tapped, the same on every phone and in a browser. */
export function TimeChoice({ minute, use24h, onPick }: TimeChoiceProps): ReactElement {
  const hour = Math.floor(minute / MINUTES_PER_HOUR)
  const rest = minute % MINUTES_PER_HOUR
  const firstHour = use24h || hour < NOON ? 0 : NOON
  const pickHour = (next: number): void => onPick(next * MINUTES_PER_HOUR + rest)

  const hours = Array.from({ length: use24h ? HOURS_PER_DAY : NOON }, (_, i): Cell => {
    const label = hourLabel(firstHour + i, use24h)
    return { value: firstHour + i, text: label.split(/[ :]/)[0]!, label }
  })
  const minutes = minutesWith(rest).map((value): Cell => {
    const text = minuteLabel(value)
    return { value, text, label: text }
  })

  return (
    <View className="gap-3">
      <Cells label="Hour" cells={hours} value={hour} onPick={pickHour} />
      {use24h ? null : (
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel="AM or PM"
          className="flex-row gap-2"
        >
          {['AM', 'PM'].map((text, half) => (
            <Chip
              key={text}
              role="radio"
              text={text}
              checked={firstHour === half * NOON}
              onPress={() => pickHour((hour % NOON) + half * NOON)}
            />
          ))}
        </View>
      )}
      <Cells
        label="Minute"
        cells={minutes}
        value={rest}
        onPick={(next) => onPick(hour * MINUTES_PER_HOUR + next)}
      />
    </View>
  )
}
