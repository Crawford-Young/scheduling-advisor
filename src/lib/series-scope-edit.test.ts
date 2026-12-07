import { describe, expect, it } from 'vitest'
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
