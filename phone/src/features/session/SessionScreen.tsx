import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { useIsFetching } from '@tanstack/react-query'
import {
  Stack,
  useIsFocused,
  useLocalSearchParams,
  useNavigation,
  useRoute,
  useRouter,
} from 'expo-router'
import { useNavigationState } from 'expo-router/react-navigation'
import type { SaveCheckInRequest } from '@/api/contract'
import { answerOf } from '@/data/check-in-changes'
import { phoneUses24h } from '@/data/clock'
import { useData } from '@/data/DataProvider'
import { eventKey } from '@/data/queries'
import { useEvent } from '@/data/useEvent'
import { useSaveCheckIn, type SaveResult } from '@/data/useSaveCheckIn'
import { useWaitingEvents } from '@/data/useWaitingCheckIns'
import { useWeek } from '@/data/useWeek'
import type { CheckInAnswer } from '@/features/check-in-queue/check-in-queue'
import { afterCheckIn } from '@/pure/after-check-in'
import { localDateOf } from '@/pure/days'
import type { EventDetail, Habits, PlanItem } from '@/pure/types'
import { clearRun, runKeyOf } from '@/storage/kept-runs'
import { CheckInRefused } from './check-in/CheckInRefused'
import { DayCheckIn } from './check-in/DayCheckIn'
import { SessionCheckIn } from './check-in/SessionCheckIn'
import { SessionDone } from './check-in/SessionDone'
import { InFront } from './check-in/useCheckInForm'
import { EventNotShown } from './EventNotShown'
import { Waits } from './ScreenHeader'
import { SessionPlan } from './SessionPlan'
import type { FinishedRun } from './types'

type Saved = Extract<SaveResult, { readonly ok: true }>
type Refused = Extract<SaveResult, { readonly why: 'refused' }>

/**
 * Where the person is. From the form on, the event is the one the form was opened with: one that
 * is loaded meanwhile must not change what they are filling in.
 */
type Phase =
  | { readonly name: 'run' }
  | { readonly name: 'form'; readonly event: EventDetail; readonly run: FinishedRun | null }
  | {
      readonly name: 'done'
      readonly event: EventDetail
      readonly request: SaveCheckInRequest
      readonly result: Saved
    }
  | {
      readonly name: 'refused'
      readonly event: EventDetail
      readonly request: SaveCheckInRequest
      readonly result: Refused
    }

const NOW = (): number => Date.now()

function itemsOf({ plan }: EventDetail, routeId: string): readonly PlanItem[] {
  return plan?.routes.find(({ id }) => id === routeId)?.items ?? []
}

interface FormProps {
  readonly phase: Extract<Phase, { readonly name: 'form' }>
  readonly onSave: (request: SaveCheckInRequest) => Promise<void>
  readonly onBack: () => void
}

function Form({ phase: { event, run }, onSave, onBack }: FormProps): ReactElement {
  const { title, checkIn } = event
  if (run === null) {
    const saved = checkIn?.kind === 'day' ? checkIn : null
    return <DayCheckIn title={title} saved={saved} nowMs={NOW} onSave={onSave} onBack={onBack} />
  }
  return (
    <SessionCheckIn
      title={title}
      items={itemsOf(event, run.routeId)}
      routeId={run.routeId}
      saved={checkIn?.kind === 'session' ? checkIn : null}
      doneItemIds={run.doneItemIds}
      nowMs={NOW}
      onSave={onSave}
      onBack={onBack}
    />
  )
}

interface OpenEventProps {
  /** As loaded last. */
  readonly event: EventDetail
  readonly onLeave: () => void
  /** Another session is under this one, with what was typed there. */
  readonly isOverSession: boolean
  /** A check-in that waited on the done screen was refused, and the event is being loaded again. */
  readonly onRefused: () => void
}

/** A loaded event: its exercises when it has a plan, then the check-in and what follows. */
function OpenEvent({ event, onLeave, isOverSession, onRefused }: OpenEventProps): ReactElement {
  const router = useRouter()
  const { mode, store, timeZone, nowMs, checkIns } = useData()
  // Here and not on the last screen, so that the week is loaded by the time it is needed.
  const week = useWeek()
  const saveCheckIn = useSaveCheckIn()
  const [phase, setPhase] = useState<Phase>(() =>
    event.plan === null ? { name: 'form', event, run: null } : { name: 'run' },
  )
  const use24h = week.status === 'ready' ? week.use24h : phoneUses24h()
  const date = event.startAt === null ? null : localDateOf(event.startAt, timeZone)
  // Held while it is open: at midnight the demo gives the same event another day, and the session
  // under way must not start again.
  const [runKey] = useState(() => runKeyOf(mode, event.id, date))
  const waits = useWaitingEvents().has(event.id)

  // From the start, so that none is missed between a save and the done screen.
  const [lastAnswer, setLastAnswer] = useState<CheckInAnswer | null>(null)
  useEffect(
    () =>
      checkIns?.queue.onAnswer((answer) => {
        if (answer.eventId === event.id) setLastAnswer(answer)
      }),
    [checkIns, event.id],
  )
  // While one waits, the last answer was for an earlier one.
  const answer = waits ? null : lastAnswer
  const isRefused = phase.name === 'done' && answer?.held === null
  useEffect(() => {
    if (isRefused) onRefused()
  }, [isRefused, onRefused])

  // What is loaded stays: the week drops its habits when they alone fail to load again.
  const [counts, setCounts] = useState<Habits | null>(null)
  const loadedCounts = week.status === 'ready' ? week.habits : null
  if (loadedCounts !== null && loadedCounts !== counts) setCounts(loadedCounts)

  // What is on the screen now, or null once the person left it.
  const current = useRef<Phase | null>(null)
  useEffect(() => {
    current.current = phase
    return () => {
      current.current = null
    }
  }, [phase])

  const save = async (form: FormProps['phase'], request: SaveCheckInRequest): Promise<void> => {
    const { event: opened } = form
    const result = await saveCheckIn(opened.id, request)
    if (result.ok) await clearRun(store, runKey)
    else if (result.why === 'not_kept') throw new Error('The phone did not keep the check-in')
    // An answer that comes late must not take the place of what was opened since.
    if (current.current !== form) return
    if (result.ok) setPhase({ name: 'done', event: opened, request, result })
    else if (result.isShown) onLeave()
    else setPhase({ name: 'refused', event: opened, request, result })
  }

  const content = (): ReactElement => {
    switch (phase.name) {
      case 'run':
        return (
          <SessionPlan
            event={event}
            timeZone={timeZone}
            use24h={use24h}
            store={store}
            runKey={runKey}
            onBack={onLeave}
            onFinish={(run) => setPhase({ name: 'form', event, run })}
          />
        )
      case 'form':
        return (
          <Form
            phase={phase}
            onSave={(request) => save(phase, request)}
            onBack={phase.run === null ? onLeave : () => setPhase({ name: 'run' })}
          />
        )
      case 'refused': {
        const { request, result } = phase
        const items = request.kind === 'session' ? itemsOf(phase.event, request.routeId) : []
        return (
          <CheckInRefused
            title={phase.event.title}
            code={result.code}
            request={request}
            items={items}
            onClose={onLeave}
          />
        )
      }
      case 'done': {
        const later = answer?.held
        const keptNewer = later?.outcome === 'kept_newer' ? later.checkIn : phase.result.keptNewer
        const events = week.status === 'ready' ? week.events : []
        const input = { event: phase.event, events, habits: counts, nowMs, timeZone, use24h }
        return (
          <SessionDone
            {...afterCheckIn(input)}
            answer={keptNewer?.answer ?? answerOf(phase.request)}
            delivery={waits || isRefused ? 'waiting' : 'sent'}
            keptNewer={keptNewer !== undefined}
            closeLabel={isOverSession ? 'Back to the other session' : 'Back to Today'}
            onClose={isOverSession ? onLeave : () => router.dismissTo('/')}
          />
        )
      }
    }
  }

  return (
    <>
      {/* The iPhone's swipe can't ask before it leaves what was entered. */}
      <Stack.Screen options={{ gestureEnabled: phase.name === 'run' }} />
      <Waits value={waits && (phase.name === 'run' || phase.name === 'form')}>{content()}</Waits>
    </>
  )
}

/** The ways out of a session. A reminder can open a second one above it. */
function useWayOut(): Pick<OpenEventProps, 'onLeave' | 'isOverSession'> {
  const router = useRouter()
  const route = useRoute()
  const navigation = useNavigation()
  return {
    onLeave: () => {
      // A link can open a session with no screen under it.
      if (!router.canGoBack()) router.replace('/')
      // Closes this one, also when it is not in front: a save can end late.
      else navigation.dispatch({ type: 'GO_BACK', target: navigation.getState()?.key })
    },
    isOverSession: useNavigationState(
      ({ routes }) =>
        routes[routes.findIndex(({ key }) => key === route.key) - 1]?.name === route.name,
    ),
  }
}

interface EventScreenProps {
  readonly eventId: string
  /** Opened again after a refusal: what is loaded may be what the server just refused. */
  readonly isAgain: boolean
  readonly onRefused: () => void
}

function EventScreen({ eventId, isAgain, onRefused }: EventScreenProps): ReactElement {
  const { mode } = useData()
  const state = useEvent(eventId)
  const isFetching = useIsFetching({ queryKey: eventKey(mode, eventId) }) > 0
  const [awaitsReload, setAwaitsReload] = useState(isAgain)
  if (awaitsReload && !isFetching) setAwaitsReload(false)
  // Once on the screen an event stays there, also when a reload says that it is gone.
  const [shown, setShown] = useState<EventDetail | null>(null)
  if (!awaitsReload && state.status === 'ready' && state.event !== shown) setShown(state.event)

  const wayOut = useWayOut()

  if (awaitsReload) return <EventNotShown state={{ status: 'loading' }} onBack={wayOut.onLeave} />
  if (state.status === 'ready') {
    return <OpenEvent event={state.event} {...wayOut} onRefused={onRefused} />
  }
  if (shown !== null) return <OpenEvent event={shown} {...wayOut} onRefused={onRefused} />
  return <EventNotShown state={state} onBack={wayOut.onLeave} />
}

export function SessionScreen(): ReactElement {
  const { eventId } = useLocalSearchParams<{ eventId: string }>()
  const isFocused = useIsFocused()
  const [refusals, setRefusals] = useState(0)
  const openAgain = useCallback(() => setRefusals((count) => count + 1), [])

  return (
    <InFront value={isFocused}>
      <EventScreen
        key={`${eventId} ${refusals}`}
        eventId={eventId}
        isAgain={refusals > 0}
        onRefused={openAgain}
      />
    </InFront>
  )
}
