import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { View } from 'react-native'

import { ScreenModal } from '@/components/ScreenModal'
import { useData } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import { useCalendarRange } from '@/data/useCalendarRange'
import { useEvent } from '@/data/useEvent'
import { useOpenedEvent } from '@/data/useOpenedEvent'
import { openSession } from '@/features/session/way-in'
import { datesFor, isViewName, type CalendarViewName } from '@/pure/calendar'
import type { ScheduleEvent } from '@/pure/types'
import type { KeyValueStore } from '@/storage/key-value'

import { CalendarScreen } from './CalendarScreen'
import { EventDetails } from './EventDetails'
import type { EventDetailsProps } from './types'

const VIEW_KEY = 'cybond.calendar.view'

interface KeptView {
  /** Null until what the phone keeps has been read. */
  readonly view: CalendarViewName | null
  readonly keep: (view: CalendarViewName) => void
}

/** The view chosen last, on this phone. A phone that can't keep it starts on Day. */
function useKeptView(store: KeyValueStore): KeptView {
  const [view, setView] = useState<CalendarViewName | null>(null)

  useEffect(() => {
    void store
      .getItem(VIEW_KEY)
      .catch(() => null)
      .then((kept) => setView(isViewName(kept) ? kept : 'day'))
  }, [store])

  const keep = useCallback(
    (next: CalendarViewName): void => {
      setView(next)
      void store.setItem(VIEW_KEY, next).catch(() => undefined)
    },
    [store],
  )

  return { view, keep }
}

/** The words kept with the event come later: the list of events leaves them out. */
function Opened(props: Omit<EventDetailsProps, 'description'>): ReactElement {
  const state = useEvent(props.event.id)
  const description = state.status === 'ready' ? state.event.description : null

  return (
    // No animation, so there is none to reduce.
    <ScreenModal animationType="none" onRequestClose={props.onClose}>
      <EventDetails {...props} description={description} />
    </ScreenModal>
  )
}

interface ShownProps {
  readonly view: CalendarViewName
  readonly onViewChange: (view: CalendarViewName) => void
}

function Shown({ view, onViewChange }: ShownProps): ReactElement {
  const { today, nowMs, timeZone } = useData()
  // Null follows today, past midnight too.
  const [chosen, setChosen] = useState<string | null>(null)
  const date = chosen ?? today
  const { range, habits, olderHabits, use24h } = useCalendarRange(datesFor(view, date))
  const { event: opened, open, close } = useOpenedEvent()
  const demo = useSession((session) => session.mode === 'demo')

  // Stable, because a new callback in the middle of a swipe drops the swipe.
  const onDateChange = useCallback(
    (next: string): void => setChosen(next === today ? null : next),
    [today],
  )
  const toSession = useCallback(
    (event: ScheduleEvent): void => {
      close()
      openSession(event)
    },
    [close],
  )

  return (
    <>
      <CalendarScreen
        view={view}
        onViewChange={onViewChange}
        date={date}
        onDateChange={onDateChange}
        range={range}
        today={today}
        nowMs={nowMs}
        timeZone={timeZone}
        use24h={use24h}
        habits={habits}
        olderHabits={olderHabits}
        demo={demo}
        onOpenEvent={open}
      />
      {opened === null ? null : (
        <Opened
          event={opened}
          today={today}
          timeZone={timeZone}
          use24h={use24h}
          onOpenSession={toSession}
          onClose={close}
        />
      )}
    </>
  )
}

/** The Calendar tab: which view and date are shown, and the event that is open. */
export function CalendarTab(): ReactElement {
  const { view, keep } = useKeptView(useData().store)
  if (view === null) return <View className="flex-1 bg-background" />

  return <Shown view={view} onViewChange={keep} />
}
