import type { ReactElement } from 'react'
import { Pressable, Text, useWindowDimensions, View } from 'react-native'
import { Check } from 'lucide-react-native'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const CHECK_SIZE = 16
const LARGE_HEIGHT = 52
/** From here on the words no longer fit side by side. */
const STACKED_FONT_SCALE = 1.4

export interface Choice<Value extends string> {
  readonly value: Value
  readonly label: string
}

export interface ChoiceRowProps<Value extends string> {
  /** What is being asked, for a screen reader. */
  readonly label: string
  /** Read after each answer where several rows share the same ones. */
  readonly about?: string
  readonly choices: readonly Choice<Value>[]
  readonly value: Value | null
  readonly large?: boolean
  readonly onChange: (value: Value) => void
}

/** One answer out of a few, side by side. */
export function ChoiceRow<Value extends string>({
  label,
  about,
  choices,
  value,
  large = false,
  onChange,
}: ChoiceRowProps<Value>): ReactElement {
  const { color } = useTheme()
  const stacked = useWindowDimensions().fontScale >= STACKED_FONT_SCALE

  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      className="gap-2"
      style={{ flexDirection: stacked ? 'column' : 'row' }}
    >
      {choices.map((choice) => {
        const checked = choice.value === value
        return (
          <Pressable
            key={choice.value}
            accessibilityRole="radio"
            accessibilityLabel={about === undefined ? choice.label : `${choice.label}, ${about}`}
            accessibilityState={{ checked }}
            onPress={() => onChange(choice.value)}
            className={`flex-row items-center justify-center gap-2 rounded-lg border px-2 py-2 active:opacity-80 ${
              checked ? 'border-accent bg-accent-subtle' : 'border-input'
            } ${stacked ? '' : 'flex-1'}`}
            style={{ minHeight: large ? LARGE_HEIGHT : MIN_TOUCH_TARGET }}
          >
            {checked ? <Check size={CHECK_SIZE} color={color('accent-subtle-foreground')} /> : null}
            <Text
              className={`${large ? 'text-[15px]' : 'text-sm'} ${
                checked
                  ? 'font-sans-semibold text-accent-subtle-foreground'
                  : 'font-sans-medium text-foreground'
              }`}
            >
              {choice.label}
            </Text>
          </Pressable>
        )
      })}
    </View>
  )
}
