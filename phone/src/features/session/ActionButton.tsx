import type { ReactElement } from 'react'
import { Pressable, Text } from 'react-native'
import type { LucideIcon } from 'lucide-react-native'
import { useTheme } from '@/theme/useTheme'

const HEIGHT = 48
const ICON_SIZE = 20

const LOOKS = {
  solid: { box: 'bg-accent', text: 'font-sans-semibold text-accent-foreground' },
  outline: { box: 'border border-input', text: 'font-sans-medium text-foreground' },
} as const

export interface ActionButtonProps {
  readonly label: string
  readonly look: keyof typeof LOOKS
  readonly icon?: LucideIcon
  readonly className?: string
  readonly onPress: () => void
}

export function ActionButton({
  label,
  look,
  icon: Icon,
  className = '',
  onPress,
}: ActionButtonProps): ReactElement {
  const { color } = useTheme()
  const { box, text } = LOOKS[look]

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      className={`flex-row items-center justify-center gap-2 rounded-lg px-3 py-2 active:opacity-80 ${box} ${className}`}
      style={{ minHeight: HEIGHT }}
    >
      {Icon === undefined ? null : (
        <Icon
          size={ICON_SIZE}
          color={color(look === 'solid' ? 'accent-foreground' : 'foreground')}
        />
      )}
      <Text className={`shrink text-center text-base leading-[22px] ${text}`}>{label}</Text>
    </Pressable>
  )
}
