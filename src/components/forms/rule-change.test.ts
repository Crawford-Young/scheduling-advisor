import { describe, expect, it } from 'vitest'
import type { SlotRule } from '@/lib/series-slots'
import { sameRule, timesMoved, type RuleFields } from './rule-change'

// Which edits of the form change when a series runs: those make its upcoming
// sessions again, as `updateSeriesFor` decides it.

const JAN_5 = new Date(2026, 0, 5)
const FIELDS: RuleFields = {
  taskDate: JAN_5,
  startTime: '09:00',
  endTime: '10:00',
  allDay: false,
  freq: 'weekly',
  weekdays: [1, 3],
  monthlyMode: 'day',
  nthOrdinal: undefined,
  nthWeekday: undefined,
  untilDate: undefined,
}
const JAN_6 = { taskDate: new Date(2026, 0, 6) }
const FEB_5 = { taskDate: new Date(2026, 1, 5) }
const MONTHLY = { freq: 'monthly' } as const
const NTH = { freq: 'monthly', monthlyMode: 'nth', nthOrdinal: 1, nthWeekday: 1 } as const
const YEARLY = { freq: 'yearly' } as const
const DAILY = { freq: 'daily' } as const

describe('sameRule', () => {
  it.each<readonly [string, Partial<RuleFields>, Partial<RuleFields>, boolean]>([
    ['its days in another order', {}, { weekdays: [3, 1] }, true],
    ['another weekday', {}, { weekdays: [1, 4] }, false],
    ['a weekly rule from another date', {}, JAN_6, true],
    ['another frequency', {}, DAILY, false],
    ['weekdays a daily rule leaves out', DAILY, { ...DAILY, weekdays: [] }, true],
    ['another start', {}, { startTime: '08:00' }, false],
    ['another end', {}, { endTime: '10:30' }, false],
    ['all day', {}, { allDay: true }, false],
    ['a time under all day', { allDay: true }, { allDay: true, startTime: '08:00' }, true],
    ['an end date', {}, { untilDate: JAN_5 }, false],
    ['another day of the month', MONTHLY, { ...MONTHLY, ...JAN_6 }, false],
    ['the same day of another month', MONTHLY, { ...MONTHLY, ...FEB_5 }, true],
    ['the nth weekday', MONTHLY, NTH, false],
    ['another nth', NTH, { ...NTH, nthOrdinal: 2 }, false],
    ['the nth weekday from another date', NTH, { ...NTH, ...JAN_6 }, true],
    ['another month of the year', YEARLY, { ...YEARLY, ...FEB_5 }, false],
    ['the same day of another year', YEARLY, { ...YEARLY, taskDate: new Date(2027, 0, 5) }, true],
    ['no date', MONTHLY, { ...MONTHLY, taskDate: undefined }, false],
    ['no date in a year', YEARLY, { ...YEARLY, taskDate: undefined }, false],
  ])('%s', (_name, a, b, same) => {
    expect(sameRule({ ...FIELDS, ...a }, { ...FIELDS, ...b })).toBe(same)
  })
})

const RULE: SlotRule = {
  title: 'Run',
  startMinutes: 540,
  durationMin: 60,
  freq: 'weekly',
  weekdays: [1, 3],
  slots: [{ slot: 1, startMinutes: 1080, durationMin: 30 }],
  dayVariants: [],
}

describe('timesMoved', () => {
  it.each<readonly [string, Partial<SlotRule>, boolean]>([
    ['nothing', {}, false],
    ['a day’s own title', { dayVariants: [{ weekday: 1, title: 'Laps' }] }, false],
    [
      'a day’s own start, the series’ own',
      { dayVariants: [{ weekday: 1, startMinutes: 540 }] },
      false,
    ],
    ['a day’s own start', { dayVariants: [{ weekday: 1, startMinutes: 600 }] }, true],
    ['a day’s own length', { dayVariants: [{ weekday: 3, slot: 1, durationMin: 45 }] }, true],
    ['a start on a day off the rule', { dayVariants: [{ weekday: 2, startMinutes: 600 }] }, false],
    ['no extra time', { slots: [] }, true],
    ['an extra time’s title', { slots: [{ ...RULE.slots[0]!, title: 'Evening' }] }, false],
  ])('with %s', (_name, change, moved) => {
    expect(timesMoved(RULE, { ...RULE, ...change })).toBe(moved)
  })
})
