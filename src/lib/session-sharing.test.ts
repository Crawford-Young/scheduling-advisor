import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import * as generation from '@/lib/series-generation'
import {
  applyChoices,
  contributions,
  levelOf,
  loosenChoices,
  mapChoices,
  originalSlot,
  type HeldDate,
  type LoosenedRow,
  type PlannedSession,
  type SessionSharingChoice,
  type SharingLevel,
  type SharingRule,
  type StoredSession,
} from '@/lib/session-sharing'

vi.mock('@/lib/series-generation', { spy: true })

const UTC = 'UTC'
const NEW_YORK = 'America/New_York'
const TOKYO = 'Asia/Tokyo'
const PARIS = 'Europe/Paris'
const LOS_ANGELES = 'America/Los_Angeles'
const [SU, MO, TU, WE, TH, FR, SA] = [0, 1, 2, 3, 4, 5, 6] as const
const HOUR = 60

const OPEN: SharingLevel = {
  visibility: 'public',
  locationVisible: true,
  descriptionVisible: true,
  sharedBlockIds: ['n1', 'n2'],
}

/** `hour` o'clock on a day of January 2027 (Tuesday the 19th) in `zone`; other months by `month`. */
function on(day: number, hour = 9, zone = NEW_YORK, month = 1, year = 2027): Date {
  return generation.wallClockToUtc(zone, year, month - 1, day, hour, 0, 0, 0)
}

function rule(rest: Partial<SharingRule> = {}): SharingRule {
  return {
    title: 'Swim',
    freq: 'weekly',
    weekdays: [TU],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 9 * HOUR,
    durationMin: 60,
    timeZone: NEW_YORK,
    slots: [],
    dayVariants: [],
    ...rest,
  }
}

function weekly(weekdays: readonly number[], hour = 9, timeZone: string | null = NEW_YORK) {
  return rule({ weekdays, startMinutes: hour * HOUR, timeZone })
}

function daily(hour: number, timeZone: string) {
  return rule({ freq: 'daily', weekdays: null, startMinutes: hour * HOUR, timeZone })
}

/** The choice to make Tuesday the 19th private. */
function choice(rest: Partial<SessionSharingChoice> = {}): SessionSharingChoice {
  return {
    id: 'c1',
    originalStartAt: on(19),
    timeZone: NEW_YORK,
    seriesSlot: 0,
    onRule: true,
    visibility: 'private',
    locationHidden: false,
    descriptionHidden: false,
    hiddenBlockIds: [],
    heldDates: [],
    ...rest,
  }
}

function entry(startAt: Date, base: SharingLevel | null = OPEN, timeZone = NEW_YORK): HeldDate {
  return { startAt: startAt.toISOString(), timeZone, base }
}

/** Where the hidden session itself last stood; `base` is what it shares there, once it has a row. */
function moved(startAt: Date, timeZone = NEW_YORK, base: SharingLevel | null = null): HeldDate {
  return { ...entry(startAt, base, timeZone), moved: true }
}

/** What an open session shares once `choice()` holds it. */
const PRIVATE: SharingLevel = { ...OPEN, visibility: 'private' }

/** The starts one choice holds under `series`. */
function starts(series: SharingRule, one: SessionSharingChoice): Date[] {
  return mapChoices(series, [one])
    .get(one.id)!
    .map(({ startAt }) => startAt)
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('mapChoices: the same instant', () => {
  it('holds only the session at the original start', () => {
    expect(mapChoices(weekly([TU, WE]), [choice()]).get('c1')).toEqual([
      { startAt: on(19), seriesSlot: 0, original: true, neighbour: false, entries: [], trail: [] },
    ])
  })

  it('holds only that one though a new zone puts another on its old date', () => {
    const one = choice({ originalStartAt: on(18, 9, TOKYO), timeZone: TOKYO })

    expect(starts(daily(19, NEW_YORK), one)).toEqual([on(17, 19)])
  })

  it('holds it when another of the day’s times stands there now', () => {
    const renumbered = {
      ...weekly([TU], 8),
      slots: [{ slot: 2, startMinutes: 15 * HOUR, durationMin: 60 }],
    }

    expect(starts(renumbered, choice({ originalStartAt: on(19, 15), seriesSlot: 1 }))).toEqual([
      on(19, 15),
    ])
  })

  it('reads a series and a choice with no zone in UTC', () => {
    const one = choice({ originalStartAt: on(19, 9, UTC), timeZone: UTC })

    expect(starts(weekly([TU], 9, null), one)).toEqual([on(19, 9, UTC)])
  })
})

describe('mapChoices: the same date', () => {
  it('holds the session of that date at its new hour', () => {
    expect(starts(weekly([TU, WE], 14), choice())).toEqual([on(19, 14)])
  })

  it('reads the date in the choice’s own zone', () => {
    // Tuesday 20:00 in Tokyo is Tuesday in New York too; Monday 23:00 there is Tuesday in Tokyo.
    const one = choice({ originalStartAt: on(19, 20, TOKYO), timeZone: TOKYO })

    expect(starts(weekly([MO], 23), one)).toEqual([on(18, 23)])
  })

  it('reads the date in the series’ zone', () => {
    // Tuesday 09:00 in Tokyo is Monday 19:00 in New York; Monday 01:00 there is still Monday in Tokyo.
    const one = choice({ originalStartAt: on(19, 9, TOKYO), timeZone: TOKYO })

    expect(starts(weekly([MO], 1), one)).toEqual([on(18, 1)])
  })

  it('carries the calendar date over to the series’ zone', () => {
    // Tuesday 20:00 in New York is Wednesday in Tokyo, and the instant is on Monday there.
    const one = choice({ originalStartAt: on(19, 9, TOKYO), timeZone: TOKYO })

    expect(starts(weekly([TU], 20), one)).toEqual([on(19, 20)])
  })

  it.each([
    ['Tokyo to New York', weekly([SU], 20), on(18, 9, TOKYO), TOKYO, [on(17, 20)]],
    ['New York to Tokyo', weekly([MO], 8, TOKYO), on(17, 19), NEW_YORK, [on(18, 8, TOKYO)]],
    [
      'daily Tokyo to New York',
      daily(20, NEW_YORK),
      on(18, 9, TOKYO),
      TOKYO,
      [on(17, 20), on(18, 20)],
    ],
    [
      'daily New York to Paris',
      daily(3, PARIS),
      on(18, 20),
      NEW_YORK,
      [on(18, 3, PARIS), on(19, 3, PARIS)],
    ],
  ])('across midnight, %s', (_, series, originalStartAt, timeZone, held) => {
    expect(starts(series, choice({ originalStartAt, timeZone }))).toEqual(held)
  })

  it.each([
    // New York is on summer time from March 14th, Paris from March 28th.
    ['before both change', on(12, 20, NEW_YORK, 3), [on(13, 2, PARIS, 3)]],
    ['between them', on(20, 20, NEW_YORK, 3), [on(20, 2, PARIS, 3), on(21, 2, PARIS, 3)]],
    ['after both', on(30, 20, NEW_YORK, 3), [on(31, 2, PARIS, 3)]],
  ])('near a clock change, %s', (_, originalStartAt, held) => {
    expect(starts(daily(2, PARIS), choice({ originalStartAt }))).toEqual(held)
  })
})

describe('mapChoices: another weekday', () => {
  it.each([
    ['TU to WE', [WE], 19, [13, 20]],
    ['TU to MO', [MO], 19, [18, 25]],
    ['SU to MO', [MO], 24, [18, 25]],
    ['MO to SU', [SU], 25, [24, 31]],
    ['TU,TH to MO,WE', [MO, WE], 19, [13, 18, 20, 25]],
    ['TU,TH,SA to MO,WE,FR', [MO, WE, FR], 19, [13, 15, 18, 20, 22, 25]],
    ['MO,TU to TH,FR', [TH, FR], 19, [14, 15, 21, 22]],
    ['SA,SU to MO-FR', [MO, TU, WE, TH, FR], 23, [18, 19, 20, 21, 22, 25, 26, 27, 28, 29]],
  ])('%s holds every session one to six days away', (_, days, original, held) => {
    const sessions = mapChoices(weekly(days), [choice({ originalStartAt: on(original) })]).get(
      'c1',
    )!

    expect(sessions.map(({ startAt }) => startAt)).toEqual(held.map((day) => on(day)))
    expect(sessions.every(({ original: own, neighbour }) => neighbour && !own)).toBe(true)
  })

  it('holds none for an extra date', () => {
    expect(starts(weekly([WE]), choice({ onRule: false }))).toEqual([])
    expect(starts(weekly([TU], 14), choice({ onRule: false }))).toEqual([on(19, 14)])
  })

  it('holds none under a weekly rule with no weekday', () => {
    expect(starts(rule({ weekdays: null }), choice())).toEqual([])
  })
})

describe('mapChoices: monthly and yearly', () => {
  const monthly = rule({ freq: 'monthly', weekdays: null, dayOfMonth: 12 })
  const yearly = rule({ freq: 'yearly', weekdays: null, dayOfMonth: 12, month: 3 })

  it('holds the nearest session on each side', () => {
    expect(starts(monthly, choice())).toEqual([on(12), on(12, 9, NEW_YORK, 2)])
    expect(starts(yearly, choice())).toEqual([on(12, 9, NEW_YORK, 3, 2026), on(12, 9, NEW_YORK, 3)])
  })

  it('holds only the session of the date when there is one', () => {
    expect(starts({ ...monthly, dayOfMonth: 19, startMinutes: 600 }, choice())).toEqual([
      on(19, 10),
    ])
  })

  it('holds every time of the nearest days when the choice’s own time is gone', () => {
    const twice = { ...monthly, slots: [{ slot: 1, startMinutes: 15 * HOUR, durationMin: 60 }] }

    expect(starts(twice, choice({ seriesSlot: 4, originalStartAt: on(19, 11) }))).toEqual([
      on(12),
      on(12, 15),
      on(12, 9, NEW_YORK, 2),
      on(12, 15, NEW_YORK, 2),
    ])
  })
})

describe('mapChoices: several times a day', () => {
  const second = { slot: 1, startMinutes: 15 * HOUR, durationMin: 60 }
  const twice = { ...weekly([WE], 10), slots: [second] }

  it('holds the sessions of the choice’s own time', () => {
    expect(starts(twice, choice({ originalStartAt: on(20, 14), seriesSlot: 1 }))).toEqual([
      on(20, 15),
    ])
    expect(starts(twice, choice({ originalStartAt: on(19, 14), seriesSlot: 1 }))).toEqual([
      on(13, 15),
      on(20, 15),
    ])
  })

  it('holds all times of the day when that one is gone', () => {
    const one = choice({ originalStartAt: on(20, 14), seriesSlot: 3 })

    expect(starts(twice, one)).toEqual([on(20, 10), on(20, 15)])
  })

  it('counts a time that runs on none of the rule’s days as gone', () => {
    const unused = { ...twice, slots: [second, { ...second, slot: 3, weekdays: [FR] as [number] }] }

    expect(starts(unused, choice({ originalStartAt: on(20, 14), seriesSlot: 3 }))).toEqual([
      on(20, 10),
      on(20, 15),
    ])
  })

  it('also holds a renumbered time at the original’s own clock time', () => {
    const one = choice({ originalStartAt: on(19, 15), seriesSlot: 0 })

    expect(starts(twice, one)).toEqual([on(13, 10), on(13, 15), on(20, 10), on(20, 15)])
  })

  it('reads the clock time in the old zone and in the new one', () => {
    // Tuesday 09:00 in Tokyo is Monday 19:00 in New York.
    const one = choice({ originalStartAt: on(19, 9, TOKYO), timeZone: TOKYO, seriesSlot: 0 })
    const at = (startMinutes: number) => ({
      ...weekly([TH], 12),
      slots: [{ slot: 1, startMinutes, durationMin: 60 }],
    })

    expect(starts(at(9 * HOUR), one)).toEqual([on(14, 9), on(14, 12), on(21, 9), on(21, 12)])
    expect(starts(at(19 * HOUR), one)).toEqual([on(14, 12), on(14, 19), on(21, 12), on(21, 19)])
  })
})

describe('mapChoices: what the rule skips', () => {
  it('finds a session past the end, before the mark or skipped', () => {
    const ended = {
      ...weekly([TU, WE]),
      until: on(1),
      startsAt: on(26),
      generatedThrough: on(30),
    }

    expect(starts(ended, choice())).toEqual([on(19)])
  })
})

describe('mapChoices: held dates', () => {
  it('holds an entry’s session beside the original, and says so', () => {
    const held = entry(on(20))

    expect(mapChoices(weekly([TU, WE]), [choice({ heldDates: [held] })]).get('c1')).toEqual([
      { startAt: on(19), seriesSlot: 0, original: true, neighbour: false, entries: [], trail: [] },
      {
        startAt: on(20),
        seriesSlot: 0,
        original: false,
        neighbour: false,
        entries: [held],
        trail: [],
      },
    ])
  })

  it('finds an entry’s session by its date, and never one of another weekday', () => {
    const one = choice({ onRule: false, heldDates: [entry(on(20))] })

    expect(starts(weekly([WE], 14), one)).toEqual([on(20, 14)])
    expect(starts(weekly([TH]), one)).toEqual([])
  })

  it('reads an entry in its own zone', () => {
    const one = choice({ onRule: false, heldDates: [entry(on(25, 9, TOKYO), null, TOKYO)] })

    expect(starts(weekly([SU], 20), one)).toEqual([on(24, 20)])
  })

  it('says when one session is held in several ways', () => {
    const held = entry(on(20))

    expect(mapChoices(weekly([WE]), [choice({ heldDates: [held] })]).get('c1')).toEqual([
      { startAt: on(13), seriesSlot: 0, original: false, neighbour: true, entries: [], trail: [] },
      {
        startAt: on(20),
        seriesSlot: 0,
        original: false,
        neighbour: true,
        entries: [held],
        trail: [],
      },
    ])
  })
})

describe('mapChoices: reads', () => {
  it('walks the rule once for fifty choices', () => {
    const many = Array.from({ length: 50 }, (_, index) =>
      choice({
        id: `c${index}`,
        originalStartAt: on(1 + index),
        heldDates: [entry(on(2 + index))],
      }),
    )

    expect(mapChoices(weekly([WE]), many).size).toBe(50)
    expect(generation.generateSeriesSeeds).toHaveBeenCalledTimes(1)
  })

  it('walks nothing without a choice', () => {
    expect(mapChoices(weekly([WE]), []).size).toBe(0)
    expect(generation.generateSeriesSeeds).not.toHaveBeenCalled()
  })
})

const NOTES: readonly DetailBlock[] = [
  { id: 'n1', kind: 'note', text: 'Bring water', shared: true },
  { id: 'n2', kind: 'note', text: 'Lane 4', shared: true },
]
const CLOSED: SharingLevel = {
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
  sharedBlockIds: [],
}

const HIDDEN_BASE: SharingLevel = { ...OPEN, locationVisible: false }

/** A session a run is about to write, sharing everything. */
function planned(startAt: Date) {
  return {
    title: 'Swim',
    startAt,
    visibility: 'public' as const,
    locationVisible: true,
    descriptionVisible: true,
    details: NOTES,
  }
}

function stored(startAt: Date, level: SharingLevel = OPEN, seriesSlot = 0): StoredSession {
  return { originalStartAt: startAt, seriesSlot, level }
}

describe('applyChoices: sharing', () => {
  const rows = [13, 20, 27].map((day) => planned(on(day)))

  it('makes the sessions a choice holds as strict as it and set by hand, and leaves the others', () => {
    const applied = applyChoices({ rule: weekly([WE]), choices: [choice()], rows })

    expect(applied.rows.map(({ visibility }) => visibility)).toEqual([
      'private',
      'private',
      'public',
    ])
    expect(applied.rows[0]).toEqual({ ...rows[0], visibility: 'private', sharingByHand: true })
    expect(applied.rows[2]).toBe(rows[2])
    expect(applied.mapped).toEqual(new Set([on(13).getTime(), on(20).getTime()]))
  })

  it('holds only the parts chosen', () => {
    const one = choice({
      visibility: null,
      locationHidden: true,
      descriptionHidden: true,
      hiddenBlockIds: ['n2'],
    })
    const [row] = applyChoices({ rule: weekly([WE]), choices: [one], rows }).rows

    expect(row).toEqual({
      ...rows[0],
      locationVisible: false,
      descriptionVisible: false,
      details: [NOTES[0], { ...NOTES[1], shared: false }],
      sharingByHand: true,
    })
  })

  it('joins every choice that holds a session, the strictest of each part', () => {
    const choices = [
      choice({ id: 'a', visibility: 'busy', hiddenBlockIds: ['n1'] }),
      choice({ id: 'b', visibility: 'friends', locationHidden: true, hiddenBlockIds: ['n2'] }),
    ]
    const [row] = applyChoices({ rule: weekly([WE]), choices, rows }).rows

    expect(levelOf(row!)).toEqual({
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: true,
      sharedBlockIds: [],
    })
  })

  it('never makes a session share more', () => {
    const closed = {
      ...planned(on(13)),
      visibility: 'private' as const,
      locationVisible: false,
      descriptionVisible: false,
      details: NOTES.map((block) => ({ ...block, shared: false })),
    }
    const one = choice({ visibility: 'friends' })

    expect(applyChoices({ rule: weekly([WE]), choices: [one], rows: [closed] }).rows).toEqual([
      { ...closed, sharingByHand: true },
    ])
  })

  it('reads a part a row does not name as not shared', () => {
    const applied = applyChoices({
      rule: weekly([WE]),
      choices: [choice({ visibility: 'friends' })],
      rows: [{ startAt: on(13) }, { startAt: null }, {}],
    })

    expect(applied.rows).toEqual([
      {
        startAt: on(13),
        visibility: 'private',
        locationVisible: false,
        descriptionVisible: false,
        details: [],
        sharingByHand: true,
      },
      { startAt: null },
      {},
    ])
    expect(applied.heldDates.get('c1')![0]!.base).toEqual(CLOSED)
  })

  it('returns the rows as they are, and reads no rule, without a choice', () => {
    const applied = applyChoices({ rule: weekly([WE]), choices: [], rows })

    expect(applied.rows).toBe(rows)
    expect(applied.heldDates.size).toBe(0)
    expect(generation.generateSeriesSeeds).not.toHaveBeenCalled()
  })

  it('walks the rule once for fifty choices', () => {
    const many = Array.from({ length: 50 }, (_, index) =>
      choice({ id: `c${index}`, originalStartAt: on(1 + index) }),
    )

    applyChoices({ rule: weekly([WE]), choices: many, rows })

    expect(generation.generateSeriesSeeds).toHaveBeenCalledTimes(1)
  })
})

describe('applyChoices: held dates', () => {
  const change = (
    series: SharingRule,
    one: SessionSharingChoice,
    rest: Partial<Parameters<typeof applyChoices>[0]> = {},
  ) => applyChoices({ rule: series, choices: [one], rows: [], ...rest }).heldDates.get('c1')

  it('adds each neighbour at its level before the choice, or none without a row', () => {
    expect(change(weekly([WE]), choice(), { rows: [planned(on(20))] })).toEqual([
      entry(on(13), null),
      entry(on(20), OPEN),
    ])
  })

  it('takes a row’s level from the caller when it gives one', () => {
    expect(
      change(weekly([WE]), choice(), { rows: [planned(on(20))], baseOf: () => CLOSED }),
    ).toEqual([entry(on(13), null), entry(on(20), CLOSED)])
  })

  it('takes a kept row’s own level for a new neighbour', () => {
    // The kept row of the 20th still stands at the hour before.
    const rows = [stored(on(13), CLOSED), stored(on(20, 8), CLOSED), stored(on(27), CLOSED)]

    expect(change(weekly([WE]), choice(), { stored: rows })).toEqual([
      entry(on(13), CLOSED),
      entry(on(20), CLOSED),
    ])
  })

  it('keeps the earlier entries, each instant once', () => {
    const one = choice({ heldDates: [entry(on(20), CLOSED), entry(on(21), OPEN)] })

    expect(change(weekly([WE]), one)).toEqual([
      entry(on(20), CLOSED),
      entry(on(21), OPEN),
      entry(on(13), null),
    ])
  })

  it('gives an earlier entry the level of the row written on its date now', () => {
    const one = choice({ heldDates: [entry(on(20), CLOSED), entry(on(13), null)] })

    expect(change(weekly([TU, WE], 14), one, { rows: [planned(on(20, 14))] })).toEqual([
      entry(on(20), OPEN),
      entry(on(13), null),
      moved(on(19, 14)),
    ])
  })

  it('takes the strictest of two rows written on an entry’s date', () => {
    const at = entry(on(18, 9, TOKYO), null, TOKYO)
    const rows = [
      { ...planned(on(17, 20)), locationVisible: false, details: NOTES.slice(1) },
      { ...planned(on(18, 20)), visibility: 'busy' as const, descriptionVisible: false },
    ]

    expect(change(daily(20, NEW_YORK), choice({ heldDates: [at] }), { rows })).toEqual([
      {
        ...at,
        base: {
          visibility: 'busy',
          locationVisible: false,
          descriptionVisible: false,
          sharedBlockIds: ['n2'],
        },
      },
      moved(on(19, 20)),
    ])
  })

  it('names only the choices whose entries changed', () => {
    const choices = [
      choice({ heldDates: [entry(on(13)), entry(on(20))] }),
      choice({ id: 'c2', originalStartAt: on(26) }),
    ]
    const applied = applyChoices({ rule: weekly([WE]), choices, rows: [planned(on(20))] })

    expect([...applied.heldDates.keys()]).toEqual(['c2'])
  })

  it('adds no neighbour for a session found on its date, only where it stands now', () => {
    expect(change(weekly([TU], 14), choice(), { rows: [planned(on(19, 14))] })).toEqual([
      moved(on(19, 14), NEW_YORK, PRIVATE),
    ])
  })

  it('writes the entry’s zone as UTC for a series with none', () => {
    const one = choice({ originalStartAt: on(19, 9, UTC), timeZone: UTC })

    expect(change(weekly([WE], 9, null), one)).toEqual([
      entry(on(13, 9, UTC), null, UTC),
      entry(on(20, 9, UTC), null, UTC),
    ])
  })
})

describe('applyChoices: one weekday change after another', () => {
  /** Runs `rules` one after the other, no row standing, and gives the days held under each. */
  function run(rules: readonly SharingRule[]): (readonly Date[])[] {
    let one = choice()
    return rules.map((series) => {
      const { heldDates } = applyChoices({ rule: series, choices: [one], rows: [] })
      const held = starts(series, one)
      one = { ...one, heldDates: heldDates.get('c1') ?? one.heldDates }
      return held
    })
  }

  it('always looks from the original', () => {
    expect(run([WE, TH, FR, SA, SU, MO].map((day) => weekly([day]))).at(-1)).toEqual([
      on(18),
      on(25),
    ])
    expect(run([weekly([WE]), weekly([TH])])).toEqual([
      [on(13), on(20)],
      [on(14), on(21)],
    ])
  })

  it('still holds a neighbour once the original’s weekday is back', () => {
    expect(run([weekly([WE]), weekly([TU, WE])])[1]).toEqual([on(13), on(19), on(20)])
  })
})

describe('the last place: finding it', () => {
  // Tuesday 22:00 in Paris is Wednesday 06:00 in Tokyo.
  const last = moved(on(20, 6, TOKYO), TOKYO)
  const paris = choice({ originalStartAt: on(19, 22, PARIS), timeZone: PARIS })

  it('holds the session of the last place beside the one of the original', () => {
    const one = { ...paris, heldDates: [last] }
    const at = { seriesSlot: 0, neighbour: false, entries: [] }

    expect(mapChoices(daily(0, NEW_YORK), [one]).get('c1')).toEqual([
      { ...at, startAt: on(19, 0), original: true, trail: [last] },
      { ...at, startAt: on(20, 0), original: false, trail: [last] },
    ])
  })

  it('says when a session is on both', () => {
    const one = choice({ heldDates: [moved(on(19, 14))] })

    expect(mapChoices(weekly([TU], 10), [one]).get('c1')).toEqual([
      {
        startAt: on(19, 10),
        seriesSlot: 0,
        original: true,
        neighbour: false,
        entries: [],
        trail: one.heldDates,
      },
    ])
  })

  it('reads a record stored without one, and one with a level on it, as they are', () => {
    const stored = JSON.parse(
      `[{"startAt":"2027-01-19T21:00:00.000Z","timeZone":"Asia/Tokyo","base":null,"moved":true},
        {"startAt":"2027-01-19T21:00:00.000Z","timeZone":"Asia/Tokyo","base":{"visibility":"public","locationVisible":true,"descriptionVisible":true,"sharedBlockIds":[]},"moved":true},
        {"startAt":"2027-01-20T05:00:00.000Z","timeZone":"America/New_York","base":null}]`,
    ) as readonly HeldDate[]
    const roles = (heldDates: readonly HeldDate[]) =>
      mapChoices(daily(0, NEW_YORK), [{ ...paris, heldDates }])
        .get('c1')!
        .map(({ startAt, entries, trail }) => [startAt, entries.length, trail.length])

    // Its date is the 20th in Tokyo and the 19th in New York.
    expect(roles([stored[0]!])).toEqual([
      [on(19, 0), 0, 1],
      [on(20, 0), 0, 1],
    ])
    expect(roles([stored[1]!])).toEqual(roles([stored[0]!]))
    expect(roles([stored[2]!])).toEqual([
      [on(19, 0), 0, 0],
      [on(20, 0), 1, 0],
    ])
  })
})

describe('the last place: keeping it', () => {
  /** Runs `rules` one after the other, no row standing: the days held and the dates stored each time. */
  function run(rules: readonly SharingRule[], first: SessionSharingChoice) {
    let one = first
    return rules.map((series) => {
      const { heldDates } = applyChoices({ rule: series, choices: [one], rows: [] })
      const held = starts(series, one)
      one = { ...one, heldDates: heldDates.get('c1') ?? one.heldDates }
      return { held, dates: one.heldDates, stored: heldDates.has('c1') }
    })
  }

  it('follows a session renamed to another date by a new zone', () => {
    const late = choice({ originalStartAt: on(14, 22, PARIS), timeZone: PARIS })
    const [renamed, retimed] = run([daily(6, TOKYO), daily(0, LOS_ANGELES)], late)

    expect(renamed).toEqual({
      held: [on(15, 6, TOKYO)],
      dates: [moved(on(15, 6, TOKYO), TOKYO)],
      stored: true,
    })
    expect(retimed!.held).toEqual([on(14, 0, LOS_ANGELES), on(15, 0, LOS_ANGELES)])
  })

  it('follows it over a new zone and hour after a rename past midnight', () => {
    const late = choice({ originalStartAt: on(15, 23) })
    const held = run([daily(13, TOKYO), daily(23, LOS_ANGELES)], late).at(-1)!.held

    expect(held).toContainEqual(on(16, 23, LOS_ANGELES))
  })

  it('replaces the last place with the next', () => {
    const steps = run([daily(14, NEW_YORK), daily(16, NEW_YORK), daily(18, NEW_YORK)], choice())

    expect(steps.map(({ dates }) => dates)).toEqual([
      [moved(on(19, 14))],
      [moved(on(19, 16))],
      [moved(on(19, 18))],
    ])
  })

  it('stores nothing for a session still at its own start, and once for the same place', () => {
    const steps = run([daily(9, NEW_YORK), daily(14, NEW_YORK), daily(14, NEW_YORK)], choice())

    expect(steps.map(({ stored: written }) => written)).toEqual([false, true, false])
  })

  it('stores the original start read in another zone, and drops it once back in its own', () => {
    const steps = run([daily(14, UTC), daily(9, NEW_YORK)], choice())

    expect(steps.map(({ dates }) => dates)).toEqual([[moved(on(19), UTC)], []])
  })

  it('stays where it was while the rule has no session on its date', () => {
    const steps = run([daily(14, NEW_YORK), weekly([WE], 14), daily(9, NEW_YORK)], choice())

    expect(steps[1]!.dates).toEqual([
      entry(on(13, 14), null),
      entry(on(20, 14), null),
      moved(on(19, 14)),
    ])
    expect(steps[2]!.held).toContainEqual(on(19))
  })

  it('looks for no neighbour of the last place', () => {
    const extra = choice({ onRule: false })
    const [, gone] = run([daily(14, NEW_YORK), weekly([WE], 14)], extra)

    expect(gone).toMatchObject({ held: [], dates: [moved(on(19, 14))] })
  })

  it('adds a neighbour at the last place too', () => {
    const one = choice({ heldDates: [moved(on(20))] })
    const { heldDates } = applyChoices({ rule: weekly([WE]), choices: [one], rows: [] })

    expect(heldDates.get('c1')).toEqual([entry(on(13), null), entry(on(20), null), moved(on(20))])
  })

  it('holds the row there, and leaves it out of the starts a choice maps to', () => {
    const one = choice({ originalStartAt: on(19, 22, PARIS), heldDates: [moved(on(20))] })
    const rows = [planned(on(19)), planned(on(20)), planned(on(21))]
    const applied = applyChoices({ rule: daily(9, NEW_YORK), choices: [one], rows })

    expect(applied.rows.map(({ visibility }) => visibility)).toEqual([
      'private',
      'private',
      'public',
    ])
    expect(applied.mapped).toEqual(new Set([on(19).getTime()]))
  })

  it('notes what the session shares there, held to the choice', () => {
    const one = choice({ visibility: null, locationHidden: true, hiddenBlockIds: ['n2'] })
    const rows = [planned(on(19, 14))]

    expect(
      applyChoices({ rule: weekly([TU], 14), choices: [one], rows }).heldDates.get('c1'),
    ).toEqual([
      moved(on(19, 14), NEW_YORK, { ...OPEN, locationVisible: false, sharedBlockIds: ['n1'] }),
    ])
  })

  it('notes a new level with a row written there, and keeps the last one without', () => {
    const one = choice({ heldDates: [moved(on(19, 14), NEW_YORK, PRIVATE)] })
    const changed = (rows: PlannedSession[]) =>
      applyChoices({ rule: weekly([TU], 14), choices: [one], rows }).heldDates.get('c1')

    expect(changed([])).toBeUndefined()
    expect(changed([planned(on(19, 14))])).toBeUndefined()
    expect(changed([{ ...planned(on(19, 14)), locationVisible: false }])).toEqual([
      moved(on(19, 14), NEW_YORK, { ...PRIVATE, locationVisible: false }),
    ])
  })

  it.each([
    ['place', { visibility: null, locationHidden: true }, { locationVisible: false }],
    ['description', { visibility: null, descriptionHidden: true }, { descriptionVisible: false }],
    [
      'one block',
      { visibility: null, hiddenBlockIds: ['n2'] },
      { details: [NOTES[0], { ...NOTES[1], shared: false }] },
    ],
  ] as const)('holds only the %s when only that was hidden', (_, parts, hidden) => {
    const late = choice({ ...parts, originalStartAt: on(14, 22, PARIS), timeZone: PARIS })
    const [renamed] = run([daily(6, TOKYO)], late)
    const at = on(15, 0, LOS_ANGELES)
    const [row] = applyChoices({
      rule: daily(0, LOS_ANGELES),
      choices: [{ ...late, heldDates: renamed!.dates }],
      rows: [planned(at)],
    }).rows

    expect(row).toEqual({ ...planned(at), ...hidden, sharingByHand: true })
  })
})

describe('the last place: counting and sharing again', () => {
  const HIDDEN: SharingLevel = { ...OPEN, visibility: 'private' }
  // Hidden on the 18th, last standing on the 20th.
  const one = choice({ originalStartAt: on(18), heldDates: [moved(on(20))] })
  const every = daily(9, NEW_YORK)
  const place = (startAt: Date) => ({
    originalStartAt: startAt,
    startAt,
    seriesSlot: 0,
    onRule: true,
  })
  const loosen = (choices: readonly SessionSharingChoice[], rows: readonly LoosenedRow[]) =>
    loosenChoices({
      rule: every,
      choices,
      rows,
      seriesLevel: OPEN,
      filledThrough: null,
      now: on(12),
    })
  const shown = { visibility: 'public' } as const

  it('counts the session there as the hidden one, at its own level', () => {
    const count = (choices: readonly SessionSharingChoice[]) =>
      contributions({
        rule: every,
        choices,
        rows: [stored(on(20), HIDDEN)],
        seriesLevel: OPEN,
      })

    expect(count([one])).toEqual([{ level: HIDDEN, heldBy: [] }])
    // Another choice's entry explains the level only without this one.
    const other = choice({ id: 'c2', originalStartAt: on(25), heldDates: [entry(on(20))] })
    expect(count([one, other])).toEqual([{ level: HIDDEN, heldBy: ['c2'] }])
    expect(count([other])).toEqual([{ level: OPEN, heldBy: ['c2'] }])
  })

  it('forgets the last place once the session there is shown, and keeps the choice', () => {
    const changes = { updates: [{ ...one, heldDates: [] }], inserts: [], deletes: [] }
    const opened = { ...place(on(20)), opens: shown }

    expect(loosen([one], [place(on(18)), opened, place(on(21))])).toEqual(changes)
    // With no row at the original start either.
    expect(loosen([one], [opened, place(on(21))])).toEqual(changes)
  })

  it('keeps what stays hidden of the session shown there as its own choice', () => {
    const both = { ...one, locationHidden: true }
    const { updates, inserts } = loosen([both], [{ ...place(on(20)), opens: shown }])

    expect(updates).toEqual([{ ...both, heldDates: [] }])
    expect(inserts).toEqual([
      {
        ...choice({ originalStartAt: on(20), visibility: null, locationHidden: true }),
        id: undefined,
      },
    ])
  })

  it('gives the session there its own choice when the one at the original start is shown', () => {
    const { deletes, inserts } = loosen([one], [{ ...place(on(18)), opens: shown }, place(on(20))])

    expect(deletes).toEqual(['c1'])
    expect(inserts).toEqual([{ ...choice({ originalStartAt: on(20) }), id: undefined }])
  })

  it('leaves the place of a session that was not shown', () => {
    const two = { ...one, heldDates: [moved(on(20)), moved(on(22))] }

    expect(loosen([two], [{ ...place(on(20)), opens: shown }, place(on(22))]).updates).toEqual([
      { ...two, heldDates: [moved(on(22))] },
    ])
    expect(
      loosen([two], [place(on(20)), place(on(22)), { ...place(on(23)), opens: shown }]),
    ).toEqual({ updates: [], inserts: [], deletes: [] })
  })
})

describe('contributions', () => {
  const HIDDEN: SharingLevel = { ...OPEN, visibility: 'private' }

  /** What one row counts as, among `others`, for a public series. */
  function count(
    series: SharingRule,
    choices: readonly SessionSharingChoice[],
    row: StoredSession,
    {
      others = [],
      seriesLevel = OPEN,
    }: { others?: StoredSession[]; seriesLevel?: SharingLevel } = {},
  ) {
    return contributions({ rule: series, choices, rows: [row, ...others], seriesLevel })[0]
  }

  it('is a row’s own level when no entry finds it', () => {
    const others = [choice({ heldDates: [entry(on(13))] })]

    expect(count(weekly([WE]), others, stored(on(20), HIDDEN))).toEqual({
      level: HIDDEN,
      heldBy: [],
    })
    expect(count(weekly([WE]), [], stored(on(20), HIDDEN))).toEqual({ level: HIDDEN, heldBy: [] })
  })

  it('is the original’s own level, chosen on that very session', () => {
    expect(count(weekly([TU]), [choice()], stored(on(19), HIDDEN))).toEqual({
      level: HIDDEN,
      heldBy: [],
    })
  })

  it('is a part’s own when it is stricter than its choices ask', () => {
    const one = choice({ visibility: 'busy', heldDates: [entry(on(20))] })
    const level = { ...HIDDEN, locationVisible: false, sharedBlockIds: ['n1'] }

    expect(count(weekly([WE]), [one], stored(on(20), level))).toEqual({ level, heldBy: ['c1'] })
  })

  it('is the entry’s base for the parts its choice explains', () => {
    const one = choice({
      locationHidden: true,
      descriptionHidden: true,
      hiddenBlockIds: ['n1'],
      heldDates: [entry(on(20))],
    })
    const level = { ...CLOSED, sharedBlockIds: ['n2'] }

    expect(count(weekly([WE]), [one], stored(on(20), level))!.level).toEqual({
      ...OPEN,
      sharedBlockIds: ['n2', 'n1'],
    })
  })

  it('is the strictest of the bases, the series’ own standing for none', () => {
    const choices = [
      choice({ heldDates: [entry(on(20), { ...OPEN, visibility: 'friends' })] }),
      choice({
        id: 'c2',
        locationHidden: true,
        hiddenBlockIds: ['n1', 'n2'],
        heldDates: [entry(on(20), null)],
      }),
    ]
    const seriesLevel: SharingLevel = {
      ...OPEN,
      visibility: 'busy',
      locationVisible: false,
      sharedBlockIds: ['n2'],
    }

    expect(count(weekly([WE]), choices, stored(on(20), CLOSED), { seriesLevel })).toEqual({
      level: {
        visibility: 'busy',
        locationVisible: false,
        descriptionVisible: false,
        sharedBlockIds: ['n2'],
      },
      heldBy: ['c1', 'c2'],
    })
  })

  it('counts a choice made on the session itself beside another’s entry', () => {
    const choices = [
      choice({ heldDates: [entry(on(20))] }),
      choice({ id: 'c2', originalStartAt: on(20), visibility: 'busy', locationHidden: true }),
    ]
    const level = { ...HIDDEN, locationVisible: false }

    expect(count(weekly([WE]), choices, stored(on(20), level))).toEqual({
      level: { ...OPEN, visibility: 'busy', locationVisible: false },
      heldBy: ['c1'],
    })
  })

  it('does not count one that holds the session only as a neighbour', () => {
    const one = choice({ originalStartAt: on(20), heldDates: [entry(on(20))] })
    const other = choice({ id: 'c2', visibility: 'private' })

    expect(count(weekly([WE]), [one, other], stored(on(20), HIDDEN))!.level).toEqual(OPEN)
  })

  it('finds a kept row off the rule by its entry', () => {
    const one = choice({ onRule: false, heldDates: [entry(on(20))] })

    expect(count(weekly([TH]), [one], stored(on(20), HIDDEN))!.level).toEqual(OPEN)
  })

  it('gives an entry only the session at its instant, with a row there or not', () => {
    // 09:00 in Tokyo on the 18th is 19:00 in New York on the 17th.
    const one = choice({ onRule: false, heldDates: [entry(on(18, 9, TOKYO), OPEN, TOKYO)] })

    expect(count(daily(19, NEW_YORK), [one], stored(on(18, 19), HIDDEN))!.level).toEqual(HIDDEN)
  })

  it('walks the rule once for every row and choice', () => {
    const choices = Array.from({ length: 50 }, (_, index) => choice({ id: `c${index}` }))
    const rows = [13, 20, 27].map((day) => stored(on(day)))

    contributions({ rule: weekly([WE]), choices, rows, seriesLevel: OPEN })

    expect(generation.generateSeriesSeeds).toHaveBeenCalledTimes(1)
  })
})

describe('loosenChoices', () => {
  const NOW = on(12)
  const NONE = { updates: [], inserts: [], deletes: [] }

  function row(startAt: Date, opens?: LoosenedRow['opens'], rest: Partial<LoosenedRow> = {}) {
    return { originalStartAt: startAt, startAt, seriesSlot: 0, onRule: true, opens, ...rest }
  }

  function loosen(
    series: SharingRule,
    choices: readonly SessionSharingChoice[],
    rows: readonly LoosenedRow[],
    rest: {
      readonly now?: Date
      readonly seriesLevel?: SharingLevel
      readonly filledThrough?: Date | null
    } = {},
  ) {
    return loosenChoices({
      rule: series,
      choices,
      rows,
      seriesLevel: OPEN,
      filledThrough: null,
      now: NOW,
      ...rest,
    })
  }

  /** The record a session of its own gets, its entry at `base`. */
  function own(startAt: Date, base: SharingLevel | null, parts: object = {}) {
    const heldDates = base === null ? [] : [entry(startAt, base)]
    return { ...choice({ originalStartAt: startAt, ...parts }), id: undefined, heldDates }
  }

  const PUBLIC = { visibility: 'public' } as const

  it('deletes the choice of an opened session with no part left', () => {
    expect(loosen(weekly([TU]), [choice()], [row(on(19), PUBLIC), row(on(26))])).toEqual({
      ...NONE,
      deletes: ['c1'],
    })
  })

  it('keeps the choice on a session past the filled part, which has no row yet', () => {
    const opened = [row(on(13), PUBLIC)]

    expect(loosen(weekly([WE]), [choice()], opened, { filledThrough: on(18) })).toEqual({
      ...NONE,
      inserts: [own(on(20), OPEN)],
      deletes: ['c1'],
    })
    // Before that mark, a session with no row was deleted.
    expect(loosen(weekly([WE]), [choice()], opened, { filledThrough: on(20) })).toEqual({
      ...NONE,
      deletes: ['c1'],
    })
  })

  it('clears only the opened parts', () => {
    const one = choice({
      locationHidden: true,
      descriptionHidden: true,
      hiddenBlockIds: ['n1', 'n2'],
    })
    const opens = { locationVisible: true, sharedBlockIds: ['n1'] }

    expect(loosen(weekly([TU]), [one], [row(on(19), opens)])).toEqual({
      ...NONE,
      updates: [{ ...one, locationHidden: false, hiddenBlockIds: ['n2'] }],
    })
    expect(loosen(weekly([TU]), [one], [row(on(19), { descriptionVisible: true })])).toEqual({
      ...NONE,
      updates: [{ ...one, descriptionHidden: false }],
    })
  })

  it('clears only the opened blocks of a choice about blocks', () => {
    const one = choice({ visibility: null, hiddenBlockIds: ['n1', 'n2'] })

    expect(loosen(weekly([TU]), [one], [row(on(19), { sharedBlockIds: ['n1'] })])).toEqual({
      ...NONE,
      updates: [{ ...one, hiddenBlockIds: ['n2'] }],
    })
    expect(loosen(weekly([TU]), [one], [row(on(19), { sharedBlockIds: ['n1', 'n2'] })])).toEqual({
      ...NONE,
      deletes: ['c1'],
    })
  })

  it('lowers the level to one that still restricts', () => {
    expect(loosen(weekly([TU]), [choice()], [row(on(19), { visibility: 'busy' })])).toEqual({
      ...NONE,
      updates: [choice({ visibility: 'busy' })],
    })
  })

  it('changes nothing for a part the choice did not make stricter, or a stricter one', () => {
    const one = choice({ visibility: 'friends' })
    const opens = { visibility: 'busy', locationVisible: true, sharedBlockIds: ['n1'] } as const

    expect(loosen(weekly([TU]), [one], [row(on(19), opens)])).toEqual(NONE)
    expect(loosen(weekly([TU]), [one], [row(on(19), { locationVisible: false })])).toEqual(NONE)
  })

  it('changes nothing for a session no choice holds', () => {
    expect(loosen(weekly([TU]), [choice()], [row(on(19)), row(on(26), PUBLIC)])).toEqual(NONE)
  })

  it('gives the other neighbour its own choice', () => {
    const one = choice({ heldDates: [entry(on(13), HIDDEN_BASE), entry(on(20))] })

    expect(loosen(weekly([WE]), [one], [row(on(13)), row(on(20), PUBLIC), row(on(27))])).toEqual({
      updates: [],
      inserts: [own(on(13), HIDDEN_BASE)],
      deletes: ['c1'],
    })
  })

  it('gives a neighbour with no entry yet the series’ level as its base', () => {
    expect(loosen(weekly([WE]), [choice()], [row(on(13), PUBLIC), row(on(20))]).inserts).toEqual([
      own(on(20), OPEN),
    ])
  })

  it('reads an entry without a base as the series’ level', () => {
    const one = choice({ heldDates: [entry(on(13), null), entry(on(20), null)] })
    const seriesLevel: SharingLevel = { ...OPEN, visibility: 'friends' }

    expect(
      loosen(weekly([WE]), [one], [row(on(13), PUBLIC), row(on(20))], { seriesLevel }).inserts,
    ).toEqual([own(on(20), seriesLevel)])
  })

  it('leaves the parts not opened where they are', () => {
    const one = choice({ locationHidden: true, heldDates: [entry(on(13)), entry(on(20))] })

    expect(loosen(weekly([WE]), [one], [row(on(13)), row(on(20), PUBLIC)])).toEqual({
      updates: [{ ...one, visibility: null }],
      inserts: [own(on(13), OPEN, { locationHidden: true })],
      deletes: [],
    })
  })

  it('never moves to a past session or one with no row', () => {
    const one = choice({ heldDates: [entry(on(13)), entry(on(20))] })

    expect(loosen(weekly([WE]), [one], [row(on(20), PUBLIC)])).toEqual({ ...NONE, deletes: ['c1'] })
    expect(
      loosen(weekly([WE]), [one], [row(on(13)), row(on(20), PUBLIC)], { now: on(19, 18) }),
    ).toEqual({ ...NONE, deletes: ['c1'] })
  })

  it('keeps the original’s own choice when a neighbour opens', () => {
    const one = choice({ heldDates: [entry(on(13)), entry(on(20))] })
    const rows = [row(on(13)), row(on(19)), row(on(20), PUBLIC)]

    expect(loosen(weekly([TU, WE]), [one], rows)).toEqual({
      ...NONE,
      updates: [{ ...one, heldDates: [entry(on(13))] }],
    })
  })

  it('moves the parts an opened neighbour keeps to it', () => {
    const one = choice({ locationHidden: true, heldDates: [entry(on(20))] })

    expect(loosen(weekly([TU, WE]), [one], [row(on(19)), row(on(20), PUBLIC)])).toEqual({
      updates: [{ ...one, heldDates: [] }],
      inserts: [own(on(20), OPEN, { visibility: null, locationHidden: true })],
      deletes: [],
    })
  })

  it('no longer looks for neighbours of an original that stands off the rule', () => {
    const rows = [row(on(13)), row(on(19)), row(on(20), PUBLIC)]

    expect(loosen(weekly([WE]), [choice()], rows)).toEqual({
      updates: [choice({ onRule: false })],
      inserts: [own(on(13), OPEN)],
      deletes: [],
    })
  })

  it('gives a neighbour its own choice when the original opens', () => {
    const one = choice({ heldDates: [entry(on(20))] })

    expect(loosen(weekly([TU, WE]), [one], [row(on(19), PUBLIC), row(on(20))])).toEqual({
      updates: [],
      inserts: [own(on(20), OPEN)],
      deletes: ['c1'],
    })
  })

  it('records the other session of the original’s date as chosen itself', () => {
    const one = choice({ originalStartAt: on(18, 9, TOKYO), timeZone: TOKYO })

    expect(
      loosen(daily(20, NEW_YORK), [one], [row(on(17, 20), PUBLIC), row(on(18, 20))]).inserts,
    ).toEqual([own(on(18, 20), null)])
  })

  it('opens several sessions at once, each its own parts', () => {
    const one = choice({ locationHidden: true, heldDates: [entry(on(13)), entry(on(20))] })
    const rows = [row(on(13), PUBLIC), row(on(20), { locationVisible: true })]

    expect(loosen(weekly([WE]), [one], rows)).toEqual({
      updates: [],
      inserts: [own(on(13), OPEN, { visibility: null, locationHidden: true }), own(on(20), OPEN)],
      deletes: ['c1'],
    })
    expect(
      loosen(
        weekly([WE]),
        [one],
        rows.map((each) => row(each.startAt, PUBLIC)),
      ),
    ).toEqual({
      ...NONE,
      updates: [{ ...one, visibility: null }],
    })
  })

  it('writes a moved session by its original place, and one off the rule as such', () => {
    const moved = row(on(13), undefined, { startAt: on(15), seriesSlot: 1, onRule: false })
    const slots = [{ slot: 1, startMinutes: 15 * HOUR, durationMin: 60 }]
    const one = choice({ seriesSlot: 4 })

    expect(loosen({ ...weekly([WE]), slots }, [one], [moved, row(on(20), PUBLIC)]).inserts).toEqual(
      [own(on(13), OPEN, { seriesSlot: 1, onRule: false })],
    )
  })

  it('joins a choice already made on the other session', () => {
    const choices = [
      choice(),
      choice({ id: 'c2', originalStartAt: on(20), visibility: null, locationHidden: true }),
    ]

    expect(loosen(weekly([WE]), choices, [row(on(13), PUBLIC), row(on(20))])).toEqual({
      updates: [{ ...choices[1], visibility: 'private' }],
      inserts: [],
      deletes: ['c1'],
    })
    const same = { ...choices[1]!, visibility: 'private' as const }
    expect(loosen(weekly([WE]), [choice(), same], [row(on(13), PUBLIC), row(on(20))])).toEqual({
      ...NONE,
      deletes: ['c1'],
    })
  })

  it('writes one choice for a session two of them held', () => {
    const choices = [
      choice({
        visibility: 'busy',
        heldDates: [entry(on(20), { ...OPEN, visibility: 'friends' })],
      }),
      choice({ id: 'c2', originalStartAt: on(18), heldDates: [entry(on(20), HIDDEN_BASE)] }),
    ]

    expect(loosen(weekly([WE]), choices, [row(on(13), PUBLIC), row(on(20))])).toEqual({
      updates: [],
      inserts: [own(on(20), { ...HIDDEN_BASE, visibility: 'friends' })],
      deletes: ['c1', 'c2'],
    })
  })

  it('counts it as chosen itself when one of the two found it by its date', () => {
    const choices = [
      choice({ originalStartAt: on(18, 9, TOKYO), timeZone: TOKYO }),
      choice({
        id: 'c2',
        onRule: false,
        originalStartAt: on(17, 8),
        heldDates: [entry(on(18, 20))],
      }),
    ]
    const rows = [row(on(17, 20), PUBLIC), row(on(18, 20))]

    expect(loosen(daily(20, NEW_YORK), choices, rows).inserts).toEqual([own(on(18, 20), null)])
    expect(loosen(daily(20, NEW_YORK), choices.toReversed(), rows).inserts).toEqual([
      own(on(18, 20), null),
    ])
  })

  it('leaves the other neighbour held alone, and no wider after the next weekday change', () => {
    const one = choice({ heldDates: [entry(on(13)), entry(on(20))] })
    const { inserts } = loosen(weekly([WE]), [one], [row(on(13)), row(on(20), PUBLIC)])
    const left = { ...inserts[0]!, id: 'c2' }
    const rows = [
      stored(on(13), { ...OPEN, visibility: 'private' }),
      ...[20, 27].map((day) => stored(on(day))),
    ]

    const counted = contributions({ rule: weekly([WE]), choices: [left], rows, seriesLevel: OPEN })

    expect(counted.map(({ level }) => level)).toEqual([OPEN, OPEN, OPEN])
    expect(starts(weekly([TH]), left)).toEqual([on(7), on(14)])
  })

  it('writes the series’ zone, or UTC, on a new choice', () => {
    const one = choice({ originalStartAt: on(19, 9, UTC), timeZone: UTC })
    const rows = [row(on(13, 9, UTC), PUBLIC), row(on(20, 9, UTC))]

    expect(loosen(weekly([WE], 9, null), [one], rows).inserts).toEqual([
      {
        ...own(on(20, 9, UTC), OPEN),
        timeZone: UTC,
        heldDates: [entry(on(20, 9, UTC), OPEN, UTC)],
      },
    ])
  })
})

describe('originalSlot', () => {
  const at = { startAt: on(21), movedFromAt: null, linkOriginalStartAt: null, extraDate: false }

  it('is the link’s, else where the row was moved from, else its start', () => {
    const moved = { ...at, movedFromAt: on(20) }

    expect(originalSlot(weekly([TU]), { ...moved, linkOriginalStartAt: on(19) })).toEqual({
      originalStartAt: on(19),
      onRule: true,
    })
    expect(originalSlot(weekly([TU]), moved)).toEqual({ originalStartAt: on(20), onRule: true })
    expect(originalSlot(weekly([TU]), at)).toEqual({ originalStartAt: on(21), onRule: true })
  })

  it('is off the rule for an extra date the rule has no session at', () => {
    const extra = { ...at, extraDate: true }

    expect(originalSlot(weekly([TU]), { ...extra, linkOriginalStartAt: on(20) }).onRule).toBe(false)
    expect(originalSlot(weekly([TU]), { ...extra, linkOriginalStartAt: on(19) }).onRule).toBe(true)
  })
})
