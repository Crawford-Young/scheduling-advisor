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
  readonly disabled?: boolean
  /** What it started is still running: it takes no press until that is done. */
  readonly busy?: boolean
  readonly onPress: () => void
}

export function Button({
  label,
  about,
  look = 'solid',
  disabled = false,
  busy = false,
  onPress,
}: ButtonProps): ReactElement {
  const { box, text } = LOOKS[look]
  const blocked = disabled || busy

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={about === undefined ? label : `${label}, ${about}`}
      accessibilityState={{ disabled: blocked, busy }}
      disabled={blocked}
      onPress={onPress}
      className={`items-center justify-center rounded-lg px-[18px] py-2 active:opacity-80 ${box} ${blocked ? 'opacity-60' : ''}`}
      style={{ minHeight: MIN_TOUCH_TARGET }}
    >
      <Text className={`text-center text-[15px] leading-5 ${text}`}>{label}</Text>
    </Pressable>
  )
}
