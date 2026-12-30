import type { ReactElement } from 'react'
import { Pressable } from 'react-native'
import type { LucideIcon } from 'lucide-react-native'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const ICON_SIZE = 22

export interface IconButtonProps {
  readonly label: string
  readonly Icon: LucideIcon
  readonly onPress: () => void
}

export function IconButton({ label, Icon, onPress }: IconButtonProps): ReactElement {
  const { color } = useTheme()

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      className="items-center justify-center rounded-lg active:bg-surface-raised"
      style={{ width: MIN_TOUCH_TARGET, height: MIN_TOUCH_TARGET }}
    >
      <Icon size={ICON_SIZE} color={color('foreground')} />
    </Pressable>
  )
}
