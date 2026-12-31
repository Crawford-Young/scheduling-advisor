import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react'
import { AccessibilityInfo, View } from 'react-native'
import { useIsFocused } from 'expo-router'

import { useData } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import { useCalendarRange } from '@/data/useCalendarRange'
import { useEvent } from '@/data/useEvent'
import { useOpenedEvent } from '@/data/useOpenedEvent'
import { setEventToOpen, useEventToOpen } from '@/features/reminders/event-to-open'
import { openSession } from '@/features/session/way-in'
import { datesFor, isViewName, rangeLabel, type CalendarViewName } from '@/pure/calendar'
import { localDateOf } from '@/pure/days'
import { slotsOf } from '@/pure/event-form'
import { nextFreeStart, type Slot } from '@/pure/event-times'
import type { EventDetail, ScheduleEvent } from '@/pure/types'
import type { KeyValueStore } from '@/storage/key-value'

import { CalendarScreen } from './CalendarScreen'
import { ChangeSheet, isOnShow, useChangeQuestions, type AskedEvent } from './ChangeFlow'
import { EventEditor, type EditorStart } from './editor/EventEditor'
import { EventDetails } from './EventDetails'
import { MonthPicker } from './MonthPicker'
import { SheetHost, useSheetBack } from './Sheet'
import type { EventDetailsProps, Proposed } from './types'
import { useMove } from './useMove'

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

const NOT_LOADED = {
  offline: 'There is no connection, so this event can’t be edited now.',
  failed: 'This event did not load, so it can’t be edited now.',
} as const

interface OpenedProps extends Pick<
  EventDetailsProps,
  'event' | 'today' | 'timeZone' | 'use24h' | 'onOpenSession' | 'onClose'
> {
  readonly onEdit: (event: AskedEvent) => void
  readonly onDelete: (event: AskedEvent) => void
  /** Set while no event can be changed; `why` is null while there is nothing to say of it. */
  readonly blocked: { readonly why: string | null } | null
}

/** The words kept with the event come later: the list of events leaves them out. */
function Opened({ onEdit, onDelete, blocked, ...props }: OpenedProps): ReactElement {
  const state = useEvent(props.event.id)
  const [trouble, setTrouble] = useState<string | null>(null)
  useSheetBack(props.onClose)

  // A load that is tried again reads as a first one, and the buttons stay through it.
  const [failure, setFailure] = useState<keyof typeof NOT_LOADED | null>(null)
  const reason = state.status === 'error' && state.reason !== 'gone' ? state.reason : null
  if (reason !== null && reason !== failure) setFailure(reason)
  const failed = reason ?? (state.status === 'loading' ? failure : null)

  if (blocked !== null) {
    const description = state.status === 'ready' ? state.event.description : null
    return <EventDetails {...props} description={description} trouble={blocked.why} />
  }
  if (state.status === 'ready') {
    const { event } = state
    return (
      <EventDetails
        {...props}
        description={event.description}
        onEdit={() => onEdit(event)}
        onDelete={() => onDelete(event)}
      />
    )
  }
  if (failed === null) return <EventDetails {...props} description={null} trouble={trouble} />
  // The form needs all of the event; a delete only what the list has of it.
  const explain = (): void => {
    setTrouble(NOT_LOADED[failed])
    // While it is tried again there is nothing to start.
    if (state.status === 'error') state.retry()
  }
  return (
    <EventDetails
      {...props}
      description={null}
      trouble={trouble}
      onEdit={explain}
      onDelete={() => onDelete(props.event)}
    />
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
  const [picking, setPicking] = useState(false)
  const [editor, setEditor] = useState<EditorStart | null>(null)
  const [proposed, setProposed] = useState<Proposed | null>(null)
  const kept = chosen ?? today
  const inView = (day: string): boolean => datesFor(view, kept).includes(day)
  const proposedDay = proposed === null ? kept : localDateOf(proposed.startAt, timeZone)
  // Along with an event that is being made, and back if it is not.
  const date = inView(proposedDay) ? kept : proposedDay
  const range = useCalendarRange(datesFor(view, date))
  const { range: loaded, habits, olderHabits, use24h, freshSinceMs } = range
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

  const deleting = useChangeQuestions({ onDeleted: close })
  const move = useMove({ ...loaded, freshSinceMs })
  const isFocused = useIsFocused()
  // Of a tapped reminder. Only the calendar in front takes it, on its first drawing too. An open
  // form or question comes first: what follows on it would take the place of this one.
  const isAsking = editor !== null || deleting.stage !== null || move.sheet !== null
  const toOpen = useEventToOpen(({ event }) => event)
  useEffect(() => {
    if (toOpen === null || !isFocused || isAsking) return
    setEventToOpen(null)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPicking(false)
    onDateChange(toOpen.localDate)
    open(toOpen)
  }, [toOpen, isFocused, isAsking, onDateChange, open])

  const { placed, isLocked, sign, unsure } = move
  const events = useMemo(() => placed(loaded.events), [placed, loaded.events])
  const clock = { timeZone, use24h }

  function add(): void {
    const next = nextFreeStart(nowMs, timeZone)
    addAt(inView(next.day) ? next : { ...next, day: kept })
  }
  function addAt(slot: Slot): void {
    setEditor({ kind: 'new', slot })
  }
  function closeEditor(): void {
    setEditor(null)
    setProposed(null)
  }
  function showSaved(event: EventDetail): void {
    closeEditor()
    const { startAt } = event
    if (startAt === null) return close()
    const { day } = slotsOf(event, timeZone).start!
    if (!inView(day)) onDateChange(day)
    if (editor?.kind === 'edit') {
      open({ ...event, startAt, localDate: localDateOf(startAt, timeZone) })
    }
  }

  function pickDate(day: string): void {
    setPicking(false)
    // The header names only the month, so a screen reader needs to hear what came up.
    AccessibilityInfo.announceForAccessibility(rangeLabel(datesFor(view, day)))
    onDateChange(day)
  }

  function sheet(): ReactElement | null {
    if (picking && isFocused) {
      const stopPicking = (): void => setPicking(false)
      return <MonthPicker date={date} today={today} onPick={pickDate} onClose={stopPicking} />
    }
    if (editor !== null) {
      return (
        <EventEditor
          {...clock}
          start={editor}
          onSaved={showSaved}
          onClose={closeEditor}
          onPropose={setProposed}
        />
      )
    }
    if (isOnShow(deleting.stage)) {
      return <ChangeSheet {...clock} questions={deleting} onCancel={deleting.dismiss} />
    }
    // A modal would lie over the session that a tapped reminder opened.
    if (opened !== null && isFocused) {
      return (
        <Opened
          {...clock}
          key={opened.id}
          event={events.find(({ id }) => id === opened.id) ?? opened}
          today={today}
          onOpenSession={toSession}
          onEdit={(event) => setEditor({ kind: 'edit', event })}
          onDelete={(event) => deleting.ask(event, null)}
          onClose={close}
          blocked={isLocked ? { why: move.trouble } : null}
        />
      )
    }
    // Last, so what is said of a move waits until what is open is closed. A modal would also come up
    // over another tab, or over a session.
    if (move.sheet === null || !isFocused) return null
    return <ChangeSheet {...clock} questions={move.sheet} onCancel={move.onCancel} />
  }

  return (
    <>
      <CalendarScreen
        view={view}
        onViewChange={onViewChange}
        date={date}
        onDateChange={onDateChange}
        range={{ ...loaded, events }}
        today={today}
        nowMs={nowMs}
        timeZone={timeZone}
        use24h={use24h}
        habits={habits}
        olderHabits={olderHabits}
        demo={demo}
        onOpenEvent={open}
        onAdd={add}
        onPickDate={() => setPicking(true)}
        onAddAt={addAt}
        onDrop={move.onDrop}
        isLocked={isLocked}
        sign={sign}
        unsure={unsure}
        proposed={proposed}
      />
      <SheetHost>{sheet()}</SheetHost>
    </>
  )
}

/** The Calendar tab: which view and date are shown, and the event that is open. */
export function CalendarTab(): ReactElement {
  const { view, keep } = useKeptView(useData().store)
  if (view === null) return <View className="flex-1 bg-background" />

  return <Shown view={view} onViewChange={keep} />
}
