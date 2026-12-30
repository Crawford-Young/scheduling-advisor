import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { Modal, View } from 'react-native'
import { router } from 'expo-router'

import { useData } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import { useCalendarRange } from '@/data/useCalendarRange'
import { useEventDescription } from '@/data/useEventDescription'
import { datesFor, isViewName, type CalendarViewName } from '@/pure/calendar'
import type { ScheduleEvent } from '@/pure/types'
import type { KeyValueStore } from '@/storage/key-value'

import { CalendarScreen } from './CalendarScreen'
import { EventDetails } from './EventDetails'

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
  const [opened, setOpened] = useState<ScheduleEvent | null>(null)
  const description = useEventDescription(opened?.id ?? null)
  const demo = useSession((session) => session.mode === 'demo')

  // Stable, because a new callback in the middle of a swipe drops the swipe.
  const onDateChange = useCallback(
    (next: string): void => setChosen(next === today ? null : next),
    [today],
  )
  const close = useCallback((): void => setOpened(null), [])
  const toSession = useCallback((event: ScheduleEvent): void => {
    setOpened(null)
    router.navigate({ pathname: '/session/[eventId]', params: { eventId: event.id } })
  }, [])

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
        onOpenEvent={setOpened}
      />
      {opened === null ? null : (
        // No animation, so there is none to reduce.
        <Modal animationType="none" onRequestClose={close}>
          <EventDetails
            event={opened}
            description={description}
            today={today}
            timeZone={timeZone}
            use24h={use24h}
            onOpenSession={toSession}
            onCheckIn={toSession}
            onClose={close}
          />
        </Modal>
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
