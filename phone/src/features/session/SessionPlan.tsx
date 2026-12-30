import { useCallback, useRef, type ReactElement, type ReactNode } from 'react'
import { Pressable, ScrollView, Text, View, type ScrollViewInstance } from 'react-native'
import { useReducedMotion } from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { Plan, PlanRoute } from '@/pure/types'
import { ActionButton } from './ActionButton'
import { ExerciseCard } from './ExerciseCard'
import { ExerciseRow } from './ExerciseRow'
import { RoutePicker } from './RoutePicker'
import { chosenRoute, doneInOrder, isUntouched, setsDoneOf } from './run-state'
import type { RunMoment } from './run-step'
import { planSignature } from './run-store'
import { SessionHeader, type SessionHeaderProps } from './SessionHeader'
import type { SessionProps } from './types'
import { useSessionRun, type RunIntent } from './useSessionRun'

/** Space above the opened exercise when it scrolls into view. */
const SCROLL_MARGIN = 12
const SKELETON_ROWS = 4

interface FrameProps {
  readonly session: SessionProps
  readonly progress: SessionHeaderProps['progress']
  readonly children: ReactNode
}

function Frame({ session, progress, children }: FrameProps): ReactElement {
  const { event, timeZone, use24h, onBack } = session
  const { top } = useSafeAreaInsets()

  return (
    <View className="flex-1 bg-background" style={{ paddingTop: top }}>
      <SessionHeader
        event={event}
        timeZone={timeZone}
        use24h={use24h}
        onBack={onBack}
        progress={progress}
      />
      {children}
    </View>
  )
}

/** The shape of the list, still: nothing here moves. */
function Loading(): ReactElement {
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Loading your session"
      className="gap-5 px-4 pt-5"
    >
      {Array.from({ length: SKELETON_ROWS }, (_, index) => (
        <View key={index} className="h-12 rounded-lg bg-surface-raised" />
      ))}
    </View>
  )
}

interface ExerciseListProps {
  readonly route: PlanRoute
  readonly moment: RunMoment
  readonly act: (intent: RunIntent) => void
  readonly canChangeRoute: boolean
}

function ExerciseList({ route, moment, act, canChangeRoute }: ExerciseListProps): ReactElement {
  const { state, reading } = moment
  const scroll = useRef<ScrollViewInstance>(null)
  const shownId = useRef<string | null>(null)
  const isMotionReduced = useReducedMotion()
  const open = useCallback((itemId: string) => act({ type: 'open', itemId }), [act])

  // Where it is, is known only once it is laid out; later layouts of the same one leave the
  // list where the person scrolled it.
  const bringIntoView = (itemId: string, y: number): void => {
    if (shownId.current === itemId) return
    shownId.current = itemId
    scroll.current?.scrollTo({ y: Math.max(0, y - SCROLL_MARGIN), animated: !isMotionReduced })
  }

  return (
    <ScrollView ref={scroll} className="flex-1" contentContainerClassName="pb-4 pt-1.5">
      {canChangeRoute ? (
        <View className="flex-row flex-wrap items-center justify-between gap-x-3 px-4">
          <Text className="font-sans text-sm leading-5 text-muted-foreground">{route.name}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Pick another version"
            onPress={() => act({ type: 'changeRoute' })}
            className="min-h-11 justify-center active:opacity-60"
          >
            <Text className="font-sans-medium text-sm leading-5 text-accent-text">
              Pick another version
            </Text>
          </Pressable>
        </View>
      ) : null}
      {state.openId === null ? (
        <Text className="px-4 py-3 font-sans-semibold text-base text-foreground">
          All exercises done.
        </Text>
      ) : null}
      {route.items.map((item) => {
        const isDone = state.doneIds.includes(item.id)
        if (item.id !== state.openId) {
          return <ExerciseRow key={item.id} item={item} isDone={isDone} onOpen={open} />
        }
        return (
          <View
            key={item.id}
            testID="open-exercise"
            onLayout={({ nativeEvent }) => bringIntoView(item.id, nativeEvent.layout.y)}
          >
            <ExerciseCard
              item={item}
              isDone={isDone}
              setsDone={setsDoneOf(state, item.id)}
              reading={reading}
              act={act}
            />
          </View>
        )
      })}
    </ScrollView>
  )
}

interface RunningProps {
  readonly session: SessionProps
  readonly plan: Plan
}

function Running({ session, plan }: RunningProps): ReactElement {
  const { store, runKey, onFinish } = session
  const { bottom } = useSafeAreaInsets()
  const { moment, act } = useSessionRun(plan, store, runKey)
  const route = moment === null ? null : chosenRoute(plan, moment.state)

  if (moment === null) {
    return (
      <Frame session={session} progress={null}>
        <Loading />
      </Frame>
    )
  }
  if (route === null) {
    return (
      <Frame session={session} progress={null}>
        <ScrollView>
          <RoutePicker
            routes={plan.routes}
            onPick={(routeId) => act({ type: 'pickRoute', routeId })}
          />
        </ScrollView>
      </Frame>
    )
  }

  const { state } = moment
  const finish = (): void => {
    // Nothing goes on behind the check-in, and coming back finds the timer where it was.
    const { state: last } = act({ type: 'pause' }) ?? moment
    onFinish({ routeId: route.id, doneItemIds: doneInOrder(plan, last) })
  }

  return (
    <Frame session={session} progress={{ done: state.doneIds.length, total: route.items.length }}>
      <ExerciseList
        route={route}
        moment={moment}
        act={act}
        canChangeRoute={plan.routes.length > 1 && isUntouched(state)}
      />
      <View
        className="border-t border-border bg-background px-4 pt-3"
        style={{ paddingBottom: Math.max(bottom, SCROLL_MARGIN) }}
      >
        <ActionButton
          label="Finish and check in"
          look={state.openId === null ? 'solid' : 'outline'}
          onPress={finish}
        />
      </View>
    </Frame>
  )
}

/** A session with its exercises and timers, up to the check-in. */
export function SessionPlan(props: SessionProps): ReactElement {
  const { event, runKey } = props
  const { plan } = event

  if (plan === null || !plan.routes.some(({ items }) => items.length > 0)) {
    return (
      <Frame session={props} progress={null}>
        <Text className="px-4 pt-4 font-sans text-base text-foreground">
          This session has no exercises.
        </Text>
      </Frame>
    )
  }
  // Another plan, or another account's run, is another session: nothing carries over.
  return <Running key={`${runKey}\n${planSignature(plan)}`} session={props} plan={plan} />
}
