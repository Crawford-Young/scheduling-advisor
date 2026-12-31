'use client'
import * as React from 'react'
import type { DayEvent } from '@/components/chat/day-proposal-preview'
import type { ScheduleState } from '@/components/chat/schedule-panel'
import type { AppEvent, CreatedEvent, EventProposal } from '@/components/chat/tool-result-renderer'
import { getPanelWeek } from '@/server/actions/day-events'
import { noticeActionError } from '@/lib/action-error-notice'
import { localWeekRange } from '@/lib/chat/day-range'
import { panelWeekOf } from '@/lib/chat/panel-week'
import type { CalendarEvent } from '@/lib/ui'

/** A proposed, not yet confirmed time is drawn in this colour, and nothing else is. */
const PROPOSED_COLOR: CalendarEvent['color'] = 'violet'

const COLOR_BY_TYPE: Readonly<Partial<Record<AppEvent['type'], CalendarEvent['color']>>> = {
  task: 'blue',
  goal: 'amber',
  habit: 'green',
}

/** Every week in here is a Sunday, `YYYY-MM-DD`, read by `panelWeekOf`. */
interface PanelState extends ScheduleState {
  /** The week the calendar shows, which the person can change; absent while none is drawn. */
  readonly shown?: string
  /** A change was confirmed: from then on each week shown is read from the calendar. */
  readonly live: boolean
  /** The weeks read since the last confirmed change. */
  readonly read: readonly string[]
  /** The week whose last read did not answer. */
  readonly unread?: string
  /** Goes up when earlier reads no longer count: an answer to an older one is dropped. */
  readonly asked: number
  /** `WeekCalendarView` draws new events only when this changes. */
  readonly resyncToken: number
}

interface CyShowed {
  readonly type: 'cyShowed'
  readonly week: string
  readonly events: readonly AppEvent[]
}
interface Proposed {
  readonly type: 'proposed'
  readonly week: string
  readonly ghost: CalendarEvent
}
interface Resolved {
  readonly type: 'resolved'
  readonly toolCallId: string
  readonly outcome: 'confirmed' | 'denied'
  readonly created?: CreatedEvent
}
interface Confirmed {
  readonly type: 'confirmed'
  readonly currentWeek: string
}
interface Shown {
  readonly type: 'shown'
  readonly week: string | undefined
}
interface Retried {
  readonly type: 'retried'
}
interface Answered {
  readonly type: 'answered'
  readonly week: string
  readonly asked: number
  /** Null: the calendar could not be read. */
  readonly stored: readonly DayEvent[] | null
}
type PanelAction = CyShowed | Proposed | Resolved | Confirmed | Shown | Retried | Answered

const INITIAL: PanelState = {
  visible: false,
  events: [],
  live: false,
  read: [],
  asked: 0,
  resyncToken: 0,
}

/** The week that has to be read now, if any. */
function weekDue({ live, shown, weekStart, read }: PanelState): string | undefined {
  const week = shown ?? weekStart
  return live && week !== undefined && !read.includes(week) ? week : undefined
}

/** The calendar cannot draw a time that is no time. */
function isDrawable({ start, end }: { readonly start: string; readonly end: string }): boolean {
  return !Number.isNaN(Date.parse(start)) && !Number.isNaN(Date.parse(end))
}

/** Local-wall-clock ISO from a `YYYY-MM-DD` date + `HH:MM` time — matches the confirm path. */
function proposedInstant(date: string, time: string): string | undefined {
  const [y, mo, d] = date.split('-').map(Number)
  const [h, m] = time.split(':').map(Number)
  const instant = new Date(y!, mo! - 1, d!, h!, m!)
  return Number.isNaN(instant.getTime()) ? undefined : instant.toISOString()
}

/** The events drawn once `week` was read: what is stored there, and what the read says nothing of. */
function withWeekRead(
  events: readonly CalendarEvent[],
  week: string,
  stored: readonly DayEvent[],
): readonly CalendarEvent[] {
  const { dayStart, dayEnd } = localWeekRange(week)
  const from = Date.parse(dayStart)
  const to = Date.parse(dayEnd)
  const storedIds = new Set(stored.map((e) => e.id))
  // The read has no colour of its own: one already drawn keeps the one it has.
  const drawnColor = new Map(events.map((e) => [e.id, e.color]))
  const isElsewhere = ({ id, start, end }: CalendarEvent): boolean =>
    !storedIds.has(id) &&
    ((Date.parse(start) < from && Date.parse(end) <= from) || Date.parse(start) >= to)
  return [
    ...stored.map(({ id, title, start, end, allDay }): CalendarEvent => ({
      id,
      title,
      start,
      end,
      allDay,
      color: drawnColor.get(id) ?? 'default',
    })),
    ...events.filter((e) => e.color === PROPOSED_COLOR || isElsewhere(e)),
  ]
}

function reduce(state: PanelState, action: PanelAction): PanelState {
  switch (action.type) {
    case 'cyShowed': {
      // Cy's list is as old as its message; after a change only the calendar is drawn.
      if (state.live) return { ...state, visible: true, weekStart: action.week }
      return {
        ...state,
        visible: true,
        weekStart: action.week,
        events: action.events.filter(isDrawable).map(({ id, title, start, end, type }) => ({
          id,
          title,
          start,
          end,
          color: COLOR_BY_TYPE[type] ?? 'default',
        })),
        resyncToken: state.resyncToken + 1,
      }
    }
    case 'proposed':
      // The tool-result mount effect can report a proposal again on each stream
      // delta; a second ghost with the same id would collide keys.
      if (state.events.some((e) => e.id === action.ghost.id)) return state
      return {
        ...state,
        visible: true,
        weekStart: action.week,
        events: [...state.events, action.ghost],
        resyncToken: state.resyncToken + 1,
      }
    case 'resolved': {
      const { toolCallId, outcome, created } = action
      // The real event goes too: a card drawn again can report it a second time.
      const rest = state.events.filter((e) => e.id !== toolCallId && e.id !== created?.id)
      const resyncToken = state.resyncToken + 1
      if (outcome === 'denied') return { ...state, events: rest, resyncToken }
      return {
        ...state,
        // Shown at once; the read then says what is stored.
        events: created
          ? [
              ...rest,
              {
                id: created.id,
                title: created.title,
                start: created.start,
                end: created.end,
                color: 'default',
              },
            ]
          : rest,
        live: state.live || state.visible,
        read: [],
        asked: state.asked + 1,
        resyncToken,
      }
    }
    case 'confirmed':
      return {
        ...state,
        live: true,
        weekStart: state.weekStart ?? action.currentWeek,
        read: [],
        asked: state.asked + 1,
      }
    case 'shown':
      return { ...state, shown: action.week }
    case 'retried':
      return { ...state, unread: undefined, asked: state.asked + 1 }
    case 'answered': {
      const { week, asked, stored } = action
      if (asked !== state.asked) return state
      if (stored === null) return { ...state, unread: week }
      return {
        ...state,
        visible: true,
        events: withWeekRead(state.events, week, stored),
        read: [...state.read, week],
        unread: undefined,
        resyncToken: state.resyncToken + 1,
      }
    }
  }
}

export interface SchedulePanelControl {
  readonly state: ScheduleState
  readonly resyncToken: number
  /** The week shown could not be read since the last change. */
  readonly outOfDate: boolean
  readonly onRetry: () => void
  readonly onDayShown: (day: string | undefined) => void
  readonly onScheduleUpdate: (weekStart: string, events: readonly AppEvent[]) => void
  readonly onEventProposed: (proposal: EventProposal) => void
  readonly onEventResolved: (
    toolCallId: string,
    outcome: 'confirmed' | 'denied',
    created?: CreatedEvent,
  ) => void
  /** Something was, or may have been, changed: read the calendar again. */
  readonly onChanged: () => void
}

/**
 * What the schedule panel beside a chat draws. Until a change is confirmed it
 * is what Cy listed and proposed; from then on each week shown is read from the
 * calendar, once per change, and never worked out from a card's words.
 */
export function useSchedulePanel(): SchedulePanelControl {
  const [state, dispatch] = React.useReducer(reduce, INITIAL)
  const due = weekDue(state)
  const { asked } = state

  React.useEffect(() => {
    if (due === undefined) return
    getPanelWeek(localWeekRange(due))
      .catch((error: unknown) => {
        noticeActionError(error)
        return null
      })
      .then((stored) => dispatch({ type: 'answered', week: due, asked, stored }))
  }, [due, asked])

  const onDayShown = React.useCallback((day: string | undefined): void => {
    dispatch({ type: 'shown', week: day === undefined ? undefined : panelWeekOf(day) })
  }, [])

  return {
    state,
    resyncToken: state.resyncToken,
    outOfDate: due !== undefined && state.unread === due,
    onRetry: () => dispatch({ type: 'retried' }),
    onDayShown,
    onScheduleUpdate: (weekStart, events) =>
      dispatch({ type: 'cyShowed', week: panelWeekOf(weekStart), events }),
    onEventProposed: (p) => {
      // TODO(recurrence): show all in-week occurrences as ghosts. v1 keeps the
      // single anchor-day violet ghost; a recurring proposal (p.recurrence set)
      // still renders one ghost here.
      const start = proposedInstant(p.date, p.start)
      const end = proposedInstant(p.date, p.end)
      if (start === undefined || end === undefined) return
      dispatch({
        type: 'proposed',
        week: panelWeekOf(p.date),
        ghost: { id: p.toolCallId, title: p.title, start, end, color: PROPOSED_COLOR },
      })
    },
    onEventResolved: (toolCallId, outcome, created) =>
      dispatch({ type: 'resolved', toolCallId, outcome, created }),
    onChanged: () => dispatch({ type: 'confirmed', currentWeek: panelWeekOf(undefined) }),
  }
}
