import { buildHabits, type HabitsInput } from './habits'
import type { Habit, Habits } from './types'

const ZONE = 'UTC'
// A Tuesday, in a week that runs Sunday January 3 to Saturday January 9.
const TODAY = '2027-01-05'

function habit(over: Partial<Habit> = {}): Habit {
  return {
    id: 'a',
    title: 'Water the plants',
    pattern: 'daily',
    weeklyTarget: 5,
    completedThisWeek: 2,
    nextStartAt: '2027-01-07T18:00:00.000Z',
    ...over,
  }
}

function input(habits: Habit[], over: Partial<HabitsInput> = {}): HabitsInput {
  const week: Habits = { timeZone: ZONE, weekStart: '2027-01-03', weekEnd: '2027-01-09', habits }
  const nowMs = Date.parse('2027-01-05T16:00:00.000Z')
  return { habits: week, today: TODAY, nowMs, timeZone: ZONE, use24h: false, ...over }
}

const rowOf = (over: Partial<Habit>, rest: Partial<HabitsInput> = {}) =>
  buildHabits(input([habit(over)], rest)).rows[0]!

describe('the line on top', () => {
  it('counts done sessions against the targets, none counted beyond its target', () => {
    const { line } = buildHabits(
      input([
        habit({ id: 'a', weeklyTarget: 5, completedThisWeek: 2 }),
        habit({ id: 'b', weeklyTarget: 3, completedThisWeek: 4 }),
        habit({ id: 'c', weeklyTarget: null, completedThisWeek: 6 }),
      ]),
    )
    expect(line).toBe('5 of 8 done this week.')
  })

  it('counts what is done when no habit has a target', () => {
    const { line } = buildHabits(
      input([habit({ weeklyTarget: null, completedThisWeek: 2 }), habit({ weeklyTarget: 0 })]),
    )
    expect(line).toBe('4 done this week.')
  })

  it('names the week when the counts are from an earlier one', () => {
    const { line } = buildHabits(input([habit()], { today: '2027-01-11' }))
    expect(line).toBe('2 of 5 done the week of Sunday, Jan 3.')
  })
})

describe('the count of a row', () => {
  it('has a bar per session of the target', () => {
    expect(rowOf({}).progress).toEqual({ text: '2 of 5 this week', segments: 5, filled: 2 })
  })

  it('draws bars up to a target of seven', () => {
    expect(rowOf({ weeklyTarget: 7 }).progress.segments).toBe(7)
  })

  it('is text alone over seven', () => {
    expect(rowOf({ weeklyTarget: 8 }).progress).toEqual({
      text: '2 of 8 this week',
      segments: null,
      filled: 2,
    })
  })

  it('is the number done when there is no target', () => {
    expect(rowOf({ weeklyTarget: null }).progress).toEqual({
      text: '2 this week',
      segments: null,
      filled: 0,
    })
    expect(rowOf({ weeklyTarget: null }).met).toBe(false)
  })

  it('is met at the target and beyond, with no bar past it', () => {
    expect(rowOf({ completedThisWeek: 4 }).met).toBe(false)
    expect(rowOf({ completedThisWeek: 5 }).met).toBe(true)
    expect(rowOf({ completedThisWeek: 6 }).progress.filled).toBe(5)
  })

  it('says "that week" for an earlier week', () => {
    expect(rowOf({}, { today: '2027-01-10' }).progress.text).toBe('2 of 5 that week')
  })
})

describe('what is next', () => {
  it('names the weekday within the coming week', () => {
    expect(rowOf({}).nextText).toBe('Next: Thursday at 6:00 PM')
    expect(rowOf({ nextStartAt: '2027-01-11T09:30:00.000Z' }).nextText).toBe(
      'Next: Monday at 9:30 AM',
    )
  })

  it('says today, on a 24 hour clock too', () => {
    const row = rowOf({ nextStartAt: '2027-01-05T18:00:00.000Z' }, { use24h: true })
    expect(row.nextText).toBe('Next: today at 18:00')
  })

  it('reads the day in the zone asked for', () => {
    const row = rowOf({ nextStartAt: '2027-01-06T03:00:00.000Z' }, { timeZone: 'America/Denver' })
    expect(row.nextText).toBe('Next: today at 8:00 PM')
  })

  it('gives the date when the weekday alone would mislead', () => {
    expect(rowOf({ nextStartAt: '2027-01-12T18:00:00.000Z' }).nextText).toBe(
      'Next: Tuesday, Jan 12 at 6:00 PM',
    )
    // A clock behind the list's, so that a day before today is still ahead.
    const nowMs = Date.parse('2027-01-04T12:00:00.000Z')
    expect(rowOf({ nextStartAt: '2027-01-04T18:00:00.000Z' }, { nowMs }).nextText).toBe(
      'Next: Monday, Jan 4 at 6:00 PM',
    )
  })

  it('says when nothing is planned', () => {
    expect(rowOf({ nextStartAt: null }).nextText).toBe('Nothing planned next')
  })
})

describe('the sentence read aloud', () => {
  it('holds the name, the count and what is next', () => {
    expect(rowOf({}).label).toBe('Water the plants: 2 of 5 this week, next: Thursday at 6:00 PM.')
  })

  it('says a met target is done', () => {
    expect(rowOf({ completedThisWeek: 5, nextStartAt: null }).label).toBe(
      'Water the plants: done, 5 of 5 this week, nothing planned next.',
    )
  })
})

describe('a next time that has passed', () => {
  const nextStartAt = '2027-01-05T15:00:00.000Z'

  it('is left out of the row and of its sentence', () => {
    const row = rowOf({ nextStartAt })
    expect(row.nextText).toBeNull()
    expect(row.label).toBe('Water the plants: 2 of 5 this week.')
  })

  it('stays while it is now or ahead', () => {
    const row = rowOf({ nextStartAt }, { nowMs: Date.parse(nextStartAt) })
    expect(row.nextText).toBe('Next: today at 3:00 PM')
  })
})
