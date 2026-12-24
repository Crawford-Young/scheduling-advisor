import { describe, expect, it } from 'vitest'
import {
  CHECK_IN_PROMPT_DISMISSED_PREFIX,
  CHECK_IN_PROMPT_HOUR,
  checkInPromptDismissedKey,
  localDateKey,
  shouldPromptCheckIn,
  type CheckInPromptEvent,
} from './check-in-prompt'

const NEW_YORK = 'America/New_York'
const LOS_ANGELES = 'America/Los_Angeles'

// December 7, 2026 in New York is EST (UTC-5).
const MORNING_WALK: CheckInPromptEvent = {
  start: '2026-12-07T14:00:00.000Z', // 09:00 local
  end: '2026-12-07T15:00:00.000Z', // 10:00 local
}
const LUNCH_READ: CheckInPromptEvent = {
  start: '2026-12-07T18:00:00.000Z', // 13:00 local
  end: '2026-12-07T19:00:00.000Z', // 14:00 local
}
const LATE_CLASS: CheckInPromptEvent = {
  start: '2026-12-07T23:00:00.000Z', // 18:00 local
  end: '2026-12-08T01:00:00.000Z', // 20:00 local
}

function at(iso: string): Date {
  return new Date(iso)
}

describe('localDateKey', () => {
  it('is the viewer’s own calendar date, zero-padded', () => {
    // 03:00 UTC on Mar 8 is still Mar 7 in New York.
    expect(localDateKey(at('2026-03-08T03:00:00Z'), NEW_YORK)).toBe('2026-03-07')
    expect(localDateKey(at('2026-03-08T03:00:00Z'), 'UTC')).toBe('2026-03-08')
  })
})

describe('checkInPromptDismissedKey', () => {
  it('names one user and one local date', () => {
    expect(checkInPromptDismissedKey('user-a', '2026-12-07')).toBe(
      `${CHECK_IN_PROMPT_DISMISSED_PREFIX}user-a:2026-12-07`,
    )
  })

  it('differs between two users on the same date', () => {
    expect(checkInPromptDismissedKey('user-a', '2026-12-07')).not.toBe(
      checkInPromptDismissedKey('user-b', '2026-12-07'),
    )
  })
})

describe('shouldPromptCheckIn', () => {
  const day = [MORNING_WALK, LUNCH_READ]

  it('prompts once the day’s last event has ended, before the evening hour', () => {
    // 14:30 local: lunch ended at 14:00.
    expect(shouldPromptCheckIn(at('2026-12-07T19:30:00Z'), NEW_YORK, day, false, null)).toBe(true)
  })

  it('prompts from the very minute the last event ends', () => {
    expect(shouldPromptCheckIn(at(LUNCH_READ.end), NEW_YORK, day, false, null)).toBe(true)
  })

  it('waits while an event of the day is still ahead or running, before the evening', () => {
    // 13:30 local, lunch runs to 14:00.
    expect(shouldPromptCheckIn(at('2026-12-07T18:30:00Z'), NEW_YORK, day, false, null)).toBe(false)
  })

  it('prompts from the evening hour even when an event still runs', () => {
    const withClass = [...day, LATE_CLASS]
    expect(CHECK_IN_PROMPT_HOUR).toBe(18)
    // 17:59 local: the class runs to 20:00, and it is not yet evening.
    expect(shouldPromptCheckIn(at('2026-12-07T22:59:00Z'), NEW_YORK, withClass, false, null)).toBe(
      false,
    )
    // 18:00 local.
    expect(shouldPromptCheckIn(at('2026-12-07T23:00:00Z'), NEW_YORK, withClass, false, null)).toBe(
      true,
    )
  })

  it('reads the evening in the viewer’s zone, not UTC', () => {
    const now = at('2026-12-07T23:30:00Z')
    // 23:30 in UTC is evening; in Los Angeles it is 15:30 and the class runs to 17:00.
    expect(shouldPromptCheckIn(now, 'UTC', [LATE_CLASS], false, null)).toBe(true)
    expect(shouldPromptCheckIn(now, LOS_ANGELES, [LATE_CLASS], false, null)).toBe(false)
  })

  it('finds the evening hour on a 23-hour spring-forward day', () => {
    // New York springs forward on Mar 8, 2026, so 18:00 local is 22:00 UTC (EDT).
    const allDay: CheckInPromptEvent = {
      start: '2026-03-08T05:00:00.000Z',
      end: '2026-03-09T03:59:00.000Z',
    }
    expect(shouldPromptCheckIn(at('2026-03-08T21:59:00Z'), NEW_YORK, [allDay], false, null)).toBe(
      false,
    )
    expect(shouldPromptCheckIn(at('2026-03-08T22:00:00Z'), NEW_YORK, [allDay], false, null)).toBe(
      true,
    )
  })

  it('never prompts once today’s check-in is saved', () => {
    expect(shouldPromptCheckIn(at('2026-12-08T00:00:00Z'), NEW_YORK, day, true, null)).toBe(false)
  })

  it('never prompts on a day the viewer dismissed it', () => {
    // 21:00 local on Dec 7, already Dec 8 in UTC: the dismissal is keyed by the local date.
    const now = at('2026-12-08T02:00:00Z')
    expect(shouldPromptCheckIn(now, NEW_YORK, day, false, '2026-12-07')).toBe(false)
  })

  it('prompts again on a day after the dismissed one', () => {
    const now = at('2026-12-08T02:00:00Z')
    expect(shouldPromptCheckIn(now, NEW_YORK, day, false, '2026-12-06')).toBe(true)
  })

  it('never prompts with nothing on today’s calendar', () => {
    // 21:00 local on Dec 8: every event started on Dec 7.
    expect(shouldPromptCheckIn(at('2026-12-09T02:00:00Z'), NEW_YORK, day, false, null)).toBe(false)
    expect(shouldPromptCheckIn(at('2026-12-08T02:00:00Z'), NEW_YORK, [], false, null)).toBe(false)
  })

  it('counts an event that starts today and ends tomorrow only through the evening hour', () => {
    const overnight: CheckInPromptEvent = {
      start: '2026-12-08T03:00:00.000Z', // 22:00 local Dec 7
      end: '2026-12-08T11:00:00.000Z',
    }
    // 18:30 local Dec 7.
    expect(
      shouldPromptCheckIn(at('2026-12-07T23:30:00Z'), NEW_YORK, [overnight], false, null),
    ).toBe(true)
  })
})
