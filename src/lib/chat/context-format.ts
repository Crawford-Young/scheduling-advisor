import { zonedWeekBounds } from '@/lib/weekly-fit'

/**
 * Pure formatting of the volatile chat context block: no database and no
 * auth. `context-builder.ts` loads the user's data and renders it through
 * these, so anything else that needs the same block text shares the format.
 */

/** Every line break, folded so a stored text stays on its own context line. */
const LINE_BREAKS = /[\r\n\v\f\u0085\u2028\u2029]+/g
/** A start or end marker in any case, spacing or dash, with the space around it. */
const CONTEXT_MARKER = /\s*\p{Pd}+\s*(?:current|end)\s+context\s*\p{Pd}+\s*/giu

/**
 * cybond-specs#52: a title, a detail summary, a label or the zone is the
 * person's own or imported text, so it is data inside the block, never part
 * of its frame. Line breaks fold onto the one line, and the start and end
 * markers are taken out until none is left (taking one out can join the text
 * around it into another), so no text can close the block early or open a
 * fake one. Ordinary text passes byte for byte.
 */
export function contextData(text: string): string {
  let cleaned = text.replace(LINE_BREAKS, ' ')
  for (let previous = ''; previous !== cleaned;) {
    previous = cleaned
    cleaned = cleaned.replace(CONTEXT_MARKER, ' ')
  }
  return cleaned
}

/** Today, the Sunday–Saturday week and the wall-clock formatters, all in one zone. */
export interface ContextClock {
  readonly todayStr: string
  readonly weekRange: string
  readonly weekStart: Date
  readonly weekEnd: Date
  formatDate(instant: Date): string
  formatTime(instant: Date): string
}

export function contextClock(now: Date, timezone: string): ContextClock {
  const dateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone })
  const timeFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  // The week header, this-week fit and event window all use the viewer's
  // Sunday–Saturday week in `timezone` (the route passes the tz cookie's
  // zone, #85), the same bounds the Events page uses (computeWeeklyFit), so
  // the numbers Cy sees match what the user sees.
  const { start: weekStart, end: weekEnd } = zonedWeekBounds(now, timezone)
  const lastDayOfWeek = new Date(weekEnd.getTime() - 1)
  return {
    todayStr: dateFormatter.format(now),
    weekRange: `${dateFormatter.format(weekStart)} – ${dateFormatter.format(lastDayOfWeek)}`,
    weekStart,
    weekEnd,
    formatDate: (instant) => dateFormatter.format(instant),
    formatTime: (instant) => timeFormatter.format(instant),
  }
}

export interface ContextEvent {
  /** The event's short ref for this turn (`turn-refs.ts`), never its id. */
  readonly ref: string
  readonly title: string
  readonly startAt: Date
  readonly allDay: boolean
  readonly completed: boolean
  /** cybond-specs#9: Cy plans around fixed events (stable-prefix rule). */
  readonly fixed: boolean
}

/** Wording of an all-day event's time on its context line. */
export const ALL_DAY_LABEL = 'all day'

/**
 * An event's start as its context line shows it, in the clock's zone:
 * `YYYY-MM-DD HH:mm`, or `YYYY-MM-DD all day`. Cy names the event it edits or
 * deletes in this form (cybond-specs#51, `event-target.ts`).
 */
export function formatContextStart(
  startAt: Date,
  allDay: boolean,
  clock: Pick<ContextClock, 'formatDate' | 'formatTime'>,
): string {
  return `${clock.formatDate(startAt)} ${allDay ? ALL_DAY_LABEL : clock.formatTime(startAt)}`
}

export function formatContextEventLine(event: ContextEvent, clock: ContextClock): string {
  const start = formatContextStart(event.startAt, event.allDay, clock)
  const status = event.completed ? 'done' : 'pending'
  const fixed = event.fixed ? ' [fixed]' : ''
  return `  [${event.ref}] ${contextData(event.title)} · ${start} — ${status}${fixed}`
}

/** A detail-block summary, indented under its event line. */
export function formatContextDetailLine(summary: string): string {
  return `    · ${contextData(summary)}`
}

export interface ContextHabit {
  /** The habit's series ref for this turn, never its id. */
  readonly ref: string
  readonly title: string
  /** The series pattern label, e.g. from `formatSeriesLabel`. */
  readonly label: string
  readonly completed: number
  readonly target: number | null
}

/** "target N/wk · this week c/N", or a bare count when the habit has no target. */
function fitLabel(completed: number, target: number | null): string {
  return target === null
    ? `no weekly target · this week ${completed}`
    : `target ${target}/wk · this week ${completed}/${target}`
}

export function formatContextHabitLine(habit: ContextHabit): string {
  const fit = fitLabel(habit.completed, habit.target)
  return `  [${habit.ref}] ${contextData(habit.title)} — ${contextData(habit.label)} · ${fit}`
}

// `formatSeriesLabel`'s time rendering — the context block is a fixed
// convention (not user-preference-threaded), 24h keeps it compact/unambiguous
// for the model.
export const SERIES_LABEL_USE_24H = true

export interface ContextSeries {
  /** The series' ref for this turn, never its id. */
  readonly ref: string
  readonly title: string
  readonly label: string
}

export function formatContextSeriesLine(series: ContextSeries): string {
  return `  [${series.ref}] ${contextData(series.title)} — ${contextData(series.label)}`
}

export interface ContextBlockParts {
  readonly todayStr: string
  readonly weekRange: string
  readonly timezone: string
  readonly balance: number
  /** Newline-joined lines; an empty string renders as "(none)". */
  readonly habitLines: string
  readonly eventLines: string
  readonly seriesLines: string
  /** Whether a row the lines above would have listed was left out as a Google import (#429). */
  readonly importedLeftOut?: boolean
}

/**
 * #429: Cy plans the current week from this block unless it says items are left
 * out (the system prompt and the `getWeekSchedule` description). So the line
 * says it, names the tool and says this week too, or Cy would book over an
 * imported event. Fixed text: it carries nothing of what was left out.
 */
const IMPORTED_LEFT_OUT_LINE =
  '  Some items imported from a connected calendar are not listed in this context. Before you plan or answer about any week, this week included, call getWeekSchedule to see them.'

export function renderContextBlock(parts: ContextBlockParts): string {
  const leftOut = parts.importedLeftOut ? `\n${IMPORTED_LEFT_OUT_LINE}` : ''
  return `--- Current Context ---
Date: ${parts.todayStr}
Week: ${parts.weekRange}
Timezone: ${contextData(parts.timezone)}
Credits remaining: ${parts.balance}

Habits (tracked series, with this week's progress):
${parts.habitLines || '  (none)'}

This week's events:
${parts.eventLines || '  (none)'}${leftOut}

Repeating series (not tracked as habits):
${parts.seriesLines || '  (none)'}
--- End Context ---`
}
