import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { rebaseTime, typedTimeOver, type TypedTime } from './event-form-submit'
import type { EventTime } from '@/lib/time-changed'

const ORIGINAL_TZ = process.env['TZ']
const SUITE_TZ = 'America/New_York'
const NUUK = 'America/Nuuk'

// Before the case tables below are built, whose instants read the local zone.
process.env['TZ'] = SUITE_TZ

afterEach(() => {
  process.env['TZ'] = SUITE_TZ
})

// Assigning `undefined` to an env var stores the string "undefined", so an
// unset TZ is restored by deleting it.
afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env['TZ']
  else process.env['TZ'] = ORIGINAL_TZ
})

// A time edit over a time changed elsewhere since the form opened: the parts the
// person changed are theirs, the rest is as stored now.
describe('typedTimeOver', () => {
  const at = (day: number, hour: number, minute = 0): string =>
    new Date(2026, 0, day, hour, minute).toISOString()
  const span = (startAt: string, endAt: string): EventTime => ({ startAt, endAt, allDay: false })
  const opening = span(at(7, 9), at(7, 10))

  it.each<[string, TypedTime, EventTime, EventTime]>([
    [
      'the typed length after the start stored now, over an end typed before it',
      span(at(7, 9), at(7, 11)),
      span(at(7, 13), at(7, 14)),
      span(at(7, 13), at(7, 15)),
    ],
    [
      'the stored length where the typed one would end the next day',
      span(at(7, 9), at(7, 11)),
      span(at(7, 22, 30), at(7, 23)),
      span(at(7, 22, 30), at(7, 23)),
    ],
    [
      'an end in the last minute of the day where neither length ends that day',
      span(at(7, 22), at(7, 10)),
      span(at(7, 12), at(7, 15)),
      span(at(7, 22), at(7, 23, 59)),
    ],
    [
      'midnight for a start typed in the last minute of the day',
      span(at(7, 23, 59), at(7, 10)),
      span(at(7, 12), at(7, 15)),
      span(at(7, 23, 59), at(8, 0)),
    ],
    [
      'the stored length after a start typed past the end stored now',
      span(at(7, 15), at(7, 10)),
      span(at(7, 12), at(7, 14)),
      span(at(7, 15), at(7, 17)),
    ],
    [
      'an end typed on the next day, after the start stored now',
      span(at(7, 9), at(8, 1)),
      span(at(7, 13), at(7, 14)),
      span(at(7, 13), at(8, 1)),
    ],
  ])('shows %s', (_name, typed, current, shown) => {
    expect(typedTimeOver(typed, opening, current)).toEqual(shown)
  })
})

describe('rebaseTime', () => {
  const at = (day: number, hour: number, minute = 0, second = 0): string =>
    new Date(2026, 0, day, hour, minute, second).toISOString()
  const span = (startAt: string, endAt: string): EventTime => ({ startAt, endAt, allDay: false })
  const allDay = (day: number, endDay = day): EventTime => ({
    startAt: at(day, 0),
    endAt: at(endDay, 23, 59),
    allDay: true,
  })
  const OPENING = span(at(7, 10), at(7, 11))

  it.each<[string, TypedTime, EventTime, EventTime, EventTime | null]>([
    [
      'a changed end keeps a start changed elsewhere',
      span(at(7, 10), at(7, 12)),
      OPENING,
      span(at(7, 9), at(7, 11)),
      span(at(7, 9), at(7, 12)),
    ],
    [
      'a changed start keeps an end changed elsewhere',
      span(at(7, 9, 30), at(7, 11)),
      OPENING,
      span(at(7, 10), at(7, 12)),
      span(at(7, 9, 30), at(7, 12)),
    ],
    [
      'a changed clock keeps a day changed elsewhere',
      span(at(7, 13), at(7, 14)),
      OPENING,
      span(at(9, 10), at(9, 11)),
      span(at(9, 13), at(9, 14)),
    ],
    [
      'a changed day keeps a clock changed elsewhere',
      span(at(9, 10), at(9, 11)),
      OPENING,
      span(at(7, 15), at(7, 16, 30)),
      span(at(9, 15), at(9, 16, 30)),
    ],
    [
      'a day, start and end changed in both places are the person’s',
      span(at(9, 13), at(9, 14)),
      OPENING,
      span(at(8, 15), at(8, 16)),
      span(at(9, 13), at(9, 14)),
    ],
    [
      'an end before the start as stored now is refused',
      span(at(7, 10), at(7, 12)),
      OPENING,
      span(at(7, 14), at(7, 15)),
      null,
    ],
    [
      'an end at the start as stored now is refused',
      span(at(7, 10), at(7, 12)),
      OPENING,
      span(at(7, 12), at(7, 13)),
      null,
    ],
    [
      'a start past the end as stored now is refused',
      span(at(7, 10, 45), at(7, 11)),
      OPENING,
      span(at(7, 8), at(7, 9)),
      null,
    ],
    [
      'a changed day keeps an end changed elsewhere to the next day',
      span(at(9, 10), at(9, 11)),
      OPENING,
      span(at(7, 22), at(8, 6)),
      span(at(9, 22), at(10, 6)),
    ],
    [
      'an end changed to past midnight is on the day after the start as stored now',
      span(at(7, 22), at(8, 1)),
      span(at(7, 22), at(7, 23)),
      span(at(8, 21), at(8, 23)),
      span(at(8, 21), at(9, 1)),
    ],
    [
      'an end changed to past midnight joins a start changed elsewhere to past midnight',
      span(at(7, 22), at(8, 1)),
      span(at(7, 22), at(7, 23)),
      span(at(8, 0, 30), at(8, 2)),
      span(at(8, 0, 30), at(8, 1)),
    ],
    [
      'a start changed to past midnight joins the end changed elsewhere',
      span(at(8, 0, 30), at(8, 1)),
      span(at(7, 22), at(8, 1)),
      span(at(7, 22), at(8, 2)),
      span(at(8, 0, 30), at(8, 2)),
    ],
    [
      'a changed day keeps a stored length over a day',
      span(at(12, 10), at(12, 11)),
      span(at(7, 10), at(9, 11)),
      span(at(7, 8), at(9, 11)),
      span(at(12, 8), at(14, 11)),
    ],
    [
      'the stored seconds go along to the person’s day',
      span(at(9, 10), at(9, 11)),
      OPENING,
      span(at(7, 15, 0, 20), at(7, 16, 0, 40)),
      span(at(9, 15, 0, 20), at(9, 16, 0, 40)),
    ],
    [
      'a changed clock takes the time of day of an event made all-day elsewhere, on its day',
      span(at(7, 13), at(7, 14)),
      OPENING,
      allDay(8),
      span(at(8, 13), at(8, 14)),
    ],
    [
      'a changed day keeps All day set elsewhere',
      span(at(9, 10), at(9, 11)),
      OPENING,
      allDay(7, 8),
      allDay(9, 10),
    ],
    [
      'All day switched on keeps the day changed elsewhere',
      allDay(7),
      OPENING,
      span(at(9, 10), at(9, 11)),
      allDay(9),
    ],
    [
      'All day switched off keeps the day changed elsewhere',
      span(at(7, 10), at(7, 11)),
      allDay(7),
      allDay(9),
      span(at(9, 10), at(9, 11)),
    ],
    [
      'an all-day event moved to another day keeps the times set elsewhere',
      allDay(9),
      { ...allDay(7), endAt: at(8, 0) },
      span(at(7, 15), at(7, 16)),
      span(at(9, 15), at(9, 16)),
    ],
  ])('%s', (_case, values, opening, current, expected) => {
    expect(rebaseTime(values, opening, current)).toEqual(expected)
  })

  it('sends the person’s time whole when a time is missing on any side', () => {
    const values = span(at(7, 10), at(7, 12))
    const none: EventTime = { startAt: null, endAt: null, allDay: false }
    expect(rebaseTime(values, OPENING, none)).toBe(values)
    expect(rebaseTime(values, none, OPENING)).toBe(values)
    expect(rebaseTime({ startAt: null, endAt: null }, OPENING, OPENING)).toEqual({
      startAt: null,
      endAt: null,
    })
  })

  // New York's 2026 changes: Mar 8 skips 02:00-03:00, Nov 1 repeats 01:00-02:00.
  const march = (day: number, hour: number, minute = 0): string =>
    new Date(2026, 2, day, hour, minute).toISOString()

  it('keeps the clock times on a day moved over a DST change', () => {
    const opening = span(march(6, 9), march(6, 10))
    expect(
      rebaseTime(span(march(9, 9), march(9, 10)), opening, span(march(6, 11), march(6, 12))),
    ).toEqual(span(march(9, 11), march(9, 12)))
  })

  it('keeps the second 01:00 of a repeated hour', () => {
    const second = '2026-11-01T06:15:00.000Z'
    const opening = span('2026-11-01T05:00:00.000Z', '2026-11-01T08:00:00.000Z')
    const current = span(second, '2026-11-01T08:00:00.000Z')
    const values = span('2026-11-01T05:00:00.000Z', '2026-11-01T09:00:00.000Z')
    expect(rebaseTime(values, opening, current)).toEqual(span(second, '2026-11-01T09:00:00.000Z'))
  })

  describe('with a time typed in a spring-forward gap', () => {
    const opening = span(march(8, 1), march(8, 4))
    // 02:30-04:00 typed: no instant reads 02:30, so the form builds 03:30.
    const typed: TypedTime = {
      ...span(march(8, 2, 30), march(8, 4)),
      allDay: false,
      wallClockSlot: { startMinutes: 150, durationMin: 90 },
    }

    it('keeps the typed slot on its day, with the end as stored now', () => {
      expect(rebaseTime(typed, opening, span(march(8, 1), march(8, 5)))).toEqual({
        ...span(march(8, 2, 30), march(8, 5)),
        wallClockSlot: { startMinutes: 150, durationMin: 150 },
      })
    })

    it('drops the slot on another day, where the typed clock exists', () => {
      expect(rebaseTime(typed, opening, span(march(9, 1), march(9, 4)))).toEqual(
        span(march(9, 2, 30), march(9, 4)),
      )
    })

    it('refuses a slot past the end as stored now', () => {
      expect(rebaseTime(typed, opening, span(march(8, 0), march(8, 1)))).toBeNull()
    })

    it('reads an end typed in the gap as changed', () => {
      const endTyped: TypedTime = {
        ...span(march(8, 1), march(8, 2, 30)),
        allDay: false,
        wallClockSlot: { startMinutes: 60, durationMin: 90 },
      }
      const from = span(march(8, 1), march(8, 3, 30))
      expect(rebaseTime(endTyped, from, span(march(8, 1, 30), march(8, 5)))).toEqual({
        ...span(march(8, 1, 30), march(8, 2, 30)),
        wallClockSlot: { startMinutes: 90, durationMin: 60 },
      })
    })

    it('reads a gap that ends the day on the day it was typed for', () => {
      process.env['TZ'] = NUUK
      // Nuuk skips 23:00-24:00 on Saturday Mar 28: 23:15 there builds as Sunday 00:15.
      const from = span(march(28, 20), march(28, 21))
      const late: TypedTime = {
        ...span(march(28, 23, 15), march(28, 23, 45)),
        allDay: false,
        wallClockSlot: { startMinutes: 1395, durationMin: 30 },
      }
      const rebased = rebaseTime(late, from, span(march(28, 19), march(28, 21)))
      expect(rebased?.wallClockSlot).toEqual({ startMinutes: 1395, durationMin: 30 })
      expect(rebased?.startAt).toBe(late.startAt)
    })
  })
})
