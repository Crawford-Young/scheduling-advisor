import type { ReactElement } from 'react'
import { View } from 'react-native'
import { Move, Pin } from 'lucide-react-native'
import { Chip } from './Chip'

export interface MoveChoiceProps {
  readonly fixed: boolean
  readonly onChange: (fixed: boolean) => void
}

export function MoveChoice({ fixed, onChange }: MoveChoiceProps): ReactElement {
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel="Can it move?"
      className="flex-row flex-wrap gap-2"
    >
      <Chip
        role="radio"
        text="Can move"
        Icon={Move}
        checked={!fixed}
        onPress={() => onChange(false)}
      />
      <Chip role="radio" text="Fixed" Icon={Pin} checked={fixed} onPress={() => onChange(true)} />
    </View>
  )
}
