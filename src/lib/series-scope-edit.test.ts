import { afterEach, describe, expect, it } from 'vitest'
import { seriesScopeEdit, type SeriesScopeRow } from './series-scope-edit'

// cybond-specs#26 part 2: an edit-dialog save on a series occurrence asks
// "This event / All in series" only when the save changes something, and the
// "All in series" call carries only what changed. Times are built with the
// local Date constructor so every case holds in any host time zone.

const local = (day: number, h: number, m: number, s = 0): string =>
  new Date(2026, 0, day, h, m, s).toISOString()

const ROW: SeriesScopeRow = {
  title: 'Run',
  start: local(6, 9, 0),
  end: local(6, 10, 0),
  allDay: false,
  color: null,
  location: 'Park',
  description: null,
  visibility: 'busy',
  locationVisible: true,
  descriptionVisible: false,
  fixed: false,
  remindMinutesBefore: null,
}

// The dialog's emit for an untouched save of ROW.
const UNTOUCHED = {
  title: 'Run',
  startAt: local(6, 9, 0),
  endAt: local(6, 10, 0),
  allDay: false,
  color: null,
  location: 'Park',
  description: null,
  visibility: 'busy' as const,
  locationVisible: true,
  descriptionVisible: false,
  fixed: false,
}

describe('seriesScopeEdit', () => {
  it('returns null for an untouched save', () => {
    expect(seriesScopeEdit(UNTOUCHED, ROW)).toBeNull()
  })

  it('treats an absent colour, location and description like a stored null', () => {
    const row: SeriesScopeRow = { ...ROW, location: null }
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, color: undefined, location: undefined, description: undefined },
        row,
      ),
    ).toBeNull()
    expect(seriesScopeEdit({ ...UNTOUCHED, location: null }, { ...ROW, location: undefined })).toBe(
      null,
    )
  })

  it('ignores the seconds the dialog drops from a stored time', () => {
    const row: SeriesScopeRow = { ...ROW, start: local(6, 9, 0, 30), end: local(6, 10, 0, 45) }
    expect(seriesScopeEdit(UNTOUCHED, row)).toBeNull()
  })

  it('treats an all-day save on the same local days as no time change', () => {
    const row: SeriesScopeRow = { ...ROW, allDay: true, start: local(6, 0, 0), end: local(7, 0, 0) }
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, allDay: true, startAt: local(6, 0, 0), endAt: local(7, 23, 59) },
        row,
      ),
    ).toBeNull()
  })

  it('carries only the changed fields', () => {
    expect(
      seriesScopeEdit(
        {
          ...UNTOUCHED,
          title: 'Long run',
          color: 'green',
          location: null,
          description: 'Easy pace',
          visibility: 'public',
          locationVisible: false,
          descriptionVisible: true,
        },
        ROW,
      ),
    ).toEqual({
      fields: {
        title: 'Long run',
        color: 'green',
        location: null,
        description: 'Easy pace',
        visibility: 'public',
        locationVisible: false,
        descriptionVisible: true,
      },
    })
  })

  it('carries details whenever the dialog emits them (it does only on a change)', () => {
    const details = [{ id: 'n1', kind: 'note' as const, text: 'Hydrate', shared: false }]
    expect(seriesScopeEdit({ ...UNTOUCHED, details }, ROW)).toEqual({ fields: { details } })
  })

  it('carries a changed reminder and fixed flag, comparing a stored absent reminder as null', () => {
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, remindMinutesBefore: 10 },
        { ...ROW, remindMinutesBefore: undefined },
      ),
    ).toEqual({ fields: { remindMinutesBefore: 10 } })
    expect(seriesScopeEdit({ ...UNTOUCHED, remindMinutesBefore: null }, ROW)).toBeNull()
    expect(seriesScopeEdit({ ...UNTOUCHED, fixed: true }, ROW)).toEqual({ fields: { fixed: true } })
  })

  it('ignores flags the dialog did not emit', () => {
    expect(
      seriesScopeEdit(
        {
          title: 'Run',
          startAt: UNTOUCHED.startAt,
          endAt: UNTOUCHED.endAt,
          location: 'Park',
        },
        { ...ROW, fixed: undefined, allDay: undefined },
      ),
    ).toBeNull()
  })

  it('carries a changed time with its all-day flag', () => {
    expect(
      seriesScopeEdit({ ...UNTOUCHED, startAt: local(6, 9, 30), endAt: local(6, 10, 30) }, ROW),
    ).toEqual({ startAt: local(6, 9, 30), endAt: local(6, 10, 30), allDay: false, fields: {} })
  })

  it('carries a changed end alone, and a switch to all day', () => {
    expect(seriesScopeEdit({ ...UNTOUCHED, endAt: local(6, 11, 0) }, ROW)).toEqual({
      startAt: UNTOUCHED.startAt,
      endAt: local(6, 11, 0),
      allDay: false,
      fields: {},
    })
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, allDay: true, startAt: local(6, 0, 0), endAt: local(6, 23, 59) },
        ROW,
      ),
    ).toEqual({ startAt: local(6, 0, 0), endAt: local(6, 23, 59), allDay: true, fields: {} })
  })

  it('carries an all-day event moved to another day', () => {
    const row: SeriesScopeRow = {
      ...ROW,
      allDay: true,
      start: local(6, 0, 0),
      end: local(6, 23, 59),
    }
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, allDay: true, startAt: local(8, 0, 0), endAt: local(8, 23, 59) },
        row,
      ),
    ).toEqual({ startAt: local(8, 0, 0), endAt: local(8, 23, 59), allDay: true, fields: {} })
  })

  it('sends no time while a stored fixed event stays fixed', () => {
    const row: SeriesScopeRow = { ...ROW, fixed: true }
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, fixed: true, startAt: local(6, 11, 0), endAt: local(6, 12, 0) },
        row,
      ),
    ).toBeNull()
  })

  it('sends the time with fixed:false when Fixed is turned off and the event moved', () => {
    const row: SeriesScopeRow = { ...ROW, fixed: true }
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, fixed: false, startAt: local(6, 11, 0), endAt: local(6, 12, 0) },
        row,
      ),
    ).toEqual({
      startAt: local(6, 11, 0),
      endAt: local(6, 12, 0),
      allDay: false,
      fields: { fixed: false },
    })
  })

  it('reads an absent stored fixed flag as not fixed', () => {
    const row: SeriesScopeRow = { ...ROW, fixed: undefined }
    expect(seriesScopeEdit({ ...UNTOUCHED, fixed: false }, row)).toBeNull()
    expect(seriesScopeEdit({ ...UNTOUCHED, fixed: true }, row)).toEqual({ fields: { fixed: true } })
  })

  it('sends no time for a legacy save without a date', () => {
    expect(seriesScopeEdit({ ...UNTOUCHED, startAt: null, endAt: null }, ROW)).toBeNull()
  })
})

// #616: a time typed in a spring-forward gap builds instants past the gap
// (the local Date constructor), so the dialog sends the typed slot too. "All
// in series" carries it with the instants generation puts it at, in the
// browser's zone: where the series' rule lands once it stores the slot.
describe('seriesScopeEdit with a time typed in a spring-forward gap', () => {
  const ORIGINAL_TZ = process.env['TZ']
  afterEach(() => {
    if (ORIGINAL_TZ === undefined) delete process.env['TZ']
    else process.env['TZ'] = ORIGINAL_TZ
  })

  it('sends New York 02:30–03:00 at 03:00–03:30 EDT, with the typed slot', () => {
    process.env['TZ'] = 'America/New_York'
    const slot = { startMinutes: 150, durationMin: 30 }
    // A 09:00–10:00 EDT row on the change day (13:00Z–14:00Z).
    const row: SeriesScopeRow = {
      ...ROW,
      start: '2026-03-08T13:00:00.000Z',
      end: '2026-03-08T14:00:00.000Z',
    }
    expect(
      seriesScopeEdit(
        {
          ...UNTOUCHED,
          startAt: new Date(2026, 2, 8, 2, 30).toISOString(),
          endAt: new Date(2026, 2, 8, 3, 0).toISOString(),
          wallClockSlot: slot,
        },
        row,
      ),
    ).toEqual({
      startAt: '2026-03-08T07:00:00.000Z',
      endAt: '2026-03-08T07:30:00.000Z',
      allDay: false,
      wallClockSlot: slot,
      fields: {},
    })
  })

  it('sends Nuuk 23:15–23:45 at 22:15 and the gap end, keeping its day', () => {
    process.env['TZ'] = 'America/Nuuk'
    const slot = { startMinutes: 1395, durationMin: 30 }
    // 13:15–14:15 (UTC-2) on Saturday 2026-03-28, whose 23:00–00:00 is skipped.
    const row: SeriesScopeRow = {
      ...ROW,
      start: '2026-03-28T15:15:00.000Z',
      end: '2026-03-28T16:15:00.000Z',
    }
    expect(
      seriesScopeEdit(
        {
          ...UNTOUCHED,
          startAt: new Date(2026, 2, 28, 23, 15).toISOString(),
          endAt: new Date(2026, 2, 28, 23, 45).toISOString(),
          wallClockSlot: slot,
        },
        row,
      ),
    ).toEqual({
      startAt: '2026-03-29T00:15:00.000Z',
      endAt: '2026-03-29T01:00:00.000Z',
      allDay: false,
      wallClockSlot: slot,
      fields: {},
    })
  })

  it("counts a typed slot as a change even where its instants are the row's", () => {
    process.env['TZ'] = 'America/New_York'
    // A 02:30 rule's change-day row stands at 03:00–03:30 EDT; 02:45–03:15
    // typed there stands at the same instants, but the rule moves.
    const row: SeriesScopeRow = {
      ...ROW,
      start: '2026-03-08T07:00:00.000Z',
      end: '2026-03-08T07:30:00.000Z',
    }
    const slot = { startMinutes: 165, durationMin: 30 }
    expect(
      seriesScopeEdit(
        {
          ...UNTOUCHED,
          startAt: new Date(2026, 2, 8, 2, 45).toISOString(),
          endAt: new Date(2026, 2, 8, 3, 15).toISOString(),
          wallClockSlot: slot,
        },
        row,
      ),
    ).toEqual({
      startAt: '2026-03-08T07:00:00.000Z',
      endAt: '2026-03-08T07:30:00.000Z',
      allDay: false,
      wallClockSlot: slot,
      fields: {},
    })
  })

  it('sends no time or slot while a stored fixed event stays fixed', () => {
    process.env['TZ'] = 'America/New_York'
    expect(
      seriesScopeEdit(
        {
          ...UNTOUCHED,
          fixed: true,
          startAt: new Date(2026, 2, 8, 2, 30).toISOString(),
          endAt: new Date(2026, 2, 8, 3, 0).toISOString(),
          wallClockSlot: { startMinutes: 150, durationMin: 30 },
        },
        { ...ROW, fixed: true },
      ),
    ).toBeNull()
  })
})
