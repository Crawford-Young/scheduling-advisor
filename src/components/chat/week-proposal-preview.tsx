'use client'
import * as React from 'react'
import {
  BLOCK_VARIANT_CLASS,
  MINUTES_PER_DAY,
  isoToDayMinutes,
  type BlockVariant,
  type DayEvent,
  type PreviewState,
} from '@/components/chat/day-proposal-preview'
import { minutesSinceMidnight } from '@/components/chat/proposal-series'
import type { DayLookup } from '@/components/chat/use-day-events'
import { localDayRange, type DayRange } from '@/lib/chat/day-range'
import { firstWeekDates, localDayOfWeek } from '@/lib/chat/first-week'
import { overlapsSlot, type ProposalSlot } from '@/lib/chat/overlaps-fixed'
import { parseLocalDate } from '@/lib/chat/proposal-until'
import type { DayOfWeek } from '@/lib/chat/weekdays'
import { MINUTES_PER_HOUR } from '@/lib/series-generation'
import { cn } from '@/lib/utils'

const HOURS_PER_DAY = MINUTES_PER_DAY / MINUTES_PER_HOUR
const HOUR_HEIGHT_PX = 14
const MIN_BLOCK_HEIGHT_PX = 6
/** Free time shown before the first session and after the last. */
const AXIS_MARGIN_MINUTES = 60
const MIN_AXIS_HOURS = 4
/** Up to this many hours, every second one is labelled; past it, every fourth. */
const SHORT_AXIS_HOURS = 8
const SHORT_AXIS_LABEL_STEP = 2
const TALL_AXIS_LABEL_STEP = 4
const HOUR_PAD_WIDTH = 2
const MAX_NAMED_TITLES = 3
const FAILED_TEXT = 'Your own events could not be loaded, so only the new sessions are shown.'
// Fixed names, not `Intl`: the server and the browser must write the same text.
const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const

/** The hour labels sit left of the seven columns, in the space this leaves. */
const AXIS_GUTTER_CLASS = 'ml-8'
/**
 * The day preview's solid look with a darker edge: these blocks hold no text, so
 * the edge is all that sets one apart from the page and the lines of the grid.
 */
const EVENT_CLASS = cn(BLOCK_VARIANT_CLASS.solid, 'border-muted-foreground')
/** Thicker and ringed, so a session that meets an event is told apart without its colour. */
const OVERLAP_CLASS = 'border-2 ring-1 ring-foreground'

interface Axis {
  readonly startHour: number
  readonly endHour: number
}

interface StripDay {
  readonly date: string
  readonly weekday: DayOfWeek
  readonly dayOfMonth: number
  readonly month: string
  readonly range: DayRange
}

interface MinuteSpan {
  readonly from: number
  readonly to: number
}

/** One of the person's events on one day, in that day's minutes. */
interface PlacedEvent extends MinuteSpan {
  readonly event: DayEvent
}

/** A new session and the person's events it meets. */
interface MetSession {
  readonly slot: ProposalSlot
  readonly met: readonly DayEvent[]
}

interface DayColumn {
  readonly day: StripDay
  readonly allDay: readonly DayEvent[]
  readonly timed: readonly PlacedEvent[]
  readonly sessions: readonly MetSession[]
}

function stripDay(date: string): StripDay {
  const local = parseLocalDate(date)
  return {
    date,
    weekday: localDayOfWeek(date),
    dayOfMonth: local.getDate(),
    month: MONTH_NAMES[local.getMonth()]!,
    range: localDayRange(date),
  }
}

/** Whole hours around every session, at least four: the end moves first, then the start. */
function axisFor(sessions: readonly ProposalSlot[]): Axis {
  const first = Math.min(...sessions.map(({ start }) => minutesSinceMidnight(start)))
  const last = Math.max(...sessions.map(({ end }) => minutesSinceMidnight(end)))
  const startHour = Math.max(0, Math.floor((first - AXIS_MARGIN_MINUTES) / MINUTES_PER_HOUR))
  const endHour = Math.min(
    HOURS_PER_DAY,
    Math.max(
      Math.ceil((last + AXIS_MARGIN_MINUTES) / MINUTES_PER_HOUR),
      startHour + MIN_AXIS_HOURS,
    ),
  )
  return { startHour: Math.min(startHour, endHour - MIN_AXIS_HOURS), endHour }
}

/** Half-open, except that an event of no length still counts where it starts. */
function touches(start: number, end: number, from: number, to: number): boolean {
  return start < to && (end > from || start === from)
}

function touchesDay({ start, end }: DayEvent, { dayStart, dayEnd }: DayRange): boolean {
  return touches(Date.parse(start), Date.parse(end), Date.parse(dayStart), Date.parse(dayEnd))
}

function hasLength({ start, end }: DayEvent): boolean {
  return Date.parse(start) < Date.parse(end)
}

/** By start, and the longer first, so a short event is painted over a long one. */
function byStart(a: DayEvent, b: DayEvent): number {
  return Date.parse(a.start) - Date.parse(b.start) || Date.parse(b.end) - Date.parse(a.end)
}

function dayColumn(
  date: string,
  sessions: readonly ProposalSlot[],
  events: readonly DayEvent[],
  { startHour, endHour }: Axis,
): DayColumn {
  const day = stripDay(date)
  const onDay = events.filter((event) => touchesDay(event, day.range))
  return {
    day,
    allDay: onDay.filter((event) => event.allDay),
    timed: onDay
      .filter((event) => !event.allDay)
      .map((event) => ({
        event,
        from: isoToDayMinutes(event.start, day.range),
        to: isoToDayMinutes(event.end, day.range),
      }))
      .filter(({ from, to }) =>
        touches(from, to, startHour * MINUTES_PER_HOUR, endHour * MINUTES_PER_HOUR),
      ),
    sessions: sessions
      .filter((slot) => slot.date === date)
      .map((slot) => ({ slot, met: overlapsSlot(slot, onDay.filter(hasLength), day.range) })),
  }
}

function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`
}

/** What the strip shows, in words: the week, the sessions, and the events once they are in. */
function stripLabel(
  columns: readonly DayColumn[],
  sessionCount: number,
  lookup: DayLookup,
  state: PreviewState,
): string {
  const [first, last] = [columns[0]!.day, columns.at(-1)!.day].map(
    ({ weekday, dayOfMonth, month }) => `${weekday} ${dayOfMonth} ${month}`,
  )
  const week = `First week, ${first} to ${last}`
  const sessions = plural(sessionCount, 'new session')
  const shown = new Set(
    columns.flatMap(({ allDay, timed }) => [...allDay, ...timed.map(({ event }) => event)]),
  ).size
  if (lookup.status !== 'ready') return state === 'removed' ? `${week}.` : `${week}: ${sessions}.`
  if (state === 'removed') {
    return shown === 0 ? `${week}: nothing of yours.` : `${week}: ${shown} of your events.`
  }
  return shown === 0
    ? `${week}: ${sessions}, and nothing else of yours.`
    : `${week}: ${sessions} among ${shown} of your events.`
}

/**
 * The events a session meets that are not fixed, each title once with its days.
 * The fixed ones are in the card's own warning.
 */
function movableText(columns: readonly DayColumn[]): string | null {
  const met = columns.flatMap(({ day, sessions }) =>
    sessions
      .flatMap((session) => session.met)
      .filter((event) => !event.fixed)
      .map((event) => ({ event, weekday: day.weekday })),
  )
  if (met.length === 0) return null
  const daysByTitle = new Map<string, Set<DayOfWeek>>()
  for (const { event, weekday } of met) {
    daysByTitle.set(event.title, (daysByTitle.get(event.title) ?? new Set()).add(weekday))
  }
  const names = [...daysByTitle].map(([title, days]) => `${title} (${[...days].join(', ')})`)
  const rest = names.length - MAX_NAMED_TITLES
  const lead =
    new Set(met.map(({ event }) => event)).size === 1
      ? 'Overlaps an event you can move'
      : 'Overlaps events you can move'
  return `${lead}: ${names.slice(0, MAX_NAMED_TITLES).join(', ')}${rest > 0 ? ` and ${rest} more` : ''}.`
}

interface WeekBlockProps extends MinuteSpan {
  readonly date: string
  readonly axis: Axis
  readonly variant: BlockVariant
  readonly overlap?: boolean
}

/** One event or session, cut to the axis, and never past its bottom. */
function WeekBlock({
  date,
  axis: { startHour, endHour },
  variant,
  from,
  to,
  overlap = false,
}: WeekBlockProps): React.JSX.Element {
  const bottom = (endHour - startHour) * HOUR_HEIGHT_PX
  const offset = (minutes: number): number =>
    Math.min(Math.max((minutes / MINUTES_PER_HOUR - startHour) * HOUR_HEIGHT_PX, 0), bottom)
  const height = Math.max(offset(to) - offset(from), MIN_BLOCK_HEIGHT_PX)
  const top = Math.min(offset(from), bottom - height)
  return (
    <div
      data-testid="week-block"
      data-variant={variant}
      data-day={date}
      data-overlap={overlap ? 'true' : undefined}
      className={cn(
        'absolute right-px rounded-sm border',
        // A session starts further in, so an event under it shows beside it.
        variant === 'solid'
          ? cn('left-px', EVENT_CLASS)
          : cn('left-1.5', BLOCK_VARIANT_CLASS[variant]),
        overlap && OVERLAP_CLASS,
      )}
      style={{ top: `${top}px`, height: `${height}px` }}
    />
  )
}

interface HourLinesProps {
  readonly axis: Axis
}

function HourLines({ axis: { startHour, endHour } }: HourLinesProps): React.JSX.Element {
  const hours = endHour - startHour
  const step = hours <= SHORT_AXIS_HOURS ? SHORT_AXIS_LABEL_STEP : TALL_AXIS_LABEL_STEP
  return (
    <>
      {Array.from({ length: Math.ceil(hours / step) }, (_, index) => index * step).map((offset) => (
        <div
          key={offset}
          className="border-border absolute inset-x-0 border-t"
          style={{ top: `${offset * HOUR_HEIGHT_PX}px` }}
        >
          <span className="text-muted-foreground absolute right-full mr-1 -translate-y-1/2 text-[10px] leading-none tabular-nums">
            {`${String(startHour + offset).padStart(HOUR_PAD_WIDTH, '0')}:00`}
          </span>
        </div>
      ))}
    </>
  )
}

export interface WeekProposalPreviewProps {
  /** The first of the seven days, a local `YYYY-MM-DD`. */
  readonly date: string
  /** The new sessions; never empty. */
  readonly sessions: readonly ProposalSlot[]
  /** The person's events in those days, looked up once by the card. */
  readonly lookup: DayLookup
  readonly state: PreviewState
}

/**
 * Seven small day columns with a proposal's new sessions among the person's own
 * events. The hours come from the sessions alone, so the strip keeps its height
 * when the lookup lands. The blocks hold no text: the label says it in words.
 */
export function WeekProposalPreview({
  date,
  sessions,
  lookup,
  state,
}: WeekProposalPreviewProps): React.JSX.Element {
  const axis = axisFor(sessions)
  const events = lookup.status === 'ready' ? [...lookup.events].sort(byStart) : []
  const columns = firstWeekDates(date).map((day) => dayColumn(day, sessions, events, axis))
  const movable = state === 'ghost' ? movableText(columns) : null
  return (
    <div className="space-y-1.5">
      <div
        role="img"
        aria-label={stripLabel(columns, sessions.length, lookup, state)}
        data-testid="week-proposal-preview"
        className="border-border bg-background overflow-hidden rounded-md border p-1"
      >
        <div
          className={cn(
            'text-muted-foreground grid grid-cols-7 text-center text-[10px] leading-tight',
            AXIS_GUTTER_CLASS,
          )}
        >
          {columns.map(({ day }) => (
            <div key={day.date}>
              <div>{day.weekday}</div>
              <div className="text-foreground">{day.dayOfMonth}</div>
            </div>
          ))}
        </div>
        <div className={cn('my-1 grid h-1.5 grid-cols-7', AXIS_GUTTER_CLASS)}>
          {columns.map(({ day, allDay }) => (
            <div key={day.date} className="px-px">
              {allDay.length > 0 && (
                <div
                  data-testid="week-all-day"
                  data-day={day.date}
                  className={cn('h-full rounded-sm border', EVENT_CLASS)}
                />
              )}
            </div>
          ))}
        </div>
        <div
          className={cn('relative', AXIS_GUTTER_CLASS)}
          style={{ height: `${(axis.endHour - axis.startHour) * HOUR_HEIGHT_PX}px` }}
        >
          <HourLines axis={axis} />
          <div className="relative grid h-full grid-cols-7">
            {columns.map(({ day, timed, sessions: onDay }) => (
              <div key={day.date} className="border-border relative border-l">
                {timed.map(({ event, from, to }) => (
                  <WeekBlock
                    key={event.id}
                    date={day.date}
                    axis={axis}
                    variant="solid"
                    from={from}
                    to={to}
                  />
                ))}
                {state !== 'removed' &&
                  onDay.map(({ slot, met }) => (
                    <WeekBlock
                      key={slot.start}
                      date={day.date}
                      axis={axis}
                      variant={state}
                      from={minutesSinceMidnight(slot.start)}
                      to={minutesSinceMidnight(slot.end)}
                      overlap={met.length > 0}
                    />
                  ))}
              </div>
            ))}
          </div>
        </div>
      </div>
      {lookup.status === 'failed' && <p className="text-muted-foreground text-xs">{FAILED_TEXT}</p>}
      {movable !== null && <p className="text-muted-foreground text-xs break-words">{movable}</p>}
    </div>
  )
}
