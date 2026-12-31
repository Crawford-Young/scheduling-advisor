import { useIsFetching, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { Alert } from 'react-native'
import { router, usePathname } from 'expo-router'

import { Overlay } from '@/components/Overlay'
import { useScreenModalOpen } from '@/components/ScreenModal'
import { loadedEvent } from '@/data/check-in-changes'
import { useData } from '@/data/DataProvider'
import { showWritten } from '@/data/event-changes'
import { eventKey } from '@/data/queries'
import { useSession } from '@/data/session-store'
import { useEvent, type EventState } from '@/data/useEvent'
import { EventNotShown } from '@/features/session/EventNotShown'
import { hasSession, openSession } from '@/features/session/way-in'
import { localDateOf } from '@/pure/days'
import type { ScheduleEvent } from '@/pure/types'

import { setEventToOpen } from './event-to-open'
import { getPhoneNotifications } from './phone-notifications'

const CALENDAR = '/calendar'
const SESSIONS = '/session/'
/** The addresses of the tabs: at any other one, something lies over them. */
const TABS: readonly string[] = ['/', CALENDAR, '/habits', '/cy', '/me']

/** Asked before a session is left, because what is typed in its check-in goes with it. */
function askToLeave(onStay: () => void, onLeave: () => void): void {
  Alert.alert(
    'Leave this session?',
    'The reminder opens in the calendar. A check-in you have not saved will be lost.',
    [
      { text: 'Stay', style: 'cancel', onPress: onStay },
      { text: 'Leave', style: 'destructive', onPress: onLeave },
    ],
  )
}

interface OpeningProps {
  readonly eventId: string
  readonly onDone: () => void
}

/**
 * Goes to the event of one tapped reminder. What the phone knows of it is enough to go there at
 * once; it is loaded all the same, because only the server knows that it is gone.
 */
function Opening({ eventId, onDone }: OpeningProps): ReactElement | null {
  const { mode, timeZone } = useData()
  const client = useQueryClient()
  const path = usePathname()
  const inSession = path.startsWith(SESSIONS)
  const signingOut = useSession((session) => session.signingOut)
  const covered = useScreenModalOpen()
  const isFetching = useIsFetching({ queryKey: eventKey(mode, eventId) }) > 0
  const loaded = useEvent(eventId)
  const [known] = useState(() => loadedEvent(client, mode, eventId))
  const [step, setStep] = useState<'finding' | 'asking' | 'there'>('finding')
  const isShown = useRef(false)
  useEffect(() => {
    isShown.current = true
    return () => {
      isShown.current = false
    }
  }, [])

  const found = loaded.status === 'ready' ? loaded.event : known
  // An event that lost its time is in no calendar any more.
  const state: EventState =
    loaded.status === 'ready' && loaded.event.startAt === null
      ? { status: 'error', reason: 'gone', retry: onDone }
      : loaded
  const isGone = state.status === 'error' && state.reason === 'gone'

  const goThere = (event: ScheduleEvent): void => {
    if (hasSession(event)) {
      // It loads the event itself, and says how that went.
      openSession(event)
      onDone()
      return
    }
    const show = (): void => {
      // A week that was loaded before the event came or moved would take it for deleted.
      if (known === undefined && loaded.status === 'ready') {
        void showWritten(client, mode, { eventId, scope: 'event', now: loaded.event })
      }
      setEventToOpen(event)
      setStep('there')
    }
    if (!inSession) {
      show()
      // To navigate from over the tabs would put a second set of them on top.
      if (TABS.includes(path)) router.navigate(CALENDAR)
      else router.dismissTo(CALENDAR)
      return
    }
    setStep('asking')
    askToLeave(onDone, () => {
      // The question can outlast the sign-in.
      if (!isShown.current) return
      show()
      router.dismissTo(CALENDAR)
    })
  }

  useEffect(() => {
    if (step === 'finding' && !isGone && found !== undefined && found.startAt !== null) {
      const { startAt } = found
      // Going there is the effect, and the step only says that it happened.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      goThere({ ...found, startAt, localDate: localDateOf(startAt, timeZone) })
    }
    // Not before the load ended: it may still say that the event is gone.
    if (step === 'there' && !isGone && !isFetching) onDone()
  })

  // The question, a sheet and a sign-out come first.
  if (step === 'asking' || covered || signingOut) return null
  if (state.status === 'ready' || (!isGone && found !== undefined)) return null
  return (
    <Overlay onBack={onDone}>
      <EventNotShown title="Event" state={state} onBack={onDone} />
    </Overlay>
  )
}

interface Tap {
  /** Null once it was handled. */
  readonly eventId: string | null
  readonly count: number
}

/** Goes to the event when its reminder is tapped. Shows only what keeps it from that. */
export function OpenedReminder(): ReactElement | null {
  const { mode, ready } = useData()
  const [{ eventId, count }, setTap] = useState<Tap>({ eventId: null, count: 0 })

  useEffect(() => {
    const stop = getPhoneNotifications()?.onOpened((opened) => {
      if (opened.mode !== mode) return
      // The last tap wins: one the calendar has not opened yet gives way.
      setEventToOpen(null)
      setTap((last) => ({ eventId: opened.eventId, count: last.count + 1 }))
    })
    return () => {
      stop?.()
      // Not for whoever comes next.
      setEventToOpen(null)
    }
  }, [mode])

  const onDone = useCallback(
    (): void => setTap((last) => (last.count === count ? { ...last, eventId: null } : last)),
    [count],
  )

  // A tap can come first, when it started the app: it waits here for what the phone keeps.
  if (eventId === null || !ready) return null
  return <Opening key={count} eventId={eventId} onDone={onDone} />
}
