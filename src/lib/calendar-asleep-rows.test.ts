import { describe, expect, it } from 'vitest'
import { asleepRowsByWidth, type AsleepRowsQuery } from '@/lib/calendar-asleep-rows'

const NEW_YORK = 'America/New_York'
const WINDOWS = Array.from({ length: 7 }, () => ({ wake: 9, sleep: 17 }))
const NONE = { before: false, after: false }
const BEFORE = { before: true, after: false }
const AFTER = { before: false, after: true }

/** An event between two New York wall-clock times in March 2028 (EST, UTC−5, until the 12th). */
function event(from: string, to: string, allDay = false): AsleepRowsQuery['events'][number] {
  return {
    start: new Date(`2028-03-${from}:00-05:00`).toISOString(),
    end: new Date(`2028-03-${to}:00-05:00`).toISOString(),
    allDay,
  }
}

function rows(query: Partial<AsleepRowsQuery>): ReturnType<typeof asleepRowsByWidth> {
  return asleepRowsByWidth({
    events: [],
    view: undefined,
    date: '2028-03-07',
    dayWindows: WINDOWS,
    timeZone: NEW_YORK,
    now: new Date('2028-03-07T15:00:00Z'),
    ...query,
  })
}

describe('asleepRowsByWidth', () => {
  it('reserves nothing when no event is hidden', () => {
    expect(rows({})).toEqual({ phone: NONE, desktop: NONE })
    expect(rows({ events: [event('07T09:00', '07T17:00')] })).toEqual({
      phone: NONE,
      desktop: NONE,
    })
  })

  it('reserves the row over the grid for an event that ends by wake', () => {
    const { desktop } = rows({ events: [event('07T07:00', '07T09:00')] })
    expect(desktop).toEqual(BEFORE)
  })

  it('reserves the row under the grid for an event that starts at bedtime', () => {
    const { desktop } = rows({ events: [event('07T17:00', '07T18:00')] })
    expect(desktop).toEqual(AFTER)
  })

  it('ignores an event the grid draws cut at an edge', () => {
    const events = [event('07T08:00', '07T09:30'), event('07T16:30', '07T18:00')]
    expect(rows({ events }).desktop).toEqual(NONE)
  })

  it('ignores an all-day event, which has a row of its own', () => {
    expect(rows({ events: [event('07T00:00', '08T00:00', true)] }).desktop).toEqual(NONE)
  })

  it('splits an overnight event at midnight, as the grid does', () => {
    expect(rows({ events: [event('07T23:00', '08T07:00')] }).desktop).toEqual({
      before: true,
      after: true,
    })
    // Ending at midnight, it has no piece on the next day.
    expect(rows({ events: [event('07T22:00', '08T00:00')] }).desktop).toEqual(AFTER)
    // The days between are drawn whole, so only the ends can hide.
    expect(rows({ events: [event('07T12:00', '09T12:00')] }).desktop).toEqual(NONE)
  })

  it('splits by the instant a day begins, as the grid does', () => {
    // Half a minute past midnight is a piece of its own on the next day.
    const late = { start: '2028-03-08T03:00:00Z', end: '2028-03-08T05:00:30Z', allDay: false }
    expect(rows({ events: [late] }).desktop).toEqual({ before: true, after: true })
    // Santiago's 3 September 2028 begins at 01:00 (the clocks skip midnight),
    // so an event that ends then has no piece on it.
    const santiago = { timeZone: 'America/Santiago', view: 'day', date: '2028-09-03' } as const
    const atDayStart = {
      start: '2028-09-03T02:00:00Z',
      end: '2028-09-03T04:00:00Z',
      allDay: false,
    }
    expect(rows({ ...santiago, events: [atDayStart] }).desktop).toEqual(NONE)
  })

  it('drops the seconds, as the grid does', () => {
    // Ending 30 seconds past wake, it ends at wake: still hidden.
    const past = { start: '2028-03-07T13:00:00Z', end: '2028-03-07T14:00:30Z', allDay: false }
    expect(rows({ events: [past] }).desktop).toEqual(BEFORE)
  })

  it('keeps an event whose UTC day is outside the range its local day is in', () => {
    // 23:00–23:30 on the last shown day (12 March, EDT) is already the 13th in UTC.
    const late = { start: '2028-03-13T03:00:00Z', end: '2028-03-13T03:30:00Z', allDay: false }
    expect(rows({ events: [late] }).desktop).toEqual(AFTER)
    // 05:00 on the 6th in Kiritimati (UTC+14) is still the 5th in UTC.
    const early = { start: '2028-03-05T15:00:00Z', end: '2028-03-05T16:00:00Z', allDay: false }
    expect(rows({ events: [early], timeZone: 'Pacific/Kiritimati' }).desktop).toEqual(BEFORE)
  })

  it('opens a phone on 3 days and a desktop on a week, as the navigator does', () => {
    // The date is the middle of 3 days (6–8 March) and the week's second day (6–12 March).
    expect(rows({ events: [event('08T06:00', '08T07:00')] })).toEqual({
      phone: BEFORE,
      desktop: BEFORE,
    })
    expect(rows({ events: [event('09T06:00', '09T07:00')] })).toEqual({
      phone: NONE,
      desktop: BEFORE,
    })
    expect(rows({ events: [event('12T01:00', '12T01:30')] }).desktop).toEqual(BEFORE)
    expect(rows({ events: [event('13T06:00', '13T07:00')] }).desktop).toEqual(NONE)
    expect(rows({ events: [event('05T06:00', '05T07:00')] }).desktop).toEqual(NONE)
  })

  it('counts only the piece of an overnight event that is in range', () => {
    // 5 to 6 March: the evening is the day before the week, the morning its first day.
    expect(rows({ events: [event('05T23:00', '06T07:00')] }).desktop).toEqual(BEFORE)
  })

  it('takes the view and date of the URL at every width', () => {
    const events = [event('08T06:00', '08T07:00')]
    expect(rows({ events, view: 'day' })).toEqual({ phone: NONE, desktop: NONE })
    expect(rows({ events, view: 'day', date: '2028-03-08' })).toEqual({
      phone: BEFORE,
      desktop: BEFORE,
    })
    // With `?view=week` the date is the week's first day: 2–8, then 1–7 March.
    expect(rows({ events, view: 'week', date: '2028-03-02' }).phone).toEqual(BEFORE)
    expect(rows({ events, view: 'week', date: '2028-03-01' }).phone).toEqual(NONE)
  })

  it('reserves nothing for Month, which has no hour grid', () => {
    const events = [event('07T06:00', '07T07:00')]
    expect(rows({ events, view: 'month' })).toEqual({ phone: NONE, desktop: NONE })
  })

  it('takes today and every wall clock in the viewer zone', () => {
    // 03:30Z on the 8th is still the evening of the 7th in New York.
    const now = new Date('2028-03-08T03:30:00Z')
    const query = { events: [event('07T06:00', '07T07:00')], view: 'day', date: undefined } as const
    expect(rows({ ...query, now }).desktop).toEqual(BEFORE)
    expect(rows({ ...query, now, timeZone: 'UTC' }).desktop).toEqual(NONE)
  })

  it('takes the widest window of the seven days, rounded outward', () => {
    const dayWindows = [{ wake: 6.5, sleep: 20.25 }, ...WINDOWS.slice(1)]
    const at = (from: string, to: string): unknown =>
      rows({ events: [event(from, to)], dayWindows }).desktop
    expect(at('07T06:00', '07T06:30')).toEqual(NONE)
    expect(at('07T05:30', '07T06:00')).toEqual(BEFORE)
    expect(at('07T20:30', '07T21:00')).toEqual(NONE)
    expect(at('07T21:00', '07T21:30')).toEqual(AFTER)
  })
})
