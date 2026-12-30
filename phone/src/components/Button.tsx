import type { ReactElement } from 'react'
import { Pressable, Text } from 'react-native'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'

const LOOKS = {
  solid: { box: 'bg-accent', text: 'font-sans-semibold text-accent-foreground' },
  outline: { box: 'border border-input', text: 'font-sans-medium text-foreground' },
} as const

export interface ButtonProps {
  readonly label: string
  /** What the button is about, read after its label where several share one. */
  readonly about?: string
  readonly look?: keyof typeof LOOKS
  readonly onPress: () => void
}

export function Button({ label, about, look = 'solid', onPress }: ButtonProps): ReactElement {
  const { box, text } = LOOKS[look]

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={about === undefined ? label : `${label}, ${about}`}
      onPress={onPress}
      className={`items-center justify-center rounded-lg px-[18px] py-2 active:opacity-80 ${box}`}
      style={{ minHeight: MIN_TOUCH_TARGET }}
    >
      <Text className={`text-center text-[15px] leading-5 ${text}`}>{label}</Text>
    </Pressable>
  )
}
