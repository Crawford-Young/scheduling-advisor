import type { ReactElement } from 'react'
import { View } from 'react-native'
import { StepGlyph } from '@/components/StepGlyph'
import type { HabitStep, StepState } from '@/pure/today'
import type { ColorToken } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'
import { nodeSize } from './path-line'

interface NodeLook {
  readonly fill: ColorToken
  readonly edge: ColorToken
  readonly edgeWidth: number
  readonly icon: ColorToken
}

const PLAIN: NodeLook = {
  fill: 'surface-raised',
  edge: 'border',
  edgeWidth: 1,
  icon: 'foreground',
}

const LOOKS: Readonly<Record<StepState, NodeLook>> = {
  done: { fill: 'accent', edge: 'accent', edgeWidth: 0, icon: 'accent-foreground' },
  next: {
    fill: 'accent-subtle',
    edge: 'accent',
    edgeWidth: 3,
    icon: 'accent-subtle-foreground',
  },
  later: PLAIN,
  missed: PLAIN,
  // An outline: the page's colour hides the line that runs behind it.
  skipped: { fill: 'background', edge: 'input', edgeWidth: 1, icon: 'muted-foreground' },
}

export interface StepNodeProps {
  readonly step: HabitStep
}

/** The round mark of a step. The step's text says what it means, so a screen reader skips it. */
export function StepNode({ step }: StepNodeProps): ReactElement {
  const { color } = useTheme()
  const { fill, edge, edgeWidth, icon } = LOOKS[step.state]
  const size = nodeSize(step.state)

  return (
    <View
      testID={`node-${step.event.id}`}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="items-center justify-center rounded-full"
      style={{
        width: size,
        height: size,
        backgroundColor: color(fill),
        borderColor: color(edge),
        borderWidth: edgeWidth,
      }}
    >
      <StepGlyph icon={step.icon} color={icon} />
    </View>
  )
}
