import { describe, expect, it } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { DayVariant, SeriesSlot } from '@/lib/schemas/series-variants'
import { seriesActionsRow } from '../../../tests/mocks/events-table-fixtures'
import {
  typedOverBlocks,
  typedOverClocks,
  typedOverSeries,
  typedOverTimes,
  typedOverVariants,
} from './series-draft'

const note = (id: string, text: string, shared = false): DetailBlock => ({
  id,
  kind: 'note',
  text,
  shared,
})

describe('typedOverBlocks', () => {
  const seeded = [note('a', 'A', true), note('b', 'B')]

  it('takes a block the person left alone as stored now, and keeps the ones added', () => {
    const typed = [seeded[0]!, note('b', 'Mine'), note('c', 'New')]
    const latest = [note('a', 'A2'), seeded[1]!, note('d', 'Theirs')]

    expect(typedOverBlocks({ seeded, typed, latest })).toEqual([
      note('a', 'A2'),
      note('b', 'Mine'),
      note('c', 'New'),
      note('d', 'Theirs'),
    ])
  })

  it('drops what either side removed', () => {
    expect(typedOverBlocks({ seeded, typed: [seeded[1]!], latest: seeded })).toEqual([seeded[1]])
    expect(typedOverBlocks({ seeded, typed: seeded, latest: [seeded[0]!] })).toEqual([seeded[0]])
  })

  it('never shares a block the person did not share themselves', () => {
    const typed = [note('a', 'Mine', true), note('b', 'B', true)]

    expect(typedOverBlocks({ seeded, typed, latest: [note('a', 'A'), seeded[1]!] })).toEqual([
      note('a', 'Mine', false),
      note('b', 'B', true),
    ])
    expect(typedOverBlocks({ seeded, typed, latest: [seeded[1]!] })).toEqual([
      note('a', 'Mine', false),
      note('b', 'B', true),
    ])
  })

  it('keeps sharing a typed change that turns it off', () => {
    const typed = [note('a', 'A', false), seeded[1]!]

    expect(typedOverBlocks({ seeded, typed, latest: seeded })).toEqual([
      note('a', 'A', false),
      seeded[1],
    ])
  })
})

describe('typedOverTimes', () => {
  const at = (slot: number, startMinutes: number): SeriesSlot => ({
    slot,
    startMinutes,
    durationMin: 30,
  })

  it('merges one time at a time, in number order', () => {
    const seeded = [at(1, 600), at(2, 700)]
    const merged = typedOverTimes({
      seeded,
      typed: [at(1, 610), seeded[1]!],
      latest: [seeded[0]!, at(2, 720)],
    })

    expect(merged.times).toEqual([at(1, 610), at(2, 720)])
  })

  it('gives a new typed time the next number when its own was taken elsewhere', () => {
    const merged = typedOverTimes({ seeded: [], typed: [at(1, 600)], latest: [at(1, 1080)] })

    expect(merged.times).toEqual([at(1, 1080), at(2, 600)])
    expect(merged.renumbered.get(1)).toBe(2)
  })

  it('reads a stored time whatever order its fields are in', () => {
    const seeded = [{ slot: 1, startMinutes: 600, durationMin: 30 }]
    const typed = [{ durationMin: 30, startMinutes: 600, slot: 1 }]
    const latest = [at(1, 900)]

    expect(typedOverTimes({ seeded, typed, latest }).times).toEqual(latest)
  })
})

describe('typedOverVariants', () => {
  const MON = 1
  const TUE = 2
  const NO_BLOCKS = { seeded: [], latest: [] }

  it('merges one weekday at a time, following a renumbered time', () => {
    const seeded: DayVariant[] = [{ weekday: MON, title: 'Legs' }]
    const typed: DayVariant[] = [...seeded, { weekday: TUE, slot: 1, title: 'Mine' }]
    const latest: DayVariant[] = [
      { weekday: MON, title: 'Arms' },
      { weekday: TUE, slot: 1, title: 'Theirs' },
    ]

    expect(typedOverVariants({ seeded, typed, latest }, new Map([[1, 2]]), NO_BLOCKS)).toEqual([
      { weekday: MON, title: 'Arms' },
      { weekday: TUE, slot: 1, title: 'Theirs' },
      { weekday: TUE, slot: 2, title: 'Mine' },
    ])
  })

  it('keeps a day’s own block hidden when the person did not share it', () => {
    const seeded: DayVariant[] = [{ weekday: MON, details: [note('a', 'A', true)] }]
    const typed: DayVariant[] = [{ weekday: MON, details: [note('a', 'Mine', true)] }]
    const latest: DayVariant[] = [{ weekday: MON, details: [note('a', 'A')] }]

    expect(typedOverVariants({ seeded, typed, latest }, new Map(), NO_BLOCKS)).toEqual([
      { weekday: MON, details: [note('a', 'Mine', false)] },
    ])
  })

  it('reads a day without its own blocks as having the series’ ones', () => {
    const series = { seeded: [note('a', 'A', true)], latest: [note('a', 'A')] }
    const seeded: DayVariant[] = [{ weekday: MON, title: 'Legs' }]
    const typed: DayVariant[] = [
      { weekday: MON, title: 'Legs', details: [note('a', 'Mine', true)] },
    ]

    expect(typedOverVariants({ seeded, typed, latest: seeded }, new Map(), series)).toEqual([
      { weekday: MON, title: 'Legs', details: [note('a', 'Mine', false)] },
    ])
  })
})

describe('typedOverClocks', () => {
  const clock = (startMinutes: number, durationMin: number) => ({ startMinutes, durationMin })
  const seeded = clock(420, 30)

  it.each([
    ['the start, over the end stored now', clock(360, 90), clock(420, 45), clock(360, 105)],
    ['the end, over the start stored now', clock(420, 330), clock(600, 30), clock(600, 150)],
    ['both, as typed', clock(480, 60), clock(600, 45), clock(480, 60)],
    ['neither, as stored', seeded, clock(600, 45), clock(600, 45)],
    [
      'an end before the stored start, keeping the typed length',
      clock(420, 90),
      clock(600, 30),
      clock(600, 90),
    ],
    [
      'the stored time, where the typed length would run into the next day',
      clock(420, 150),
      clock(1380, 30),
      clock(1380, 30),
    ],
  ])('takes %s', (_name, typed, latest, expected) => {
    expect(typedOverClocks({ seeded, typed, latest })).toEqual(expected)
  })
})

describe('typedOverSeries', () => {
  const seeded = seriesActionsRow()
  const latest = seriesActionsRow({ title: 'Theirs', startMinutes: 600, location: 'Track' })

  it('reads as stored when the person changed nothing', () => {
    expect(typedOverSeries({ seeded, latest, typed: { fields: {} } })).toEqual(latest)
  })

  it('puts each typed part over the latest row', () => {
    const until = new Date(Date.UTC(2027, 2, 1, 23))
    const typed = typedOverSeries({
      seeded,
      latest,
      typed: {
        fields: { title: 'Mine' },
        repeat: { freq: 'weekly', weekdays: [2] },
        clocks: { startMinutes: 420, durationMin: 60 },
        until,
        details: [note('a', 'A')],
        slots: [{ slot: 1, startMinutes: 600, durationMin: 30 }],
        dayVariants: [{ weekday: 2, title: 'Legs' }],
      },
    })

    expect(typed).toEqual({
      ...latest,
      title: 'Mine',
      weekdays: [2],
      startMinutes: 600,
      durationMin: 60,
      until: until.toISOString(),
      details: [note('a', 'A')],
      slots: [{ slot: 1, startMinutes: 600, durationMin: 30 }],
      dayVariants: [{ weekday: 2, title: 'Legs' }],
    })
  })

  it('takes a typed monthly or yearly rule whole, and an end taken away', () => {
    const ending = seriesActionsRow({ until: new Date(Date.UTC(2027, 2, 1)).toISOString() })

    expect(
      typedOverSeries({
        seeded: ending,
        latest: ending,
        typed: { fields: {}, repeat: { freq: 'monthly', dayOfMonth: 5 }, until: null },
      }),
    ).toEqual({ ...ending, freq: 'monthly', weekdays: null, dayOfMonth: 5, until: null })
    expect(
      typedOverSeries({
        seeded,
        latest: seeded,
        typed: { fields: {}, repeat: { freq: 'yearly', month: 3, dayOfMonth: 5 } },
      }),
    ).toMatchObject({ freq: 'yearly', month: 3, dayOfMonth: 5, nthOrdinal: null })
    expect(
      typedOverSeries({
        seeded,
        latest: seeded,
        typed: { fields: {}, repeat: { freq: 'monthly', nthOrdinal: 2, nthWeekday: 1 } },
      }),
    ).toMatchObject({ freq: 'monthly', nthOrdinal: 2, nthWeekday: 1, dayOfMonth: null })
  })
})
