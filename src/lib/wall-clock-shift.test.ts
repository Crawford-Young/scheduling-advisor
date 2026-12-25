import { describe, expect, it } from 'vitest'
import {
  movedSeriesSlot,
  movedSeriesStarts,
  seriesOccurrenceStarts,
  typedSlotMove,
  wallClockShiftSeconds,
  type MovedSeries,
} from './wall-clock-shift'

// cybond-specs#26 part 2: "All in series" moves every upcoming occurrence by
// the edited one's shift ON THE WALL CLOCK of the series' zone, so 9:00 → 10:00
// stays 10:00 on both sides of a DST change.
const HOUR_S = 3600
const DAY_S = 86_400

describe('wallClockShiftSeconds', () => {
  it('is the plain difference in UTC', () => {
    expect(
      wallClockShiftSeconds(
        'UTC',
        new Date('2026-03-02T09:00:00Z'),
        new Date('2026-03-02T10:30:00Z'),
      ),
    ).toBe(HOUR_S + HOUR_S / 2)
  })

  it('is negative for an earlier time', () => {
    expect(
      wallClockShiftSeconds(
        'America/New_York',
        new Date('2026-03-02T14:00:00Z'),
        new Date('2026-03-02T13:00:00Z'),
      ),
    ).toBe(-HOUR_S)
  })

  it('counts a move across a spring-forward night as one wall-clock day', () => {
    // Sat Mar 7 09:00 EST (14:00Z) → Sun Mar 8 09:00 EDT (13:00Z): 23 h apart.
    expect(
      wallClockShiftSeconds(
        'America/New_York',
        new Date('2026-03-07T14:00:00Z'),
        new Date('2026-03-08T13:00:00Z'),
      ),
    ).toBe(DAY_S)
  })

  it('is zero when the wall clock does not move', () => {
    const at = new Date('2026-07-01T08:15:00Z')
    expect(wallClockShiftSeconds('Europe/London', at, at)).toBe(0)
  })
})

const HOUR_MIN = 60
const DAY_MIN = 24 * HOUR_MIN
const NEW_YORK = 'America/New_York'

/** A series in `timeZone` whose rule now starts at `startMinutes`, moved `importOffsetMin`. */
function moved(timeZone: string | null, startMinutes: number, importOffsetMin: number) {
  return { timeZone, startMinutes, importOffsetMin }
}

describe('movedSeriesSlot', () => {
  it('is the slot itself for a series never moved', () => {
    const at = new Date('2027-01-11T12:00:00.250Z')
    expect(movedSeriesSlot(moved(NEW_YORK, 7 * HOUR_MIN, 0), at)).toEqual(at)
  })

  it("moves the slot by the series' offset on its own wall clock (#474, #496)", () => {
    // Sat Mar 13 06:00 EST moved a day: Sun Mar 14 06:00 EDT, 23 real hours later.
    expect(
      movedSeriesSlot(moved(NEW_YORK, 6 * HOUR_MIN, DAY_MIN), new Date('2027-03-13T11:00:00Z')),
    ).toEqual(new Date('2027-03-14T10:00:00Z'))
  })

  it('keeps the wall-clock time back across a fall-back night (25 real hours)', () => {
    // Sun Nov 7 06:00 EST (11:00Z) → Sat Nov 6 06:00 EDT (10:00Z).
    expect(
      movedSeriesSlot(moved(NEW_YORK, 6 * HOUR_MIN, -DAY_MIN), new Date('2027-11-07T11:00:00Z')),
    ).toEqual(new Date('2027-11-06T10:00:00Z'))
  })

  it('is the inverse of wallClockShiftSeconds on the same zone', () => {
    const from = new Date('2027-03-13T11:00:00Z')
    const to = movedSeriesSlot(moved(NEW_YORK, 7 * HOUR_MIN, DAY_MIN + HOUR_MIN), from)
    expect(wallClockShiftSeconds(NEW_YORK, from, to)).toBe((DAY_MIN + HOUR_MIN) * 60)
  })

  it('reads a series with no zone as UTC, as the move does', () => {
    expect(
      movedSeriesSlot(moved(null, 11 * HOUR_MIN, -HOUR_MIN), new Date('2027-01-11T12:00:00Z')),
    ).toEqual(new Date('2027-01-11T11:00:00Z'))
  })

  it("moves a slot off the rule's time from its own wall clock, seconds and all", () => {
    // The rule was 06:00; Google's slot at 06:00:30.5 is not one of its occurrences.
    expect(
      movedSeriesSlot(moved('UTC', 7 * HOUR_MIN, HOUR_MIN), new Date('2027-01-05T06:00:30.500Z')),
    ).toEqual(new Date('2027-01-05T07:00:30.500Z'))
  })

  // #854: a weekday whose variant has its own start generates there, so the
  // slot maps to that time, not the series-level one.
  describe('a weekday variant with its own time (#854)', () => {
    const wednesdayAt9: NonNullable<MovedSeries['dayVariants']> = [
      { weekday: 3, startMinutes: 9 * HOUR_MIN },
    ]
    const series = (timeZone: string, startMinutes: number, dayVariants = wednesdayAt9) => ({
      ...moved(timeZone, startMinutes, HOUR_MIN),
      dayVariants,
    })

    it("maps to the variant's start on its weekday", () => {
      // Google's rule 06:00, moved +1h to 07:00; Wednesday's variant is 09:00.
      expect(
        movedSeriesSlot(series('UTC', 7 * HOUR_MIN), new Date('2027-01-06T06:00:00Z')),
      ).toEqual(new Date('2027-01-06T09:00:00Z'))
    })

    it("maps a weekday with no variant, or one with no start, by the series' start", () => {
      const thursday = new Date('2027-01-07T06:00:00Z')
      expect(movedSeriesSlot(series('UTC', 7 * HOUR_MIN), thursday)).toEqual(
        new Date('2027-01-07T07:00:00Z'),
      )
      const noStart = series('UTC', 7 * HOUR_MIN, [{ weekday: 3 }])
      expect(movedSeriesSlot(noStart, new Date('2027-01-06T06:00:00Z'))).toEqual(
        new Date('2027-01-06T07:00:00Z'),
      )
    })

    it("reads the weekday in the series' own zone", () => {
      // Wed 21:00 EST (Thu 02:00Z) moved +1h: Wednesday's variant 23:00 EST = Thu 04:00Z.
      expect(
        movedSeriesSlot(
          series(NEW_YORK, 22 * HOUR_MIN, [{ weekday: 3, startMinutes: 23 * HOUR_MIN }]),
          new Date('2027-01-07T02:00:00Z'),
        ),
      ).toEqual(new Date('2027-01-07T04:00:00Z'))
    })

    it('maps a series never moved to the variant start too, and keeps a slot with no variant start', () => {
      const unmoved = { ...moved('UTC', 7 * HOUR_MIN, 0), dayVariants: wednesdayAt9 }
      expect(movedSeriesSlot(unmoved, new Date('2027-01-06T07:00:00Z'))).toEqual(
        new Date('2027-01-06T09:00:00Z'),
      )
      expect(movedSeriesStarts(unmoved, new Date('2027-01-06T07:00:00Z'))).toEqual([
        new Date('2027-01-06T09:00:00Z'),
      ])
      const thursday = new Date('2027-01-07T07:00:00Z')
      expect(movedSeriesSlot(unmoved, thursday)).toEqual(thursday)
      // Off the rule's time: left where it is.
      const off = new Date('2027-01-06T05:00:00Z')
      expect(movedSeriesSlot(unmoved, off)).toEqual(off)
    })

    // Google's slot is the series' own time: another time a day has variants of
    // its own, which say nothing about it (cybond-specs#58).
    it('leaves a slot of a series never moved where it is when only another time has a start of its own', () => {
      const other = {
        ...moved(NEW_YORK, HOUR_MIN + HOUR_MIN / 2, 0),
        dayVariants: [{ weekday: 0, slot: 1, startMinutes: 18 * HOUR_MIN }],
      }
      // The second 01:30 of the night the clocks go back.
      const second = new Date('2027-11-07T06:30:00Z')
      expect(movedSeriesSlot(other, second)).toEqual(second)
    })

    it("finds an occurrence at the series' start, never at another time's own start that weekday", () => {
      const wednesday = new Date('2027-01-06T06:00:00Z')
      const at = (slot?: number) => ({
        ...moved('UTC', 7 * HOUR_MIN, 0),
        dayVariants: [
          { weekday: 3, startMinutes: 18 * HOUR_MIN, ...(slot === undefined ? {} : { slot }) },
        ],
      })
      expect(seriesOccurrenceStarts(at(1), wednesday)).toEqual([
        wednesday,
        new Date('2027-01-06T07:00:00Z'),
      ])
      expect(seriesOccurrenceStarts(at(), wednesday)).toEqual([
        wednesday,
        new Date('2027-01-06T18:00:00Z'),
      ])
    })

    it('reads the weekday the moved slot lands on when the move crosses midnight', () => {
      // Google's Tue 23:00 moved +2h is Wed 01:00 in the Cybond rule; Wednesday's variant is 09:00.
      const crossing = { ...moved('UTC', HOUR_MIN, 2 * HOUR_MIN), dayVariants: wednesdayAt9 }
      expect(movedSeriesSlot(crossing, new Date('2027-01-05T23:00:00Z'))).toEqual(
        new Date('2027-01-06T09:00:00Z'),
      )
    })
  })

  // #497: on the spring-forward day a rule inside the skipped hour generates
  // at the gap's end, 03:00 EDT (07:00Z), and Google's EXDATE stands there too.
  // The moved rule generates from its own wall clock moved, not from 03:00.
  it.each([
    ['02:30', '+60', 3 * HOUR_MIN + 30, HOUR_MIN, '2027-03-14T07:30:00Z'], // 03:30 EDT
    ['02:30', '-60', HOUR_MIN + 30, -HOUR_MIN, '2027-03-14T06:30:00Z'], // 01:30 EST
    ['02:00', '+60', 3 * HOUR_MIN, HOUR_MIN, '2027-03-14T07:00:00Z'], // 03:00 EDT
    ['02:00', '-60', HOUR_MIN, -HOUR_MIN, '2027-03-14T06:00:00Z'], // 01:00 EST
  ] as const)(
    'puts a rule at %s moved %s where the moved rule generates on the spring-forward day (#497)',
    (_rule, _move, startMinutes, offset, expected) => {
      const exdate = new Date('2027-03-14T07:00:00Z')
      expect(movedSeriesSlot(moved(NEW_YORK, startMinutes, offset), exdate)).toEqual(
        new Date(expected),
      )
    },
  )

  it('takes the first 01:30 of a fall-back night, as generation does (#504)', () => {
    // A 00:30 EDT rule moved to 01:30: generation reads the repeated hour's first.
    expect(
      movedSeriesSlot(moved(NEW_YORK, HOUR_MIN + 30, HOUR_MIN), new Date('2027-11-07T04:30:00Z')),
    ).toEqual(new Date('2027-11-07T05:30:00Z'))
  })
})

describe('movedSeriesStarts', () => {
  it('is the slot alone for a series never moved', () => {
    const at = new Date('2027-01-11T12:00:00Z')
    expect(movedSeriesStarts(moved(NEW_YORK, 7 * HOUR_MIN, 0), at)).toEqual([at])
  })

  it('is one instant on a day without a DST change', () => {
    expect(
      movedSeriesStarts(moved(NEW_YORK, 7 * HOUR_MIN, HOUR_MIN), new Date('2027-01-11T11:00:00Z')),
    ).toEqual([new Date('2027-01-11T12:00:00Z')])
  })

  it('keeps the pre-#555 reading of a row moved into the repeated hour: the second one (#504)', () => {
    // The move now puts 01:30 at the first (05:30Z); rows moved before #555 sit at
    // Postgres' standard-time reading, 01:30 EST (06:30Z).
    expect(
      movedSeriesStarts(moved(NEW_YORK, HOUR_MIN + 30, HOUR_MIN), new Date('2027-11-07T04:30:00Z')),
    ).toEqual([new Date('2027-11-07T05:30:00Z'), new Date('2027-11-07T06:30:00Z')])
  })

  it('does the same east of UTC (Berlin, 02:30 on its fall-back night)', () => {
    // 01:30 CEST moved an hour: generation's 02:30 CEST, Postgres' 02:30 CET.
    expect(
      movedSeriesStarts(
        moved('Europe/Berlin', 2 * HOUR_MIN + 30, HOUR_MIN),
        new Date('2027-10-30T23:30:00Z'),
      ),
    ).toEqual([new Date('2027-10-31T00:30:00Z'), new Date('2027-10-31T01:30:00Z')])
  })

  it('adds where the SQL moves a row that stood at the gap’s end, from its 03:00 (#497)', () => {
    // A 02:30 rule's row stands at 03:00 EDT; the SQL reads 03:00 and moves that.
    const exdate = new Date('2027-03-14T07:00:00Z')
    expect(movedSeriesStarts(moved(NEW_YORK, 3 * HOUR_MIN + 30, HOUR_MIN), exdate)).toEqual([
      new Date('2027-03-14T07:30:00Z'),
      new Date('2027-03-14T08:00:00Z'),
    ])
    // 03:00 − 60 is 02:00, skipped: the gap's end, 03:00 EDT (also Postgres' old reading).
    expect(movedSeriesStarts(moved(NEW_YORK, HOUR_MIN + 30, -HOUR_MIN), exdate)).toEqual([
      new Date('2027-03-14T06:30:00Z'),
      new Date('2027-03-14T07:00:00Z'),
    ])
  })

  it('keeps the pre-#555 reading of a row moved into the skipped hour: an hour later', () => {
    // 01:30 EST moved to 02:30: the gap end 03:00 EDT, where generation and the move
    // now put it; rows moved before #555 sit at Postgres' 03:30 EDT.
    expect(
      movedSeriesStarts(
        moved(NEW_YORK, 2 * HOUR_MIN + 30, HOUR_MIN),
        new Date('2027-03-14T06:30:00Z'),
      ),
    ).toEqual([new Date('2027-03-14T07:00:00Z'), new Date('2027-03-14T07:30:00Z')])
  })

  it('adds where the SQL puts a row back in the gap, and where it put it before #555', () => {
    // A 02:00 rule's row stands at 03:00 EDT; moved 55 minutes earlier the rule
    // generates 01:05 EST, while the row's own 03:00 − 55 is the skipped 02:05:
    // the move's SQL resolves it as generation does, to the gap's end, 03:00 EDT
    // (#555); before #555 it took Postgres's reading, 02:05 EST (03:05 EDT).
    const FIFTY_FIVE_MIN = 55
    expect(
      movedSeriesStarts(
        moved(NEW_YORK, HOUR_MIN + 5, -FIFTY_FIVE_MIN),
        new Date('2027-03-14T07:00:00Z'),
      ),
    ).toEqual([
      new Date('2027-03-14T06:05:00Z'),
      new Date('2027-03-14T07:00:00Z'),
      new Date('2027-03-14T07:05:00Z'),
    ])
  })

  it('keeps the seconds of a slot off the rule in the SQL reading too', () => {
    expect(
      movedSeriesStarts(moved(null, 7 * HOUR_MIN, HOUR_MIN), new Date('2027-01-05T06:00:30.500Z')),
    ).toEqual([new Date('2027-01-05T07:00:30.500Z')])
  })
})

describe('seriesOccurrenceStarts', () => {
  it('is the slot alone for a series neither moved nor edited', () => {
    const at = new Date('2027-01-11T12:00:00Z')
    expect(seriesOccurrenceStarts(moved(NEW_YORK, 7 * HOUR_MIN, 0), at)).toEqual([at])
  })

  it("adds where a rule edited from 09:00 to 10:00 generates on the slot's day (#570)", () => {
    expect(
      seriesOccurrenceStarts(moved(null, 10 * HOUR_MIN, 0), new Date('2027-01-04T09:00:00Z')),
    ).toEqual([new Date('2027-01-04T09:00:00Z'), new Date('2027-01-04T10:00:00Z')])
  })

  it("adds the weekday variant's start on the slot's day (#854)", () => {
    // Monday 2027-01-04 edited to 10:00, its variant 11:00: the row stands at 11:00.
    const series = {
      ...moved(null, 10 * HOUR_MIN, 0),
      dayVariants: [{ weekday: 1, startMinutes: 11 * HOUR_MIN }],
    }
    expect(seriesOccurrenceStarts(series, new Date('2027-01-04T09:00:00Z'))).toEqual([
      new Date('2027-01-04T09:00:00Z'),
      new Date('2027-01-04T11:00:00Z'),
    ])
  })

  it('resolves an edited time in the spring-forward gap as generation does: the gap’s end', () => {
    // A 01:30 rule edited to 02:30: Google's 01:30 EST slot, the row at 03:00 EDT.
    expect(
      seriesOccurrenceStarts(
        moved(NEW_YORK, 2 * HOUR_MIN + 30, 0),
        new Date('2027-03-14T06:30:00Z'),
      ),
    ).toEqual([new Date('2027-03-14T06:30:00Z'), new Date('2027-03-14T07:00:00Z')])
  })

  it('keeps the edit on the same local day across midnight (23:30 edited to 00:30)', () => {
    expect(seriesOccurrenceStarts(moved(null, 30, 0), new Date('2027-01-04T23:30:00Z'))).toEqual([
      new Date('2027-01-04T23:30:00Z'),
      new Date('2027-01-04T00:30:00Z'),
    ])
  })

  it('reads the day where a move put the slot, then the edited rule on it', () => {
    // Edited 09:00 to 10:00, then moved an hour by "All in series": the row is at 11:00.
    expect(
      seriesOccurrenceStarts(
        moved(null, 11 * HOUR_MIN, HOUR_MIN),
        new Date('2027-01-04T09:00:00Z'),
      ),
    ).toEqual([new Date('2027-01-04T10:00:00Z'), new Date('2027-01-04T11:00:00Z')])
  })

  it('takes the first of a repeated time for an edit into the fall-back hour', () => {
    // A 00:30 rule edited to 01:30: Google's 00:30 EDT slot, the row at 01:30 EDT.
    expect(
      seriesOccurrenceStarts(moved(NEW_YORK, HOUR_MIN + 30, 0), new Date('2027-11-07T04:30:00Z')),
    ).toEqual([new Date('2027-11-07T04:30:00Z'), new Date('2027-11-07T05:30:00Z')])
  })

  it('reads the day where a move put the slot, then a later edit on it', () => {
    // Moved from 09:00 to 10:00 by "All in series", then edited to 12:00.
    expect(
      seriesOccurrenceStarts(
        moved(null, 12 * HOUR_MIN, HOUR_MIN),
        new Date('2027-01-04T09:00:00Z'),
      ),
    ).toEqual([new Date('2027-01-04T10:00:00Z'), new Date('2027-01-04T12:00:00Z')])
  })

  it('adds nothing for a move alone, a day later across a DST change', () => {
    const series = moved(NEW_YORK, 6 * HOUR_MIN, DAY_MIN)
    const slot = new Date('2027-03-13T11:00:00Z')
    expect(seriesOccurrenceStarts(series, slot)).toEqual(movedSeriesStarts(series, slot))
    expect(seriesOccurrenceStarts(series, slot)).toEqual([new Date('2027-03-14T10:00:00Z')])
  })
})

// #616: "All in series" with a time typed in a spring-forward gap. No instant
// reads the typed wall clock, so the move is measured from the edited row's
// rule wall clock to the typed slot itself.
describe('typedSlotMove', () => {
  const NEW_YORK = 'America/New_York'
  const NUUK = 'America/Nuuk'
  const MIN_S = 60

  it('moves a 09:00 rule to New York 02:30 for 30 minutes on the change day', () => {
    // Sun Mar 8 09:00 EDT is 13:00Z; the typed 02:30 stands at the gap's end, 03:00 EDT (07:00Z).
    expect(
      typedSlotMove(
        NEW_YORK,
        540,
        new Date('2026-03-08T13:00:00Z'),
        new Date('2026-03-08T07:00:00Z'),
        { startMinutes: 150, durationMin: 30 },
      ),
    ).toEqual({ shiftSeconds: -6.5 * HOUR_S, lengthSeconds: 30 * MIN_S })
  })

  it('moves a 13:15 rule to Nuuk 23:15, which generation moves back to 22:15', () => {
    // Sat Mar 28 13:15 (UTC-2) is 15:15Z; 22:15 (UTC-2) is Sun 00:15Z.
    expect(
      typedSlotMove(NUUK, 795, new Date('2026-03-28T15:15:00Z'), new Date('2026-03-29T00:15:00Z'), {
        startMinutes: 1395,
        durationMin: 30,
      }),
    ).toEqual({ shiftSeconds: 10 * HOUR_S, lengthSeconds: 30 * MIN_S })
  })

  it("reads a skipped rule's row at the rule's own time, not where it stands", () => {
    // A 02:30 rule's change-day row stands at 03:00 EDT; 02:45 typed there
    // stands at 03:00 EDT too, yet the rule moves by 15 minutes.
    expect(
      typedSlotMove(
        NEW_YORK,
        150,
        new Date('2026-03-08T07:00:00Z'),
        new Date('2026-03-08T07:00:00Z'),
        { startMinutes: 165, durationMin: 45 },
      ),
    ).toEqual({ shiftSeconds: 15 * MIN_S, lengthSeconds: 45 * MIN_S })
  })

  it("reads a row moved off its rule at the row's own wall clock", () => {
    // A 09:00 rule's row moved alone to 10:00 EDT (14:00Z).
    expect(
      typedSlotMove(
        NEW_YORK,
        540,
        new Date('2026-03-08T14:00:00Z'),
        new Date('2026-03-08T07:00:00Z'),
        { startMinutes: 150, durationMin: 30 },
      ),
    ).toEqual({ shiftSeconds: -7.5 * HOUR_S, lengthSeconds: 30 * MIN_S })
  })

  it("is null when the start is not where the series' zone generates the slot", () => {
    // Typed in New York, but the series runs on London time: 02:30 there is 02:30Z.
    expect(
      typedSlotMove(
        'Europe/London',
        540,
        new Date('2026-03-08T09:00:00Z'),
        new Date('2026-03-08T07:00:00Z'),
        { startMinutes: 150, durationMin: 30 },
      ),
    ).toBeNull()
  })
})
