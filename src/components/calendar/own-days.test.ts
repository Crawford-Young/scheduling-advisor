import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TIME_CHANGED_ELSEWHERE, type EventTime } from '@/lib/time-changed'
import type { SentMove } from '@/components/forms/save-on-current-time'
import { ownDaysOf } from './own-days'

// Whole days of New York, as an all-day event made there is stored.
const ONE_DAY = {
  id: 'one',
  title: 'Conference',
  start: '2026-01-05T05:00:00.000Z',
  end: '2026-01-06T04:59:00.000Z',
  allDay: true,
}
const TWO_DAYS = { ...ONE_DAY, id: 'two', end: '2026-01-07T04:59:00.000Z' }
const TIMED = {
  ...ONE_DAY,
  id: 'timed',
  start: '2026-01-05T04:00:00.000Z',
  end: '2026-01-05T07:00:00.000Z',
  allDay: false,
}

interface Span {
  readonly start: string
  readonly end: string
}

/** The January dates a view draws the event on: each local day its moments touch. */
function daysDrawn({ start, end }: Span): readonly number[] {
  return Array.from({ length: 12 }, (_, i) => i + 1).filter(
    (day) => new Date(start) < new Date(2026, 0, day + 1) && new Date(end) > new Date(2026, 0, day),
  )
}

const timeOf = ({ start, end, allDay }: Span & { readonly allDay: boolean }): EventTime => ({
  startAt: start,
  endAt: end,
  allDay,
})

const zone = process.env['TZ']

afterEach(() => {
  if (zone === undefined) delete process.env['TZ']
  else process.env['TZ'] = zone
})

describe('ownDaysOf: the days drawn', () => {
  it.each([
    'America/New_York',
    'America/Chicago',
    'America/Los_Angeles',
    'Europe/London',
    'Asia/Tokyo',
    'Pacific/Auckland',
  ])('are the event’s own days in %s', (timeZone) => {
    process.env['TZ'] = timeZone
    const [one, two] = ownDaysOf([ONE_DAY, TWO_DAYS]).rows
    expect(daysDrawn(one!)).toEqual([5])
    expect(daysDrawn(two!)).toEqual([5, 6])
  })

  it('leaves a row alone where its stored moments already cover its days', () => {
    process.env['TZ'] = 'America/New_York'
    // Ends on the last moment of the day, not at 23:59:00.
    const toTheEnd = { ...ONE_DAY, end: '2026-01-06T04:59:59.999Z' }
    const { rows } = ownDaysOf([ONE_DAY, toTheEnd])
    expect(rows[0]).toBe(ONE_DAY)
    expect(rows[1]).toBe(toTheEnd)
  })

  it('leaves a timed event alone in every zone', () => {
    process.env['TZ'] = 'Asia/Tokyo'
    expect(ownDaysOf([TIMED]).rows[0]).toBe(TIMED)
  })
})

describe('ownDaysOf: the times sent', () => {
  beforeEach(() => {
    process.env['TZ'] = 'America/Chicago'
  })

  it('reads a shown time back as the stored one, for its own event only', () => {
    const days = ownDaysOf([ONE_DAY, TIMED])
    const shown = timeOf(days.rows[0]!)
    expect(shown.startAt).toBe('2026-01-05T06:00:00.000Z')
    expect(days.stored('one', shown)).toEqual(timeOf(ONE_DAY))
    expect(days.stored('other', shown)).toBe(shown)
    expect(days.stored('timed', timeOf(TIMED))).toEqual(timeOf(TIMED))
    // An event without a time has none to read back.
    const none = { startAt: null, endAt: null, allDay: true }
    expect(days.stored('one', none)).toBe(none)
  })

  it('sends the stored time as the one seen, and shows an answer’s time on its own days', async () => {
    const days = ownDaysOf([ONE_DAY])
    const current = {
      startAt: '2026-01-08T05:00:00.000Z',
      endAt: '2026-01-09T04:59:00.000Z',
      allDay: true,
    }
    const send = vi.fn(async (time: object, seen: EventTime) => {
      void time
      void seen
      return { error: TIME_CHANGED_ELSEWHERE, current }
    })
    const saving = days.saving('one', send)

    const answer = await saving({}, timeOf(days.rows[0]!))
    expect(send).toHaveBeenLastCalledWith({}, timeOf(ONE_DAY))
    expect(answer.current).toEqual({
      startAt: '2026-01-08T06:00:00.000Z',
      endAt: '2026-01-09T05:59:00.000Z',
      allDay: true,
    })

    // The second try names the time the answer gave.
    await saving({}, answer.current)
    expect(send).toHaveBeenLastCalledWith({}, current)
  })

  it('does the same for each event of a move, and passes other answers on', async () => {
    const days = ownDaysOf([ONE_DAY, TWO_DAYS])
    const current = timeOf(TWO_DAYS)
    const refusal = { error: TIME_CHANGED_ELSEWHERE, current, retimed: [{ id: 'one', current }] }
    const saved = { count: 2 }
    const send = vi
      .fn<(moves: readonly SentMove[]) => Promise<object>>()
      .mockResolvedValueOnce(refusal)
      .mockResolvedValueOnce(saved)
    const to = { startAt: '2026-01-07T06:00:00.000Z', endAt: '2026-01-08T05:59:00.000Z' }
    const moves = [
      { id: 'one', ...to, timeSeen: timeOf(days.rows[0]!) },
      { id: 'two', ...to },
    ]

    const answer = await days.moving(send)(moves)
    expect(send).toHaveBeenCalledWith([{ id: 'one', ...to, timeSeen: timeOf(ONE_DAY) }, moves[1]])
    expect(answer).toMatchObject({
      retimed: [{ id: 'one', current: timeOf(days.rows[1]!) }],
    })
    expect(await days.moving(send)(moves)).toBe(saved)
  })
})

describe('ownDaysOf: whole days sent for a whole series', () => {
  const NEW_YORK = 'America/New_York'
  const DAY = 24 * 60 * 60_000
  const MINUTE = 60_000

  /** Local midnight of the day in January to 23:59 of the last one, as the form gives them. */
  const picked = (from: number, to = from): EventTime => ({
    startAt: new Date(2026, 0, from).toISOString(),
    endAt: new Date(2026, 0, to + 1, 0, 0, 0, -MINUTE).toISOString(),
    allDay: true,
  })

  it.each(['America/Chicago', 'Europe/London', 'Asia/Tokyo', NEW_YORK])(
    'moves the stored time by the days moved in %s',
    (timeZone) => {
      process.env['TZ'] = timeZone
      const days = ownDaysOf([ONE_DAY])
      const shown = timeOf(days.rows[0]!)
      const send = (time: EventTime): EventTime =>
        days.inSeries('one', NEW_YORK, time, shown) as EventTime
      const later = (iso: string, n: number): string =>
        new Date(Date.parse(iso) + n * DAY).toISOString()
      const from = (start: number, end: number): EventTime => ({
        startAt: later(ONE_DAY.start, start),
        endAt: later(ONE_DAY.end, end),
        allDay: true,
      })
      expect(send(picked(6))).toEqual(from(1, 1))
      expect(send(picked(4))).toEqual(from(-1, -1))
      expect(send(picked(5, 6))).toEqual(from(0, 1))
      // An end at the next midnight is still the last day's.
      const { startAt } = picked(6)
      const endAt = new Date(2026, 0, 7).toISOString()
      expect(send({ startAt, endAt, allDay: true })).toEqual(from(1, 1))
    },
  )

  it('counts the days in the series’ zone when its clocks change on the way', () => {
    process.env['TZ'] = 'Europe/London'
    // New York springs forward on March 8, London on March 29.
    const row = {
      ...ONE_DAY,
      start: '2026-03-06T05:00:00.000Z',
      end: '2026-03-07T04:59:00.000Z',
    }
    const days = ownDaysOf([row])
    const time = {
      startAt: '2026-03-10T00:00:00.000Z',
      endAt: '2026-03-10T23:59:00.000Z',
      allDay: true,
    }
    expect(days.inSeries('one', NEW_YORK, time, timeOf(days.rows[0]!))).toEqual({
      ...time,
      startAt: '2026-03-10T04:00:00.000Z',
      endAt: '2026-03-11T03:59:00.000Z',
    })
  })

  it('leaves clock times, no time, and an event turned from or to all day as they are', () => {
    process.env['TZ'] = 'Europe/London'
    const days = ownDaysOf([ONE_DAY, TIMED])
    const shown = timeOf(days.rows[0]!)
    const timed = { ...picked(6), allDay: false }
    expect(days.inSeries('one', NEW_YORK, timed, shown)).toBe(timed)
    const whole = picked(6)
    expect(days.inSeries('timed', NEW_YORK, whole, timeOf(TIMED))).toBe(whole)
    const none = {}
    expect(days.inSeries('one', NEW_YORK, none, shown)).toBe(none)
  })

  it('sends them with the stored time as the one seen', async () => {
    process.env['TZ'] = 'Europe/London'
    const days = ownDaysOf([ONE_DAY])
    const send = vi.fn(async (time: object, seen: EventTime) => ({ time, seen }))
    await days.savingInSeries('one', NEW_YORK, send)(picked(6), timeOf(days.rows[0]!))
    expect(send).toHaveBeenCalledExactlyOnceWith(
      { startAt: '2026-01-06T05:00:00.000Z', endAt: '2026-01-07T04:59:00.000Z', allDay: true },
      timeOf(ONE_DAY),
    )
  })
})
