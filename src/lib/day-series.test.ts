import { describe, expect, it } from 'vitest'
import { deriveDaySeries, type DayCreateRequest } from './day-series'

// Local wall-clock instants (the library builds drag-create times through
// local getters), so these tests hold in any TZ.
function at(month: number, day: number, hour: number, minute = 0): string {
  return new Date(2026, month - 1, day, hour, minute).toISOString()
}

function req(day: number, startHour = 9, endHour = 10, month = 1): DayCreateRequest {
  return { title: 'Span', start: at(month, day, startHour), end: at(month, day, endHour) }
}

// 2026-01-05 is a Monday.
describe('deriveDaySeries', () => {
  it('derives a weekly rule from a Shift drag across three days', () => {
    expect(deriveDaySeries([req(5), req(6), req(7)])).toEqual({
      weekdays: [1, 2, 3],
      startMinutes: 540,
      durationMin: 60,
      anchorStartAt: at(1, 5, 9),
      until: new Date(2026, 0, 7, 23, 59, 59, 999),
    })
  })

  it('does not depend on the order the days arrive in', () => {
    expect(deriveDaySeries([req(7), req(5), req(6)])).toEqual(
      deriveDaySeries([req(5), req(6), req(7)]),
    )
  })

  it('sorts weekdays Sunday-first across a week boundary, anchored on the first day', () => {
    // Sat Jan 10 → Mon Jan 12.
    const rule = deriveDaySeries([req(10), req(11), req(12)])
    expect(rule?.weekdays).toEqual([0, 1, 6])
    expect(rule?.anchorStartAt).toBe(at(1, 10, 9))
    expect(rule?.until).toEqual(new Date(2026, 0, 12, 23, 59, 59, 999))
  })

  it('keeps minutes past the hour in the start time and the duration', () => {
    const rule = deriveDaySeries([
      { title: 'Span', start: at(1, 5, 9, 15), end: at(1, 5, 10, 0) },
      { title: 'Span', start: at(1, 6, 9, 15), end: at(1, 6, 10, 0) },
    ])
    expect(rule).toMatchObject({ startMinutes: 555, durationMin: 45 })
  })

  it('makes a series from a six-day span', () => {
    const rule = deriveDaySeries([5, 6, 7, 8, 9, 10].map((d) => req(d)))
    expect(rule?.weekdays).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('falls back (null) on a span of seven days', () => {
    expect(deriveDaySeries([4, 5, 6, 7, 8, 9, 10].map((d) => req(d)))).toBeNull()
  })

  it('falls back (null) when the first and last day are seven or more days apart', () => {
    expect(deriveDaySeries([req(5), req(12)])).toBeNull()
  })

  it('returns null for a single day (a plain one-off) and for no days', () => {
    expect(deriveDaySeries([req(5)])).toBeNull()
    expect(deriveDaySeries([])).toBeNull()
  })

  it('returns null when the dragged days start at different times', () => {
    expect(deriveDaySeries([req(5, 9, 10), req(6, 10, 11)])).toBeNull()
  })

  it('returns null when the dragged days last different lengths', () => {
    expect(deriveDaySeries([req(5, 9, 10), req(6, 9, 11)])).toBeNull()
  })

  it('returns null when two requests fall on the same day', () => {
    expect(deriveDaySeries([req(5), req(5)])).toBeNull()
  })

  it('returns null for all-day requests', () => {
    expect(deriveDaySeries([req(5), req(6)].map((r) => ({ ...r, allDay: true })))).toBeNull()
  })

  it.each([
    ['title', { title: 'Other' }],
    ['color', { color: 'violet' }],
    ['location', { location: 'Gym' }],
    ['description', { description: 'leg day' }],
  ] as const)('returns null when the requests differ in %s', (_field, diff) => {
    expect(deriveDaySeries([req(5), { ...req(6), ...diff }])).toBeNull()
  })

  it('keeps equal optional fields', () => {
    const shared = { color: 'violet', location: 'Gym', description: 'leg day' }
    const rule = deriveDaySeries([
      { ...req(5), ...shared },
      { ...req(6), ...shared },
    ])
    expect(rule?.weekdays).toEqual([1, 2])
  })

  it('returns null when a start carries seconds (a rule has whole minutes)', () => {
    const start = new Date(2026, 0, 5, 9, 0, 30)
    const end = new Date(2026, 0, 5, 10, 0, 30)
    const next = (d: Date): string => new Date(d.getTime() + 86_400_000).toISOString()
    const r1 = { title: 'Span', start: start.toISOString(), end: end.toISOString() }
    expect(deriveDaySeries([r1, { ...r1, start: next(start), end: next(end) }])).toBeNull()
  })

  it('returns null for an empty or reversed time range', () => {
    expect(deriveDaySeries([req(5, 9, 9), req(6, 9, 9)])).toBeNull()
    expect(deriveDaySeries([req(5, 10, 9), req(6, 10, 9)])).toBeNull()
  })
})
