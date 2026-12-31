import type { SeriesFreq } from '@/lib/schemas/series'
import { daySlots, ruleWeekdays, type SlotRule } from '@/lib/series-slots'

// Whether the series form's fields change when the series runs: a save that does
// makes its upcoming sessions again (`updateSeriesFor`), so the count of the ones
// it would open is asked with it (docs/agents/series-and-habits.md).

/** The form's time and Repeat fields. */
export interface RuleFields {
  readonly taskDate: Date | undefined
  readonly startTime: string
  readonly endTime: string
  readonly allDay: boolean
  readonly freq: SeriesFreq | 'none'
  readonly weekdays: readonly number[]
  readonly monthlyMode: 'day' | 'nth'
  readonly nthOrdinal: number | undefined
  readonly nthWeekday: number | undefined
  readonly untilDate: Date | undefined
}

/** The days a rule names: the fields of its own frequency, and no other. */
function namedDays(fields: RuleFields): readonly unknown[] {
  switch (fields.freq) {
    case 'weekly':
      return [...fields.weekdays].sort((a, b) => a - b)
    case 'monthly':
      return fields.monthlyMode === 'nth'
        ? ['nth', fields.nthOrdinal, fields.nthWeekday]
        : [fields.taskDate?.getDate()]
    case 'yearly':
      return [fields.taskDate?.getMonth(), fields.taskDate?.getDate()]
    default:
      return []
  }
}

function ruleKey(fields: RuleFields): string {
  return JSON.stringify([
    fields.freq,
    namedDays(fields),
    fields.allDay || [fields.startTime, fields.endTime],
    fields.untilDate?.toDateString(),
  ])
}

/** Whether two states of the fields are one rule at one time of the day. */
export function sameRule(a: RuleFields, b: RuleFields): boolean {
  return ruleKey(a) === ruleKey(b)
}

function timesKey(rule: SlotRule): string {
  return JSON.stringify(
    ruleWeekdays(rule).map((weekday) =>
      daySlots(rule, weekday).map(({ slot, startMinutes, durationMin }) => [
        slot,
        startMinutes,
        durationMin,
      ]),
    ),
  )
}

/** Whether two rules with the same days run at other times on any of them; titles aside. */
export function timesMoved(before: SlotRule, after: SlotRule): boolean {
  return timesKey(before) !== timesKey(after)
}
