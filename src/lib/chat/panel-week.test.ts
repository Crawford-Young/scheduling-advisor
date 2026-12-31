import { describe, expect, it } from 'vitest'
import { panelWeekOf } from './panel-week'

// A Thursday evening; its week starts on Sunday, November 29.
const NOW = new Date(2026, 11, 3, 21, 30)
const THIS_WEEK = '2026-11-29'

describe('panelWeekOf', () => {
  it.each([
    ['a bare date', '2026-06-10'],
    ['a Sunday', '2026-06-07'],
    ['a local time', '2026-06-13T23:59:00'],
    ['an instant', new Date(2026, 5, 7, 0).toISOString()],
    ['a written date', 'June 10, 2026'],
  ])('starts the week of %s on its Sunday', (_name, raw) => {
    expect(panelWeekOf(raw, NOW)).toBe('2026-06-07')
  })

  it.each([
    ['words', 'soon'],
    ['an empty string', ''],
    ['nothing', undefined],
    ['null', null],
    ['a number', 20260610],
    ['a year too far away to write', '+123456-01-01T00:00:00Z'],
    ['a day whose Sunday is in a year too early to write', '1000-01-01'],
  ])('is the current week for %s', (_name, raw) => {
    expect(panelWeekOf(raw, NOW)).toBe(THIS_WEEK)
  })
})
