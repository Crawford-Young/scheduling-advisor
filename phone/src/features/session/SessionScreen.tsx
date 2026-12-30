import { useState, type ReactElement } from 'react'
import { Stack, useLocalSearchParams, useRouter } from 'expo-router'
import type { SaveCheckInRequest } from '@/api/contract'
import { phoneUses24h } from '@/data/clock'
import { useData } from '@/data/DataProvider'
import { useEvent } from '@/data/useEvent'
import { useSaveCheckIn, type SaveResult } from '@/data/useSaveCheckIn'
import { useWeek } from '@/data/useWeek'
import { afterCheckIn } from '@/pure/after-check-in'
import { localDateOf } from '@/pure/days'
import type { EventDetail, Habits, PlanItem } from '@/pure/types'
import { clearRun, runKeyOf } from '@/storage/kept-runs'
import { CheckInRefused } from './check-in/CheckInRefused'
import { DayCheckIn } from './check-in/DayCheckIn'
import { SessionCheckIn } from './check-in/SessionCheckIn'
import { SessionDone } from './check-in/SessionDone'
import { NotSaved } from './check-in/useCheckInForm'
import { EventNotShown } from './EventNotShown'
import { whyNotSaved } from './not-saved'
import { SessionPlan } from './SessionPlan'
import type { FinishedRun } from './types'

type Saved = Extract<SaveResult, { readonly ok: true }>
type Refused = Extract<SaveResult, { readonly ok: false }>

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
}

/** An event that is loaded: its exercises when it has a plan, then the check-in and what follows. */
function OpenEvent({ event, onLeave }: OpenEventProps): ReactElement {
  const router = useRouter()
  const { mode, store, timeZone, nowMs } = useData()
  // Here and not on the last screen, so that the week is loaded by the time it is needed.
  const week = useWeek()
  const saveCheckIn = useSaveCheckIn()
  const [phase, setPhase] = useState<Phase>(() =>
    event.plan === null ? { name: 'form', event, run: null } : { name: 'run' },
  )
  const use24h = week.status === 'ready' ? week.use24h : phoneUses24h()
  const date = event.startAt === null ? null : localDateOf(event.startAt, timeZone)
  const runKey = runKeyOf(mode, event.id, date)

  // What is loaded stays: the week drops its habits when they alone fail to load again.
  const [counts, setCounts] = useState<Habits | null>(null)
  const loadedCounts = week.status === 'ready' ? week.habits : null
  if (loadedCounts !== null && loadedCounts !== counts) setCounts(loadedCounts)

  const save = async (opened: EventDetail, request: SaveCheckInRequest): Promise<void> => {
    const result = await saveCheckIn(opened.id, request)
    if (result.ok) {
      await clearRun(store, runKey)
      setPhase({ name: 'done', event: opened, request, result })
    } else if (result.kind === 'refused') {
      setPhase({ name: 'refused', event: opened, request, result })
    } else {
      throw new NotSaved(whyNotSaved(result.kind))
    }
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
            onSave={(request) => save(phase.event, request)}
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
        const { delivery, keptNewer } = phase.result
        const events = week.status === 'ready' ? week.events : []
        const input = { event: phase.event, events, habits: counts, nowMs, timeZone, use24h }
        return (
          <SessionDone
            {...afterCheckIn(input)}
            answer={keptNewer?.answer ?? answerOf(phase.request)}
            delivery={delivery}
            keptNewer={keptNewer !== undefined}
            onClose={() => router.dismissTo('/')}
          />
        )
      }
    }
  }

  return (
    <>
      {/* The iPhone's swipe can't ask before it leaves what was entered. */}
      <Stack.Screen options={{ gestureEnabled: phase.name === 'run' }} />
      {content()}
    </>
  )
}

function answerOf(request: SaveCheckInRequest): 'did' | 'didnt' {
  if (request.kind === 'day') return request.answer
  return request.results.some(({ status }) => status !== 'skipped') ? 'did' : 'didnt'
}

function EventScreen({ eventId }: { readonly eventId: string }): ReactElement {
  const router = useRouter()
  const state = useEvent(eventId)
  // Once on the screen an event stays there, also when a reload says that it is gone.
  const [shown, setShown] = useState<EventDetail | null>(null)
  if (state.status === 'ready' && state.event !== shown) setShown(state.event)

  // A link can open a session with no screen under it.
  const leave = (): void => (router.canGoBack() ? router.back() : router.replace('/'))

  if (state.status === 'ready') return <OpenEvent event={state.event} onLeave={leave} />
  if (shown !== null) return <OpenEvent event={shown} onLeave={leave} />
  return <EventNotShown state={state} onBack={leave} />
}

export function SessionScreen(): ReactElement {
  const { eventId } = useLocalSearchParams<{ eventId: string }>()
  return <EventScreen key={eventId} eventId={eventId} />
}
