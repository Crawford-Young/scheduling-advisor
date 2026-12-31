// The agenda: a section for each day that has something, with the texts of its rows.

import { endMsOf } from './calendar-layout'
import { addDays, formatDayTitle } from './days'
import { formatTime, lengthText } from './event-time'
import { partTime, type DayPart, type DayParts } from './calendar-parts'
import { buildDay } from './today'
import type { Habits } from './types'

const MS_PER_MINUTE = 60_000

export interface AgendaRow {
  readonly key: string
  readonly part: DayPart
  /** "5:30 PM", "All day" or "Until 1:00 AM". */
  readonly time: string
  /** "1 hr, Studio, 1 of 3 this week"; empty when there is nothing to say. */
  readonly detail: string
  /** The whole row, for a screen reader. */
  readonly label: string
}

export interface AgendaSection {
  readonly date: string
  readonly title: string
  readonly subtitle: string
  readonly data: readonly AgendaRow[]
}

export interface AgendaInput {
  readonly today: string
  readonly timeZone: string
  readonly use24h: boolean
  readonly habits: Habits | null
}

export function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function lengthOf({ event, fromBefore }: DayPart): string | null {
  if (event.allDay || fromBefore) return null
  if (event.endAt === null) return null
  const minutes = Math.round((Date.parse(event.endAt) - Date.parse(event.startAt)) / MS_PER_MINUTE)
  return minutes > 0 ? lengthText(minutes) : null
}

/** The habit's week, by the rules Today has. */
function progressOf({ event, date }: DayPart, input: AgendaInput): string | null {
  if (!event.tracked || input.habits === null) return null
  const { timeZone, use24h, habits } = input
  const nowMs = Date.parse(event.startAt)
  const day = buildDay({ events: [event], habits, date, nowMs, timeZone, use24h })
  return day.path[0]?.progress?.text ?? null
}

/** Whether some row says how often its habit was done this week. */
export function showsCounts(days: readonly DayParts[], input: AgendaInput): boolean {
  return days.some(({ allDay, timed }) =>
    [...allDay, ...timed].some((part) => progressOf(part, input) !== null),
  )
}

function rowOf(part: DayPart, input: AgendaInput): AgendaRow {
  const { event, date, fromBefore } = part
  const { timeZone, use24h } = input
  const time =
    event.allDay || fromBefore
      ? capitalized(partTime(part, timeZone, use24h))
      : formatTime(event.startAt, timeZone, use24h)
  const details = [lengthOf(part), event.location, progressOf(part, input)].filter(
    (text) => text !== null,
  )
  return {
    key: `${event.id} ${date}`,
    part,
    time,
    detail: details.join(', '),
    label: [event.title, time, ...details, ...(event.fixed ? ['fixed'] : [])].join(', '),
  }
}

/** "Today" and its date, or a weekday and its date. */
export function titlesOf(date: string, today: string): Pick<AgendaSection, 'title' | 'subtitle'> {
  const dayTitle = formatDayTitle(date)
  if (date === today) return { title: 'Today', subtitle: dayTitle }
  if (date === addDays(today, 1)) return { title: 'Tomorrow', subtitle: dayTitle }
  const [title, subtitle] = dayTitle.split(', ') as [string, string]
  return { title, subtitle }
}

export function agendaSections(days: readonly DayParts[], input: AgendaInput): AgendaSection[] {
  return days
    .map(({ date, allDay, timed }) => ({
      date,
      ...titlesOf(date, input.today),
      data: [...allDay, ...timed].map((part) => rowOf(part, input)),
    }))
    .filter((section) => section.data.length > 0)
}

export interface AgendaPlace {
  readonly section: number
  readonly row: number
}

const TOP: AgendaPlace = { section: 0, row: 0 }

/**
 * Where the list opens. A picked `date` other than today opens at the top, which is that date.
 * Today opens at its first timed event that is not over, else at the next day. The all-day ones
 * stand first and are never over, so they don't count.
 */
export function agendaOpening(
  sections: readonly AgendaSection[],
  today: string,
  nowMs: number,
  date: string,
): AgendaPlace {
  if (date !== today) return TOP
  const section = sections.findIndex((candidate) => candidate.date === today)
  if (section === -1) return TOP
  const row = sections[section]!.data.findIndex(
    ({ part: { event } }) => !event.allDay && endMsOf(event) >= nowMs,
  )
  if (row !== -1) return { section, row }
  return section + 1 < sections.length ? { section: section + 1, row: 0 } : TOP
}
