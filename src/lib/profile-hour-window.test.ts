import { describe, expect, it } from 'vitest'
import { browserTimeZone, profileHourWindow, type HourWindowEvent } from './profile-hour-window'

function timed(startIso: string, endIso: string): HourWindowEvent {
  return { startAt: new Date(startIso), endAt: new Date(endIso), allDay: false }
}

describe('profileHourWindow', () => {
  it('shows 8am to 6pm when the week has nothing to show', () => {
    expect(profileHourWindow([], 'UTC')).toEqual({ hourStart: 8, hourCount: 10 })
  })

  it('keeps the default day when every event sits inside it', () => {
    const events = [timed('2026-12-07T10:00:00Z', '2026-12-07T10:30:00Z')]
    expect(profileHourWindow(events, 'UTC')).toEqual({ hourStart: 8, hourCount: 10 })
  })

  it('widens down to the hour an early event starts in', () => {
    const events = [timed('2026-12-07T06:30:00Z', '2026-12-07T07:00:00Z')]
    expect(profileHourWindow(events, 'UTC')).toEqual({ hourStart: 6, hourCount: 12 })
  })

  it('widens up to the hour a late event ends in, rounding up', () => {
    const events = [timed('2026-12-07T20:00:00Z', '2026-12-07T21:15:00Z')]
    expect(profileHourWindow(events, 'UTC')).toEqual({ hourStart: 8, hourCount: 14 })
  })

  it('reads the hours in the viewer zone, not UTC', () => {
    // 14:00 UTC is 06:00 in Los Angeles (PST, UTC-8).
    const events = [timed('2026-12-07T14:00:00Z', '2026-12-07T14:30:00Z')]
    expect(profileHourWindow(events, 'America/Los_Angeles')).toEqual({
      hourStart: 6,
      hourCount: 12,
    })
  })

  it('treats an event ending at the next midnight as ending at hour 24', () => {
    const events = [timed('2026-12-07T23:00:00Z', '2026-12-08T00:00:00Z')]
    expect(profileHourWindow(events, 'UTC')).toEqual({ hourStart: 8, hourCount: 16 })
  })

  it('shows the whole day when an event runs past midnight', () => {
    const events = [timed('2026-12-07T23:00:00Z', '2026-12-08T01:00:00Z')]
    expect(profileHourWindow(events, 'UTC')).toEqual({ hourStart: 0, hourCount: 24 })
  })

  it('shows the whole day when an event ends just after the next midnight', () => {
    const events = [timed('2026-12-07T23:00:00Z', '2026-12-08T00:30:00Z')]
    expect(profileHourWindow(events, 'UTC')).toEqual({ hourStart: 0, hourCount: 24 })
  })

  it.each([
    ['the night before the week', '2026-12-05T22:00:00Z', '2026-12-06T07:00:00Z'],
    ['days before the week', '2026-12-04T10:00:00Z', '2026-12-08T18:00:00Z'],
    ['before the week and runs past its end', '2026-12-01T10:00:00Z', '2026-12-20T10:00:00Z'],
  ])('shows the whole day for an event that starts %s', (_, start, end) => {
    expect(profileHourWindow([timed(start, end)], 'UTC')).toEqual({ hourStart: 0, hourCount: 24 })
  })

  it('ignores all-day events, which sit in their own row', () => {
    const events: HourWindowEvent[] = [
      {
        startAt: new Date('2026-12-07T00:00:00Z'),
        endAt: new Date('2026-12-09T00:00:00Z'),
        allDay: true,
      },
    ]
    expect(profileHourWindow(events, 'UTC')).toEqual({ hourStart: 8, hourCount: 10 })
  })

  it('takes the union of every event', () => {
    const events = [
      timed('2026-12-07T07:00:00Z', '2026-12-07T07:30:00Z'),
      timed('2026-12-09T19:00:00Z', '2026-12-09T19:45:00Z'),
    ]
    expect(profileHourWindow(events, 'UTC')).toEqual({ hourStart: 7, hourCount: 13 })
  })

  it('draws a 19:00 PST event that a UTC window would clip', () => {
    const events = [timed('2026-12-08T03:00:00Z', '2026-12-08T04:00:00Z')]
    expect(profileHourWindow(events, 'America/Los_Angeles')).toEqual({
      hourStart: 8,
      hourCount: 12,
    })
  })
})

describe('browserTimeZone', () => {
  it('is the zone Intl resolves for this runtime', () => {
    expect(browserTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
  })
})
