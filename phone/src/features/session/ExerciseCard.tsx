import { memo, type ReactElement } from 'react'
import { Pressable, Text, useWindowDimensions, View } from 'react-native'
import { Check, Pause, Play, SkipForward } from 'lucide-react-native'
import { Button } from '@/components/Button'
import { ExerciseDiagram } from '@/components/ExerciseDiagram'
import { formatDose, formatSeconds } from '@/pure/format-dose'
import { formatClock, type TimerReading } from '@/pure/session-timer'
import type { CircuitPart, Diagram, PlanItem } from '@/pure/types'
import {
  countText,
  currentPartId,
  nextStepText,
  setCountText,
  stepLabel,
  timerSegments,
} from './steps'
import type { RunIntent } from './useSessionRun'

const PICTURE_SIZE = 156
const FULL_PERCENT = 100
/** The clock is large already: more than this and an hour no longer fits a small phone. */
const CLOCK_MAX_SCALE = 1.4
/** From this text size on, two buttons no longer fit beside each other. */
const STACKED_BUTTONS_SCALE = 1.3
/** The first step after the lead-in: what a timer that hasn't started shows. */
const FIRST_STEP = 1

export interface ExerciseCardProps {
  readonly item: PlanItem
  readonly isDone: boolean
  readonly setsDone: number
  /** Null when no timer is started. */
  readonly reading: TimerReading | null
  readonly act: (intent: RunIntent) => void
}

const Picture = memo(function Picture({ diagram }: { readonly diagram: Diagram }) {
  return (
    <View className="items-center">
      <ExerciseDiagram diagram={diagram} size={PICTURE_SIZE} />
    </View>
  )
})

interface ClockProps {
  readonly label: string
  readonly seconds: number
  readonly isPaused: boolean
  readonly progress: number
}

function Clock({ label, seconds, isPaused, progress }: ClockProps): ReactElement {
  const state = isPaused ? `${label}, paused` : label

  return (
    <View>
      <View
        accessible
        accessibilityRole="timer"
        accessibilityLabel={`${state}, ${formatSeconds(seconds)} left`}
      >
        <Text
          accessibilityElementsHidden
          className="text-center font-sans-medium text-[15px] leading-5 text-foreground"
        >
          {state}
        </Text>
        <Text
          maxFontSizeMultiplier={CLOCK_MAX_SCALE}
          numberOfLines={1}
          adjustsFontSizeToFit
          className="text-center font-mono text-[60px] leading-[69px] tracking-[-2.4px] text-foreground"
        >
          {formatClock(seconds)}
        </Text>
      </View>
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="mt-1 h-2 overflow-hidden rounded-full bg-surface-raised"
      >
        <View
          testID="timer-bar"
          className="h-2 rounded-full bg-accent-text"
          style={{ width: `${progress * FULL_PERCENT}%` }}
        />
      </View>
    </View>
  )
}

interface PartsProps {
  readonly parts: readonly CircuitPart[]
  readonly currentId: string | null
}

function Parts({ parts, currentId }: PartsProps): ReactElement {
  return (
    <View className="gap-1">
      {parts.map(({ id, name, dose }) => {
        const isNow = id === currentId
        const text = `${name}, ${formatDose(dose)}`
        return (
          <Text
            key={id}
            accessibilityLabel={isNow ? `${text}, now` : text}
            className={`text-sm leading-5 ${
              isNow ? 'font-sans-semibold text-foreground' : 'font-sans text-muted-foreground'
            }`}
          >
            {text}
          </Text>
        )
      })}
    </View>
  )
}

function Buttons({ item, isDone, setsDone, reading, act }: ExerciseCardProps): ReactElement {
  const { fontScale } = useWindowDimensions()
  const isStacked = fontScale > STACKED_BUTTONS_SCALE
  const share = isStacked ? '' : 'flex-1'

  const pair = (): ReactElement => {
    if (isDone) {
      return (
        <Button
          size="large"
          label="Mark not done"
          look="outline"
          className={share}
          onPress={() => act({ type: 'markNotDone' })}
        />
      )
    }
    if (reading !== null) {
      const isPaused = reading.status === 'paused'
      const skipText =
        item.dose.kind === 'sets' ? 'Skip' : nextStepText(item.dose, reading.segmentIndex)
      return (
        <>
          <Button
            size="large"
            label={isPaused ? 'Resume' : 'Pause'}
            look="outline"
            icon={isPaused ? Play : Pause}
            className={share}
            onPress={() => act({ type: isPaused ? 'resume' : 'pause' })}
          />
          <Button
            size="large"
            label={skipText}
            look="solid"
            icon={skipText === 'Skip' ? SkipForward : Check}
            className={share}
            onPress={() =>
              act({
                type: 'skip',
                itemId: item.id,
                setsDone,
                segmentIndex: reading.segmentIndex,
              })
            }
          />
        </>
      )
    }
    const isCounted = item.dose.kind === 'sets'
    return (
      <>
        <Button
          size="large"
          label={isCounted ? 'All sets done' : 'Mark done'}
          look="outline"
          className={share}
          onPress={() => act({ type: 'markDone', itemId: item.id })}
        />
        <Button
          size="large"
          label={isCounted ? 'Set done' : 'Start'}
          look="solid"
          icon={isCounted ? Check : Play}
          className={share}
          onPress={() =>
            act(isCounted ? { type: 'setDone', itemId: item.id, setsDone } : { type: 'start' })
          }
        />
      </>
    )
  }

  return (
    <View
      testID="exercise-buttons"
      className="gap-2.5"
      style={{ flexDirection: isStacked ? 'column' : 'row' }}
    >
      {pair()}
    </View>
  )
}

interface WayOutProps extends Pick<ExerciseCardProps, 'act'> {
  readonly itemId: string
}

/** For a timer started by accident, or an exercise done without it. */
function WayOut({ itemId, act }: WayOutProps): ReactElement {
  return (
    <View className="flex-row flex-wrap justify-around gap-x-3">
      {(
        [
          ['Start over', 'startOver'],
          ['Mark done', 'markDone'],
        ] as const
      ).map(([label, type]) => (
        <Pressable
          key={type}
          accessibilityRole="button"
          accessibilityLabel={label}
          onPress={() => act({ type, itemId })}
          className="min-h-11 justify-center px-3 active:opacity-60"
        >
          <Text className="font-sans-medium text-sm leading-5 text-accent-text">{label}</Text>
        </Pressable>
      ))}
    </View>
  )
}

/** The exercise under way: its picture, its first cue, its clock and what to press. */
export function ExerciseCard(props: ExerciseCardProps): ReactElement {
  const { item, isDone, setsDone, reading } = props
  const { dose } = item
  const step = reading?.segmentIndex ?? FIRST_STEP
  const segments = timerSegments(dose)
  const isCounted = dose.kind === 'sets'
  const count = isCounted ? setCountText(dose, setsDone, reading !== null) : countText(dose, step)

  const parts = dose.kind === 'circuit' ? dose.parts : []
  const partId = isDone ? null : currentPartId(dose, step)
  const part = parts.find(({ id }) => id === partId)
  const diagram = part?.diagram ?? item.diagram
  const [firstCue, ...otherCues] = part?.cues?.length ? part.cues : item.cues

  const seconds = reading?.remainingSeconds ?? segments?.[FIRST_STEP]?.seconds
  const hasClock = !isDone && seconds !== undefined

  return (
    <View className="mx-4 my-3 gap-3 rounded-xl border border-border bg-surface p-3.5">
      <View>
        <View className="flex-row flex-wrap items-baseline justify-between gap-x-3">
          <Text
            accessibilityRole="header"
            className="shrink font-sans-semibold text-xl leading-7 text-foreground"
          >
            {item.name}
          </Text>
          {isDone || count !== null ? (
            <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
              {isDone ? 'Done' : count}
            </Text>
          ) : null}
        </View>
        <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
          {formatDose(dose)}
        </Text>
        {item.variant === undefined ? null : (
          <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
            {item.variant}
          </Text>
        )}
      </View>
      {diagram === undefined ? null : <Picture diagram={diagram} />}
      {firstCue === undefined ? null : (
        <Text className="text-center font-sans text-sm leading-5 text-muted-foreground">
          {firstCue}
        </Text>
      )}
      {hasClock ? (
        <Clock
          label={isCounted ? 'Rest' : stepLabel(dose, step)}
          seconds={seconds}
          isPaused={reading?.status === 'paused'}
          progress={reading?.progress ?? 0}
        />
      ) : null}
      <Buttons {...props} />
      {isCounted || isDone || reading === null ? null : <WayOut itemId={item.id} act={props.act} />}
      {parts.length === 0 ? null : <Parts parts={parts} currentId={partId} />}
      {otherCues.length === 0 ? null : (
        <View className="gap-1">
          {otherCues.map((cue, index) => (
            <Text key={index} className="font-sans text-sm leading-5 text-muted-foreground">
              {cue}
            </Text>
          ))}
        </View>
      )}
    </View>
  )
}
