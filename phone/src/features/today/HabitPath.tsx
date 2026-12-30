import { useState, type ReactElement } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { router } from 'expo-router'
import Svg, { Path } from 'react-native-svg'
import { Button } from '@/components/Button'
import { stepLabel, type HabitStep } from '@/pure/today'
import { useTheme } from '@/theme/useTheme'
import { nodeCentreX, nodeSize, pathLines, type RowBox } from './path-line'
import { StepNode } from './StepNode'
import { WaitingMark } from './WaitingMark'
import { WeekBars } from './WeekBars'

const LINE_WIDTH = 6
/** With round ends, a dash this short is a dot. */
const DOTS = '1 13'

interface StepProps {
  readonly step: HabitStep
  /** Its check-in is still on this phone only. */
  readonly waits?: boolean
}

/** What the step is, read as one text. */
function StepText({ step, waits = false }: StepProps): ReactElement {
  const { event, state, timeText, progress } = step
  const isNext = state === 'next'
  const time = (
    <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">{timeText}</Text>
  )

  return (
    <View
      accessible
      accessibilityLabel={waits ? `${stepLabel(step)}, waiting to be sent` : stepLabel(step)}
    >
      {isNext ? time : null}
      <Text
        className={`font-sans-semibold ${isNext ? 'text-lg leading-6' : 'text-base leading-[22px]'} ${
          state === 'skipped' ? 'text-muted-foreground' : 'text-foreground'
        }`}
      >
        {event.title}
      </Text>
      {isNext ? null : time}
      {waits ? <WaitingMark /> : null}
      {progress === null ? null : (
        <View className={isNext ? 'pt-2' : 'pt-1'}>
          <WeekBars progress={progress} />
        </View>
      )}
    </View>
  )
}

function StepButton({ step: { event, state } }: StepProps): ReactElement {
  return (
    <Button
      label={event.hasPlan ? 'Open session' : 'Check in'}
      about={event.title}
      look={state === 'next' ? 'solid' : 'outline'}
      // Unlike push, a second tap on the way does not open the screen twice.
      onPress={() =>
        router.navigate({ pathname: '/session/[eventId]', params: { eventId: event.id } })
      }
    />
  )
}

function StepBody({ step, waits }: StepProps): ReactElement {
  switch (step.state) {
    case 'next':
      return (
        <View className="my-1 flex-1 gap-2.5 rounded-xl border border-border bg-surface px-3.5 py-3">
          <StepText step={step} waits={waits} />
          <StepButton step={step} />
        </View>
      )
    case 'missed':
      return (
        <View className="my-3 flex-1 items-start gap-2">
          <StepText step={step} waits={waits} />
          <StepButton step={step} />
        </View>
      )
    default:
      return (
        <View className="my-2 flex-1">
          <StepText step={step} waits={waits} />
        </View>
      )
  }
}

export interface HabitPathProps {
  readonly steps: readonly HabitStep[]
  readonly waiting?: ReadonlySet<string>
}

/** The day's habits as steps on a winding path, drawn behind rows that take the height they need. */
export function HabitPath({ steps, waiting }: HabitPathProps): ReactElement {
  const { color } = useTheme()
  const [boxes, setBoxes] = useState<Readonly<Record<string, RowBox>>>({})
  const lines = pathLines(
    steps.map(({ event, state }) => ({ id: event.id, state })),
    boxes,
  )

  return (
    <View testID="habit-path" role="list" className="mx-4 mt-2.5">
      <Svg
        style={StyleSheet.absoluteFill}
        width="100%"
        height="100%"
        fill="none"
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {lines.map(({ id, d, solid }) => (
          <Path
            key={id}
            testID={solid ? 'path-line-solid' : 'path-line-dotted'}
            d={d}
            stroke={color(solid ? 'accent' : 'input')}
            strokeWidth={LINE_WIDTH}
            strokeLinecap="round"
            strokeDasharray={solid ? undefined : DOTS}
          />
        ))}
      </Svg>
      {steps.map((step, index) => (
        <View
          key={step.event.id}
          testID={`step-${step.event.id}`}
          // Not `accessible`: the step's text stays one name, and its button its own.
          role="listitem"
          className="min-h-[84px] flex-row items-center gap-3.5"
          style={{ paddingLeft: nodeCentreX(index) - nodeSize(step.state) / 2 }}
          onLayout={({ nativeEvent }) => {
            const { y, height } = nativeEvent.layout
            setBoxes((before) => ({ ...before, [step.event.id]: { y, height } }))
          }}
        >
          <StepNode step={step} />
          <StepBody step={step} waits={waiting?.has(step.event.id) ?? false} />
        </View>
      ))}
    </View>
  )
}
