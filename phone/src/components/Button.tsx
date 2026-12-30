import type { ReactElement } from 'react'
import { Pressable, Text } from 'react-native'
import type { LucideIcon } from 'lucide-react-native'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const LARGE_HEIGHT = 48
const ICON_SIZE = 20

const LOOKS = {
  solid: {
    box: 'bg-accent',
    text: 'font-sans-semibold text-accent-foreground',
    icon: 'accent-foreground',
  },
  outline: {
    box: 'border border-input',
    text: 'font-sans-medium text-foreground',
    icon: 'foreground',
  },
} as const

const SIZES = {
  regular: { box: 'px-[18px]', text: 'text-[15px] leading-5', minHeight: MIN_TOUCH_TARGET },
  large: { box: 'px-3', text: 'text-base leading-[22px]', minHeight: LARGE_HEIGHT },
} as const

export interface ButtonProps {
  readonly label: string
  /** What the button is about, read after its label where several share one. */
  readonly about?: string
  readonly look?: keyof typeof LOOKS
  /** `large` for the things to do at the bottom of a screen or a card. */
  readonly size?: keyof typeof SIZES
  readonly icon?: LucideIcon
  readonly disabled?: boolean
  readonly className?: string
  readonly onPress: () => void
}

export function Button({
  label,
  about,
  look = 'solid',
  size = 'regular',
  icon: Icon,
  disabled = false,
  className = '',
  onPress,
}: ButtonProps): ReactElement {
  const { color } = useTheme()
  const { box, text, icon } = LOOKS[look]
  const { box: padding, text: textSize, minHeight } = SIZES[size]

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={about === undefined ? label : `${label}, ${about}`}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      className={`flex-row items-center justify-center gap-2 rounded-lg py-2 active:opacity-80 ${box} ${padding} ${
        disabled ? 'opacity-60' : ''
      } ${className}`}
      style={{ minHeight }}
    >
      {Icon === undefined ? null : <Icon size={ICON_SIZE} color={color(icon)} />}
      <Text className={`shrink text-center ${textSize} ${text}`}>{label}</Text>
    </Pressable>
  )
}
