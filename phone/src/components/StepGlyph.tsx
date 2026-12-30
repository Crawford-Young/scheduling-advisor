import type { ReactElement } from 'react'
import { Check, Circle, Dumbbell, Repeat, type LucideIcon } from 'lucide-react-native'
import type { StepIcon } from '@/pure/today'
import type { ColorToken } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const SIZE = 24

const ICONS: Readonly<Record<StepIcon, LucideIcon>> = {
  check: Check,
  dumbbell: Dumbbell,
  repeat: Repeat,
  circle: Circle,
}

export interface StepGlyphProps {
  readonly icon: StepIcon
  readonly color: ColorToken
}

/** What kind of habit it is, as a sign. */
export function StepGlyph({ icon, color: token }: StepGlyphProps): ReactElement {
  const { color } = useTheme()
  const Icon = ICONS[icon]
  return <Icon size={SIZE} color={color(token)} />
}
