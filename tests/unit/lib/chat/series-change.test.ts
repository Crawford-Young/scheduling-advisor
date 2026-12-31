import { describe, expect, it } from 'vitest'
import {
  MAX_SERIES_CHANGES,
  SERIES_LEFT_OUT_NOTES,
  hasConfirmedSeriesChange,
  holdsSeriesChange,
  leftOutConfirmedSeries,
  parseSeriesChangeProposal,
  seriesChangeCard,
  seriesChangeForModel,
  seriesChangeInputSchema,
  seriesChangeSummary,
  seriesConfirmListSchema,
  weekSeriesEntry,
  type SeriesChangeRow,
  type SeriesChangeRequest,
} from '@/lib/chat/series-change'
import { confirmedLine } from '@/lib/chat/card-signal'

// Cy changes a whole series by card. This module is the pure half: what a call
// may ask, the card it draws or why it draws none, what Confirm sends back.

const SERIES_ID = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f'
const NOW = new Date('2031-06-02T08:00:00Z')
const FACTS = { timeZone: 'Europe/Berlin', now: NOW, retry: false, kept: 0, imported: false }

function row(extra: Partial<SeriesChangeRow> = {}): SeriesChangeRow {
  return {
    title: 'Kite practice',
    freq: 'weekly',
    weekdays: [1, 3],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 420,
    durationMin: 60,
    timeZone: 'Europe/Berlin',
    tracked: false,
    weeklyTarget: null,
    fixed: false,
    slots: [],
    dayVariants: [],
    mergedIntoId: null,
    ...extra,
  }
}

function card(
  change: Partial<SeriesChangeRequest>,
  stored: Partial<SeriesChangeRow> = {},
  facts: Partial<typeof FACTS> = {},
): ReturnType<typeof seriesChangeCard> {
  const series = row(stored)
  const request = { ref: 's1', expectedTitle: series.title, ...change }
  return seriesChangeCard(series, request, { ...FACTS, ...facts })
}

function notesOf(...args: Parameters<typeof card>): readonly string[] {
  const drawn = card(...args)
  if (typeof drawn === 'string') throw new Error(drawn)
  return drawn.notes
}

describe('seriesChangeInputSchema', () => {
  const change = { ref: 's1', expectedTitle: 'Kite practice' }

  it('takes every field, trimming the new title', () => {
    const input = {
      changes: [
        {
          ...change,
          title: ' Kites ',
          start: '06:30',
          minutes: 45,
          weekdays: ['Mon', 'Wed'],
          habit: { on: true, weeklyTarget: 2 },
        },
      ],
    }
    expect(seriesChangeInputSchema.parse(input).changes[0]).toMatchObject({
      title: 'Kites',
      start: '06:30',
    })
  })

  it.each([
    ['no change', []],
    [
      'more than the cap',
      Array.from({ length: MAX_SERIES_CHANGES + 1 }, (_, n) => ({ ...change, ref: `s${n}` })),
    ],
    ['one series twice', [change, change]],
    ['a time past the day', [{ ...change, start: '24:00' }]],
    ['a time that is none', [{ ...change, start: '7am' }]],
    ['no length', [{ ...change, minutes: 0 }]],
    ['a length over a day', [{ ...change, minutes: 1441 }]],
    ['no weekday', [{ ...change, weekdays: [] }]],
    ['an unknown weekday', [{ ...change, weekdays: ['Monday'] }]],
    ['a blank title', [{ ...change, title: '  ' }]],
    ['a target of none', [{ ...change, habit: { on: true, weeklyTarget: 0 } }]],
  ])('refuses %s', (_name, changes) => {
    expect(seriesChangeInputSchema.safeParse({ changes }).success).toBe(false)
  })
})

describe('seriesChangeCard', () => {
  it('names each change from what is stored to what is asked', () => {
    expect(
      card({ title: 'Kites', start: '06:30', minutes: 45, weekdays: ['Fri', 'Mon', 'Mon'] }),
    ).toEqual({
      title: 'Kite practice',
      lines: [
        'Title: Kite practice → Kites',
        'Start: 07:00 → 06:30',
        'Length: 60 → 45 min',
        'Days: Mon, Wed → Mon, Fri',
      ],
      notes: ['Applies to upcoming sessions.'],
      changes: { title: 'Kites', startMinutes: 390, durationMin: 45, weekdays: [1, 5] },
    })
  })

  it('leaves out of the card what the series already has', () => {
    expect(card({ title: 'Kite practice', start: '07:00', minutes: 30 })).toMatchObject({
      lines: ['Length: 60 → 30 min'],
      changes: { durationMin: 30 },
    })
  })

  it('is unchanged when all of it is already so, or nothing is asked', () => {
    expect(card({})).toBe('unchanged')
    expect(card({ start: '07:00', minutes: 60, weekdays: ['Wed', 'Mon'] })).toBe('unchanged')
    expect(card({ habit: { on: false, weeklyTarget: 3 } })).toBe('unchanged')
    expect(card({ habit: { on: true } }, { tracked: true, weeklyTarget: 2 })).toBe('unchanged')
  })

  it('matches the title by case and spaces, and takes the new title as the series already has it', () => {
    expect(card({ expectedTitle: ' kite  PRACTICE ', start: '06:30' })).toMatchObject({
      changes: { startMinutes: 390 },
    })
    expect(card({ expectedTitle: 'Old name', start: '06:30' })).toBe('mismatch')
    expect(card({ expectedTitle: 'Old name', title: 'Kite practice' })).toBe('unchanged')
    expect(card({ expectedTitle: 'Old name', title: 'KITE practice' })).toMatchObject({
      changes: { title: 'KITE practice' },
    })
  })

  it('takes the new title for the old one beside another change only on a Retry', () => {
    const change = { expectedTitle: 'Old name', title: 'Kite practice', start: '06:30' }
    expect(card(change)).toBe('mismatch')
    expect(card(change, { fixed: true })).toBe('mismatch')
    expect(card({ ...change, title: 'KITE practice' })).toBe('mismatch')
    expect(card(change, {}, { retry: true })).toMatchObject({
      lines: ['Start: 07:00 → 06:30'],
      changes: { startMinutes: 390 },
    })
    expect(card({ ...change, start: '07:00' })).toBe('unchanged')
  })

  it('leaves out every change of a fixed series, and a series merged into another', () => {
    expect(card({ title: 'Kites' }, { fixed: true })).toBe('fixed')
    expect(card({ habit: { on: true } }, { fixed: true })).toBe('fixed')
    expect(card({ start: '06:30' }, { mergedIntoId: 'other' })).toBe('merged')
  })

  describe('weekdays', () => {
    it('makes a daily series weekly', () => {
      expect(card({ weekdays: ['Mon'] }, { freq: 'daily', weekdays: null })).toMatchObject({
        lines: ['Days: Every day → Mon'],
        changes: { freq: 'weekly', weekdays: [1] },
      })
    })

    it('reads all seven days as every day, and as no change of a daily series', () => {
      const all = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
      expect(card({ weekdays: [...all] })).toMatchObject({
        lines: ['Days: Mon, Wed → Every day'],
        changes: { weekdays: [0, 1, 2, 3, 4, 5, 6] },
      })
      expect(card({ weekdays: [...all] }, { freq: 'daily', weekdays: null })).toBe('unchanged')
    })

    it('names a run of days as a range', () => {
      expect(card({ weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] })).toMatchObject({
        lines: ['Days: Mon, Wed → Mon–Fri'],
      })
    })

    it.each(['monthly', 'yearly'] as const)('leaves out a %s series', (freq) => {
      expect(card({ weekdays: ['Mon'], start: '06:30' }, { freq, weekdays: null })).toBe('weekdays')
      expect(card({ start: '06:30' }, { freq, weekdays: null })).toMatchObject({
        changes: { startMinutes: 390 },
      })
    })
  })

  describe('several times a day', () => {
    const slots = [{ slot: 1, startMinutes: 1080, durationMin: 30 }]

    it('leaves out a start another time of a day has', () => {
      expect(card({ start: '18:00' }, { slots })).toBe('clash')
    })

    it('reads the clash on the days the change leaves', () => {
      const wednesdays = [{ slot: 1, startMinutes: 1080, durationMin: 30, weekdays: [3] }] as const
      const stored = { slots: wednesdays.map((slot) => ({ ...slot, weekdays: [3] as [number] })) }
      expect(card({ start: '18:00' }, stored)).toBe('clash')
      expect(notesOf({ start: '18:00', weekdays: ['Mon'] }, stored)).toEqual([
        'Applies to upcoming sessions.',
        'The 18:00 extra time ran only on Wed, so it goes.',
      ])
    })

    it('says the extra times and the days with their own time stay', () => {
      const dayVariants = [
        { weekday: 1, startMinutes: 500 },
        { weekday: 1, slot: 1, startMinutes: 1100 },
        { weekday: 3, durationMin: 20 },
      ]
      expect(card({ start: '06:30' }, { slots, dayVariants })).toMatchObject({
        notes: [
          'Applies to upcoming sessions.',
          'Mon keeps its own start.',
          'The extra times stay as they are.',
        ],
      })
      expect(card({ minutes: 45 }, { dayVariants })).toMatchObject({
        notes: ['Applies to upcoming sessions.', 'Wed keeps its own length.'],
      })
      expect(card({ start: '06:30', minutes: 45 }, { dayVariants })).toMatchObject({
        notes: ['Applies to upcoming sessions.', 'Mon, Wed keep their own start or length.'],
      })
      expect(notesOf({ start: '06:30', weekdays: ['Wed'] }, { slots, dayVariants })).toEqual([
        'Applies to upcoming sessions.',
        "Mon's own time goes.",
        'The extra times stay as they are.',
      ])
      expect(card({ title: 'Kites' }, { slots, dayVariants })).toMatchObject({
        notes: ['Applies to upcoming sessions.'],
      })
    })

    it('says own titles stay on a rename', () => {
      const note = 'Days or times with their own title keep it.'
      expect(
        card({ title: 'Kites' }, { dayVariants: [{ weekday: 1, title: 'Loops' }] }),
      ).toMatchObject({ notes: ['Applies to upcoming sessions.', note] })
      expect(
        card({ title: 'Kites' }, { slots: [{ ...slots[0]!, title: 'Evening kites' }] }),
      ).toMatchObject({ notes: ['Applies to upcoming sessions.', note] })
    })
  })

  describe('a day it leaves', () => {
    const UPCOMING = 'Applies to upcoming sessions.'
    const plan = [{ id: 'n', kind: 'note' as const, text: 'Bring wax', shared: false }]

    it('names the day and what of its own goes, also when another day takes its place', () => {
      const wed = { weekday: 3, startMinutes: 1140, title: 'Loops', details: plan }
      const notes = [UPCOMING, "Wed's own time, title and plan go."]
      expect(notesOf({ weekdays: ['Mon'] }, { dayVariants: [wed] })).toEqual(notes)
      expect(notesOf({ weekdays: ['Mon', 'Thu'] }, { dayVariants: [wed] })).toEqual(notes)
      expect(notesOf({ weekdays: ['Wed', 'Thu'] }, { dayVariants: [wed] })).toEqual([UPCOMING])
    })

    it('counts the values of every time of the day once, and no empty one', () => {
      const dayVariants = [
        { weekday: 1, details: [], description: null },
        { weekday: 3, durationMin: 20, description: 'By the pier' },
        { weekday: 3, slot: 1, durationMin: 30 },
      ]
      const slots = [{ slot: 1, startMinutes: 1080, durationMin: 45 }]
      expect(notesOf({ weekdays: ['Thu'] }, { slots, dayVariants })).toEqual([
        UPCOMING,
        "Wed's own length and description go.",
      ])
    })

    it('says nothing of an extra time that already ran on no day', () => {
      const slots = [{ slot: 1, startMinutes: 1140, durationMin: 30, weekdays: [5] as [number] }]
      expect(notesOf({ weekdays: ['Thu'] }, { weekdays: [1, 3], slots })).toEqual([UPCOMING])
    })

    it('names an extra time that ran on no other day, at the time it ran', () => {
      const slot = { startMinutes: 1140, durationMin: 30 }
      const slots = [
        { ...slot, slot: 1, weekdays: [3] as [number] },
        { ...slot, slot: 2, startMinutes: 1200, weekdays: [3, 4] as [number, number] },
        { ...slot, slot: 3, startMinutes: 1260 },
      ]
      const stored = { weekdays: [1, 3, 4], slots }
      expect(notesOf({ weekdays: ['Mon', 'Thu'] }, stored)).toEqual([
        UPCOMING,
        'The 19:00 extra time ran only on Wed, so it goes.',
      ])
      expect(notesOf({ weekdays: ['Mon'], minutes: 45 }, stored)).toEqual([
        UPCOMING,
        'The 19:00 extra time ran only on Wed, so it goes.',
        'The 20:00 extra time ran only on Wed and Thu, so it goes.',
        'The other extra times stay as they are.',
      ])
      const dayVariants = [{ weekday: 3, slot: 1, startMinutes: 1170 }]
      expect(notesOf({ weekdays: ['Mon', 'Thu'] }, { ...stored, dayVariants })).toEqual([
        UPCOMING,
        "Wed's own time goes.",
        'The 19:30 extra time ran only on Wed, so it goes.',
      ])
    })
  })

  describe('what the save leaves as it is', () => {
    it.each<[string, Partial<SeriesChangeRequest>]>([
      ['start', { start: '06:30' }],
      ['length', { minutes: 45 }],
      ['days', { weekdays: ['Mon'] }],
    ])('counts the kept sessions when the %s changes, as the Events form does', (_name, change) => {
      expect(notesOf(change, {}, { kept: 1 })).toContain('1 occurrence is kept.')
      expect(notesOf(change, {}, { kept: 3 })).toContain('3 occurrences are kept.')
      expect(notesOf(change)).toEqual(['Applies to upcoming sessions.'])
    })

    it('counts none for a new title or a habit, which rebuild no session', () => {
      expect(notesOf({ title: 'Kites' }, {}, { kept: 2 })).toEqual([
        'Applies to upcoming sessions.',
      ])
      expect(notesOf({ habit: { on: true } }, {}, { kept: 2 })).not.toContain(
        '2 occurrences are kept.',
      )
    })
  })

  describe('a series imported from Google', () => {
    const note =
      'Imported from Google Calendar. A change to it there replaces the title, time and days here.'

    it.each<[string, Partial<SeriesChangeRequest>]>([
      ['title', { title: 'Kites' }],
      ['start', { start: '06:30' }],
      ['days', { weekdays: ['Mon'] }],
    ])('says Google may replace a new %s', (_name, change) => {
      expect(notesOf(change, {}, { imported: true })).toContain(note)
    })

    it('says nothing of it for a habit, which Google does not hold', () => {
      expect(notesOf({ habit: { on: true } }, {}, { imported: true })).not.toContain(note)
    })
  })

  describe('habit', () => {
    it('says turning it on or off reaches past sessions, a new target not', () => {
      const note = 'The habit change also reaches past sessions not marked done.'
      const on = { tracked: true, weeklyTarget: 2 }
      expect(notesOf({ habit: { on: false } }, on)).toEqual(['Applies to upcoming sessions.', note])
      expect(notesOf({ habit: { on: true } })).toContain(note)
      expect(notesOf({ habit: { on: true, weeklyTarget: 1 } }, on)).not.toContain(note)
    })

    it('leaves the target of a habit alone when none is named', () => {
      const on = { habit: { on: true } }
      expect(card(on, { tracked: true, weeklyTarget: 5 })).toBe('unchanged')
      expect(card(on, { tracked: true, weeklyTarget: null })).toBe('unchanged')
      expect(card({ ...on, weekdays: ['Mon'] }, { tracked: true, weeklyTarget: 2 })).toMatchObject({
        changes: { weekdays: [1] },
        notes: expect.arrayContaining([
          'The weekly target stays 2, above the 1 it now has a week.',
        ]),
      })
    })

    it('turns on with the sessions a week as its target', () => {
      expect(card({ habit: { on: true } })).toMatchObject({
        lines: ['Habit: off → on, 2 a week'],
        changes: { tracked: true, weeklyTarget: 2 },
      })
      expect(card({ habit: { on: true }, weekdays: ['Mon', 'Tue', 'Wed'] })).toMatchObject({
        changes: { tracked: true, weeklyTarget: 3 },
      })
      expect(card({ habit: { on: true } }, { freq: 'daily', weekdays: null })).toMatchObject({
        changes: { tracked: true, weeklyTarget: 7 },
      })
    })

    it('keeps the stored target, but never above the sessions a week', () => {
      expect(card({ habit: { on: true } }, { weeklyTarget: 1 })).toMatchObject({
        lines: ['Habit: off → on, 1 a week'],
        changes: { tracked: true },
      })
      expect(card({ habit: { on: true } }, { weeklyTarget: 5 })).toMatchObject({
        changes: { tracked: true, weeklyTarget: 2 },
      })
    })

    it('takes a target up to the sessions a week, extra times counted', () => {
      const habit = { on: true, weeklyTarget: 4 }
      expect(card({ habit })).toBe('target')
      const slots = [{ slot: 1, startMinutes: 1080, durationMin: 30 }]
      expect(card({ habit }, { slots })).toMatchObject({ changes: { weeklyTarget: 4 } })
      expect(
        card({ habit: { on: true, weeklyTarget: 1 } }, { tracked: true, weeklyTarget: 2 }),
      ).toMatchObject({
        lines: ['Habit: on, 2 a week → on, 1 a week'],
        changes: { weeklyTarget: 1 },
      })
    })

    it('has no weekly target on a monthly or yearly series', () => {
      const monthly = { freq: 'monthly', weekdays: null } as const
      expect(card({ habit: { on: true } }, monthly)).toEqual(
        expect.objectContaining({ lines: ['Habit: off → on'], changes: { tracked: true } }),
      )
      expect(card({ habit: { on: true, weeklyTarget: 1 } }, monthly)).toBe('no_target')
    })

    it('turns off, leaving the target stored', () => {
      expect(card({ habit: { on: false } }, { tracked: true, weeklyTarget: 2 })).toMatchObject({
        lines: ['Habit: on, 2 a week → off'],
        changes: { tracked: false },
      })
    })

    it('says a habit whose days no longer reach its target keeps the target', () => {
      expect(card({ weekdays: ['Mon'] }, { tracked: true, weeklyTarget: 2 })).toMatchObject({
        notes: [
          'Applies to upcoming sessions.',
          'The weekly target stays 2, above the 1 it now has a week.',
        ],
      })
    })
  })

  it("names the series' zone when it differs from the viewer's", () => {
    expect(card({ start: '06:30' }, { timeZone: 'America/Los_Angeles' })).toMatchObject({
      notes: ['Applies to upcoming sessions.', 'Its times are in Los Angeles time.'],
      zone: 'Los Angeles time',
    })
  })
})

describe('holdsSeriesChange', () => {
  it('is true only when every changed field is stored', () => {
    expect(holdsSeriesChange(row(), { startMinutes: 420, weekdays: [1, 3], freq: 'weekly' })).toBe(
      true,
    )
    expect(holdsSeriesChange(row(), { startMinutes: 420, tracked: true })).toBe(false)
    expect(holdsSeriesChange(row(), { weekdays: [1] })).toBe(false)
    expect(holdsSeriesChange(row({ weekdays: null }), { weekdays: [1] })).toBe(false)
  })
})

describe('the confirmed lines a Retry reads', () => {
  const drawn = (
    change: Partial<SeriesChangeRequest>,
    stored: Partial<SeriesChangeRow> = {},
  ): { title: string; lines: readonly string[] } => {
    const made = card(change, stored)
    if (typeof made === 'string') throw new Error(made)
    return made
  }
  const summaryOf = (line: string): string => line.slice('[CONFIRMED] '.length)

  it('puts the title and every change on one line', () => {
    expect(seriesChangeSummary({ title: 'Kite\npractice', lines: ['Start: 07:00 → 06:30'] })).toBe(
      'Change series Kite practice · Start: 07:00 → 06:30',
    )
  })

  it('finds a field a confirmed card brought to where it is now', () => {
    const first = seriesChangeSummary(drawn({ start: '06:00', minutes: 45 }))
    const again = drawn({ start: '05:00' }, { startMinutes: 360 })
    expect(hasConfirmedSeriesChange(again, [first])).toBe(true)
    expect(hasConfirmedSeriesChange(drawn({ start: '05:00' }), [first])).toBe(false)
    expect(hasConfirmedSeriesChange(drawn({ weekdays: ['Fri'] }), [first])).toBe(false)
    expect(hasConfirmedSeriesChange({ ...again, title: 'Other' }, [first])).toBe(false)
    expect(hasConfirmedSeriesChange(again, [])).toBe(false)
  })

  it('knows the series by the title a confirmed card gave it', () => {
    const first = seriesChangeSummary(drawn({ title: 'Kites', start: '06:00' }))
    const again = drawn({ start: '05:00' }, { title: 'Kites', startMinutes: 360 })
    expect(hasConfirmedSeriesChange(again, [first])).toBe(true)
  })

  it('counts a clipped line that no longer shows the field', () => {
    const title = 'K'.repeat(200)
    const long = drawn({ title: 'L'.repeat(200), start: '06:00' }, { title })
    const clipped = summaryOf(confirmedLine(seriesChangeSummary(long)))
    expect(hasConfirmedSeriesChange(drawn({ start: '05:00' }, { title }), [clipped])).toBe(true)
  })
})

describe('seriesChangeForModel', () => {
  it('tells the count, what was left out by ref and the zones, never an id', () => {
    const output = {
      cards: [{ seriesId: SERIES_ID, version: 'v' }],
      notes: ['x'],
      leftOut: { s2: 'Series not found.' },
      zones: { s1: 'Los Angeles time' },
    }
    expect(seriesChangeForModel(output)).toEqual({
      proposed: 1,
      leftOut: { s2: 'Series not found.' },
      zones: { s1: 'Los Angeles time' },
    })
  })

  it('leaves out what is empty, and passes an error through', () => {
    expect(seriesChangeForModel({ cards: [{}], notes: [], leftOut: {}, zones: {} })).toEqual({
      proposed: 1,
    })
    expect(seriesChangeForModel({ error: 'No card drawn.' })).toEqual({ error: 'No card drawn.' })
  })
})

describe('seriesConfirmListSchema', () => {
  const item = { seriesId: SERIES_ID, version: 'a'.repeat(64), changes: { startMinutes: 390 } }

  it('takes a card, with the sessions whose edited plan may go', () => {
    const agreed = { ...item, replaceEditedPlans: [SERIES_ID] }
    expect(seriesConfirmListSchema.parse([item, agreed])).toEqual([item, agreed])
  })

  it.each([
    ['no list', item],
    ['an empty list', []],
    ['more than the cap', Array.from({ length: MAX_SERIES_CHANGES + 1 }, () => item)],
    ['no change', [{ ...item, changes: {} }]],
    ['a field no card changes', [{ ...item, changes: { fixed: false } }]],
    ['another key', [{ ...item, upcomingSharing: 'share' }]],
    ['a series that is no id', [{ ...item, seriesId: 's1' }]],
    ['a yes to every plan', [{ ...item, replaceEditedPlans: true }]],
  ])('refuses %s', (_name, list) => {
    expect(seriesConfirmListSchema.safeParse(list).success).toBe(false)
  })
})

describe('weekSeriesEntry', () => {
  it('lists a series by its ref, pattern and times', () => {
    expect(weekSeriesEntry('s1', row())).toEqual({
      ref: 's1',
      title: 'Kite practice',
      pattern: 'Mon, Wed',
      start: '07:00',
      minutes: 60,
      tracked: false,
    })
  })

  it('adds the target of a habit and the fixed mark', () => {
    expect(weekSeriesEntry('s1', row({ tracked: true, weeklyTarget: 2, fixed: true }))).toEqual(
      expect.objectContaining({ tracked: true, weeklyTarget: 2, fixed: true }),
    )
    expect(weekSeriesEntry('s1', row({ weeklyTarget: 2 }))).not.toHaveProperty('weeklyTarget')
  })
})

describe('parseSeriesChangeProposal', () => {
  const drawn = {
    seriesId: SERIES_ID,
    title: 'Kite practice',
    lines: ['Start: 07:00 → 06:30'],
    notes: ['Applies to upcoming sessions.'],
    changes: { startMinutes: 390 },
    version: 'a'.repeat(64),
  }
  const output = { cards: [drawn], notes: ['Choir: Nothing to change.'], leftOut: {}, zones: {} }

  it('reads the cards and the notes on what was left out', () => {
    expect(parseSeriesChangeProposal(output)).toEqual({ cards: [drawn], notes: output.notes })
  })

  it.each([
    ['a refusal', { error: 'No card drawn.' }],
    ['nothing', undefined],
    ['no card', { ...output, cards: [] }],
    ['no notes', { cards: [drawn] }],
    ['a series id that is none', { ...output, cards: [{ ...drawn, seriesId: 's1' }] }],
    ['a change of nothing', { ...output, cards: [{ ...drawn, changes: {} }] }],
    [
      'a field Confirm takes from no card',
      { ...output, cards: [{ ...drawn, changes: { fixed: false } }] },
    ],
    ['a card without a line', { ...output, cards: [{ ...drawn, lines: [] }] }],
  ])('is null for %s', (_name, value) => {
    expect(parseSeriesChangeProposal(value)).toBeNull()
  })
})

describe('leftOutConfirmedSeries', () => {
  it('is true only when a confirmed card already changed one of them', () => {
    const { confirmed, fixed } = SERIES_LEFT_OUT_NOTES
    expect(leftOutConfirmedSeries({ leftOut: { s1: fixed, s2: confirmed } })).toBe(true)
    expect(leftOutConfirmedSeries({ leftOut: { s1: fixed } })).toBe(false)
    expect(leftOutConfirmedSeries({ leftOut: { fixed: ['e1'] } })).toBe(false)
    expect(leftOutConfirmedSeries(undefined)).toBe(false)
  })
})
