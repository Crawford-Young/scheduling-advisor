import { describe, expect, it } from 'vitest'
import { unblockWindows, type TimedEvent } from './windows'

// Which events open a site, and when (#841). The caller's own events only: the
// store reads them (store.ts).

const at = (hour: number, minute = 0): Date => new Date(Date.UTC(2026, 11, 29, hour, minute))
const iso = (hour: number, minute = 0): string => at(hour, minute).toISOString()

function event(title: string, startAt: Date | null, endAt: Date | null): TimedEvent {
  return { title, startAt, endAt }
}

describe('unblockWindows', () => {
  it('answers a window for an event whose whole title is on a rule', () => {
    expect(unblockWindows([event('Gym', at(10), at(11))], ['Gym'])).toEqual([
      { start: iso(10), end: iso(11), title: 'Gym' },
    ])
  })

  it('matches case and outer spaces aside, and only on the whole title', () => {
    const events = [
      event(' GYM ', at(10), at(11)),
      event('Gym class', at(12), at(13)),
      event('The gym', at(14), at(15)),
    ]
    expect(unblockWindows(events, ['gym'])).toEqual([
      { start: iso(10), end: iso(11), title: 'GYM' },
    ])
  })

  it('says nothing of an event no rule names, or when no rule has a title', () => {
    const events = [event('Dentist', at(10), at(11))]
    expect(unblockWindows(events, ['Gym'])).toEqual([])
    expect(unblockWindows(events, [])).toEqual([])
  })

  it('joins windows of one title that overlap or touch', () => {
    const events = [
      event('Gym', at(12), at(13)),
      event('gym', at(10), at(11)),
      event('Gym', at(10, 30), at(12)),
      event('Gym', at(10, 40), at(10, 50)),
      event('Gym', at(14), at(15)),
    ]
    expect(unblockWindows(events, ['Gym'])).toEqual([
      { start: iso(10), end: iso(13), title: 'gym' },
      { start: iso(14), end: iso(15), title: 'Gym' },
    ])
  })

  it('keeps overlapping windows of two titles apart: they can open different sites', () => {
    const events = [event('Yoga', at(10), at(12)), event('Gym', at(10), at(11))]
    expect(unblockWindows(events, ['Gym', 'Yoga'])).toEqual([
      { start: iso(10), end: iso(11), title: 'Gym' },
      { start: iso(10), end: iso(12), title: 'Yoga' },
    ])
  })

  it('answers windows that start together in the order of their titles', () => {
    const events = [event('Gym', at(10), at(11)), event('Call', at(10), at(12))]
    const windows = unblockWindows(events, ['Gym', 'Call'])
    expect(windows.map(({ title }) => title)).toEqual(['Call', 'Gym'])
    expect(unblockWindows([...events].reverse(), ['Gym', 'Call'])).toEqual(windows)
  })

  it('skips an event with no start, no end, or no length', () => {
    const events = [
      event('Gym', null, at(11)),
      event('Gym', at(10), null),
      event('Gym', at(10), at(10)),
      event('Gym', at(11), at(10)),
    ]
    expect(unblockWindows(events, ['Gym'])).toEqual([])
  })
})
