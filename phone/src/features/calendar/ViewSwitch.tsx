import type { ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import type { CalendarViewName } from '@/pure/calendar'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'

const VIEWS: readonly (readonly [CalendarViewName, string])[] = [
  ['day', 'Day'],
  ['three-days', '3 days'],
  ['week', 'Week'],
  ['agenda', 'Agenda'],
]

/** Four names share the width of the narrowest phone, so they grow only this far. */
const MAX_TEXT_SCALE = 1.4

export interface ViewSwitchProps {
  readonly view: CalendarViewName
  readonly onViewChange: (view: CalendarViewName) => void
}

export function ViewSwitch({ view, onViewChange }: ViewSwitchProps): ReactElement {
  return (
    <View
      testID="calendar-views"
      accessibilityRole="radiogroup"
      accessibilityLabel="Calendar view"
      className="mx-4 flex-row rounded-lg bg-surface-raised"
    >
      {VIEWS.map(([name, label]) => {
        const checked = name === view

        return (
          <Pressable
            key={name}
            accessibilityRole="radio"
            accessibilityState={{ checked }}
            accessibilityLabel={label}
            onPress={() => onViewChange(name)}
            className="flex-1 p-[3px] active:opacity-80"
            style={{ minHeight: MIN_TOUCH_TARGET }}
          >
            <View
              className={`flex-1 items-center justify-center rounded-[9px] ${
                checked ? 'bg-background' : ''
              }`}
            >
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={MAX_TEXT_SCALE}
                className={`text-sm ${
                  checked ? 'font-sans-semibold text-foreground' : 'font-sans text-muted-foreground'
                }`}
              >
                {label}
              </Text>
            </View>
          </Pressable>
        )
      })}
    </View>
  )
}
