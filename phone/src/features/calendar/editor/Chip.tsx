import type { ReactElement } from 'react'
import { Pressable, Text } from 'react-native'
import { ChevronDown, type LucideIcon } from 'lucide-react-native'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const ICON_SIZE = 18

export interface ChipProps {
  readonly text: string
  /** What the text is of, read before it. */
  readonly about?: string
  readonly Icon?: LucideIcon | undefined
  /** It opens a list. */
  readonly opens?: boolean
  readonly role?: 'button' | 'radio' | 'switch'
  /** Of a radio or a switch. */
  readonly checked?: boolean
  readonly onPress: () => void
}

/** A small button with what is chosen on it, or one choice of a few. */
export function Chip(props: ChipProps): ReactElement {
  const { text, about, Icon, opens = false, role = 'button', checked = false, onPress } = props
  const { color } = useTheme()
  const tint = color(checked ? 'accent-subtle-foreground' : 'foreground')

  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={about === undefined ? text : `${about}, ${text}`}
      {...(role !== 'button' && { accessibilityState: { checked } })}
      onPress={onPress}
      className={`flex-row items-center justify-center gap-2 rounded-lg border px-3 py-2 active:opacity-80 ${
        checked ? 'border-accent-text bg-accent-subtle' : 'border-input'
      }`}
      style={{ minHeight: MIN_TOUCH_TARGET, minWidth: MIN_TOUCH_TARGET }}
    >
      {Icon === undefined ? null : <Icon size={ICON_SIZE} color={tint} />}
      <Text
        className={`shrink text-[15px] ${
          checked
            ? 'font-sans-semibold text-accent-subtle-foreground'
            : 'font-sans-medium text-foreground'
        }`}
      >
        {text}
      </Text>
      {opens ? <ChevronDown size={ICON_SIZE} color={tint} /> : null}
    </Pressable>
  )
}
