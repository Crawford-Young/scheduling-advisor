import { describe, it, expect } from 'vitest'
import { targetMismatch } from '@/lib/chat/event-target'

// Refs Crawford-Young/cybond-specs#51: the pure match between the event Cy
// says it is changing and the stored row its id points at.

const ZONE = 'America/New_York'
// 07:00 on Monday 8 June 2026 in New York.
const MONDAY_7AM = new Date('2026-06-08T11:00:00Z')
// 22:00 on Monday 8 June in New York, already Tuesday in UTC.
const MONDAY_10PM = new Date('2026-06-09T02:00:00Z')

const timed = (title: string, startAt: Date) => ({ title, startAt, allDay: false })

describe('targetMismatch', () => {
  it('matches the title and the start as the context line shows them', () => {
    expect(
      targetMismatch(
        timed('Morning run', MONDAY_7AM),
        { expectedTitle: 'Morning run', expectedStart: '2026-06-08 07:00' },
        ZONE,
      ),
    ).toBeNull()
  })

  it("reads the start in the user's zone, not in UTC", () => {
    const late = timed('Dentist', MONDAY_10PM)
    expect(
      targetMismatch(late, { expectedTitle: 'Dentist', expectedStart: '2026-06-08 22:00' }, ZONE),
    ).toBeNull()
    expect(
      targetMismatch(late, { expectedTitle: 'Dentist', expectedStart: '2026-06-09 02:00' }, ZONE),
    ).not.toBeNull()
  })

  it('ignores case, outer spaces and runs of spaces in the title, and takes a T separator', () => {
    expect(
      targetMismatch(
        timed('Morning  run', MONDAY_7AM),
        { expectedTitle: ' MORNING run ', expectedStart: ' 2026-06-08T07:00 ' },
        ZONE,
      ),
    ).toBeNull()
  })

  it('matches a title whatever its Unicode normal form (NFC or NFD)', () => {
    const composed = 'Caf\u00e9 run'
    const decomposed = 'Cafe\u0301 run'
    for (const [storedTitle, expectedTitle] of [
      [composed, decomposed],
      [decomposed, composed],
    ] as const) {
      expect(
        targetMismatch(
          timed(storedTitle, MONDAY_7AM),
          { expectedTitle, expectedStart: '2026-06-08 07:00' },
          ZONE,
        ),
      ).toBeNull()
    }
  })

  it('tells Cy to ask the user, retrying only once they confirm the event it names', () => {
    const message = targetMismatch(
      timed('Morning run', MONDAY_7AM),
      { expectedTitle: 'Evening run', expectedStart: '2026-06-08 07:00' },
      ZONE,
    )
    expect(message).toMatch(/tell the user which event this id is and ask/i)
    expect(message).toMatch(/retry[^.]*only after the user confirms[^.]*this event/i)
    expect(message).toMatch(/never[^.]*silently/i)
  })

  it('refuses another day, another time or another title, naming the stored event', () => {
    const stored = timed('Morning run', MONDAY_7AM)
    for (const expected of [
      { expectedTitle: 'Morning run', expectedStart: '2026-06-09 07:00' },
      { expectedTitle: 'Morning run', expectedStart: '2026-06-08 07:30' },
      { expectedTitle: 'Evening run', expectedStart: '2026-06-08 07:00' },
      // A timed event needs its time: a day alone could be either of two runs that day.
      { expectedTitle: 'Morning run', expectedStart: '2026-06-08' },
    ]) {
      const message = targetMismatch(stored, expected, ZONE)
      expect(message).toContain('"Morning run" on 2026-06-08 at 07:00')
      expect(message).toMatch(/Nothing was changed/)
    }
  })

  it('quotes what the model named beside the stored event', () => {
    expect(
      targetMismatch(
        timed('Morning run', MONDAY_7AM),
        { expectedTitle: 'Dentist', expectedStart: '2026-06-09 09:00' },
        ZONE,
      ),
    ).toContain('"Dentist", 2026-06-09 09:00')
  })

  describe('an all-day event', () => {
    const allDay = { title: 'Holiday', startAt: MONDAY_7AM, allDay: true }

    it('matches its day, with or without the context line’s "all day"', () => {
      for (const expectedStart of ['2026-06-08 all day', '2026-06-08', '2026-06-08 All Day']) {
        expect(targetMismatch(allDay, { expectedTitle: 'Holiday', expectedStart }, ZONE)).toBeNull()
      }
    })

    it('refuses a time, and names the stored day as all day', () => {
      expect(
        targetMismatch(
          allDay,
          { expectedTitle: 'Holiday', expectedStart: '2026-06-08 07:00' },
          ZONE,
        ),
      ).toContain('"Holiday" on 2026-06-08, all day')
    })
  })

  describe('an event with no start', () => {
    const undated = { title: 'Someday', startAt: null, allDay: false }

    it('matches only a null start', () => {
      expect(
        targetMismatch(undated, { expectedTitle: 'Someday', expectedStart: null }, ZONE),
      ).toBeNull()
      expect(
        targetMismatch(
          undated,
          { expectedTitle: 'Someday', expectedStart: '2026-06-08 07:00' },
          ZONE,
        ),
      ).toContain('"Someday" with no date')
    })

    it('a dated event refuses a null start', () => {
      expect(
        targetMismatch(
          timed('Morning run', MONDAY_7AM),
          { expectedTitle: 'Morning run', expectedStart: null },
          ZONE,
        ),
      ).toContain('"Morning run", no date')
    })
  })
})
