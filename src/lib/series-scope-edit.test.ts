import { afterEach, describe, expect, it } from 'vitest'
import type { SharingSeed } from './changed-sharing'
import { seriesScopeEdit, type EditSeed, type SeriesScopeRow } from './series-scope-edit'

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

// What the dialog opened with: ROW's own sharing, on an event not fixed or fixed.
const SEED: EditSeed = {
  fixed: false,
  visibility: 'busy',
  locationVisible: true,
  descriptionVisible: false,
  details: [],
}
const FIXED_SEED: EditSeed = { ...SEED, fixed: true }

describe('seriesScopeEdit', () => {
  it('returns null for an untouched save', () => {
    expect(seriesScopeEdit(UNTOUCHED, ROW, SEED)).toBeNull()
  })

  it('treats an absent colour, location and description like a stored null', () => {
    const row: SeriesScopeRow = { ...ROW, location: null }
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, color: undefined, location: undefined, description: undefined },
        row,
        SEED,
      ),
    ).toBeNull()
    expect(
      seriesScopeEdit({ ...UNTOUCHED, location: null }, { ...ROW, location: undefined }, SEED),
    ).toBe(null)
  })

  it('ignores the seconds the dialog drops from a stored time', () => {
    const row: SeriesScopeRow = { ...ROW, start: local(6, 9, 0, 30), end: local(6, 10, 0, 45) }
    expect(seriesScopeEdit(UNTOUCHED, row, SEED)).toBeNull()
  })

  it('treats an all-day save on the same local days as no time change', () => {
    const row: SeriesScopeRow = { ...ROW, allDay: true, start: local(6, 0, 0), end: local(7, 0, 0) }
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, allDay: true, startAt: local(6, 0, 0), endAt: local(7, 23, 59) },
        row,
        SEED,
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
        SEED,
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
    expect(seriesScopeEdit({ ...UNTOUCHED, details }, ROW, SEED)).toEqual({
      fields: { details, detailsSharedChanged: [], detailsBase: { opened: [], edited: [] } },
    })
  })

  it('names the blocks whose Shared differs from what the dialog opened with', () => {
    const block = (id: string, shared: boolean) => ({ id, kind: 'note' as const, text: id, shared })
    const details = [block('n1', false), block('n2', true), block('n3', true)]
    const seed = { ...SEED, details: [block('n1', true), block('n2', true)] }

    expect(seriesScopeEdit({ ...UNTOUCHED, details }, ROW, seed)).toEqual({
      fields: {
        details,
        detailsSharedChanged: ['n1'],
        detailsBase: { opened: ['n1', 'n2'], edited: [] },
      },
    })
  })

  it('carries a changed reminder and fixed flag, comparing a stored absent reminder as null', () => {
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, remindMinutesBefore: 10 },
        { ...ROW, remindMinutesBefore: undefined },
        SEED,
      ),
    ).toEqual({ fields: { remindMinutesBefore: 10 } })
    expect(seriesScopeEdit({ ...UNTOUCHED, remindMinutesBefore: null }, ROW, SEED)).toBeNull()
    expect(seriesScopeEdit({ ...UNTOUCHED, fixed: true }, ROW, SEED)).toEqual({
      fields: { fixed: true },
    })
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
        { ...ROW, allDay: undefined },
        SEED,
      ),
    ).toBeNull()
  })

  // #139: the dialog has one date, so a stored row over a day long comes back
  // untouched with its end on the next day, which is not a time change.
  it('sends no time for an untouched occurrence over a day long', () => {
    const row: SeriesScopeRow = { ...ROW, start: local(6, 18, 0), end: local(8, 12, 0) }
    const untouched = { ...UNTOUCHED, startAt: local(6, 18, 0), endAt: local(7, 12, 0) }
    expect(seriesScopeEdit(untouched, row, SEED)).toBeNull()
    expect(seriesScopeEdit({ ...untouched, title: 'Trip' }, row, SEED)).toEqual({
      fields: { title: 'Trip' },
    })
  })

  it('carries a changed time with its all-day flag', () => {
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, startAt: local(6, 9, 30), endAt: local(6, 10, 30) },
        ROW,
        SEED,
      ),
    ).toEqual({ startAt: local(6, 9, 30), endAt: local(6, 10, 30), allDay: false, fields: {} })
  })

  it('carries a changed end alone, and a switch to all day', () => {
    expect(seriesScopeEdit({ ...UNTOUCHED, endAt: local(6, 11, 0) }, ROW, SEED)).toEqual({
      startAt: UNTOUCHED.startAt,
      endAt: local(6, 11, 0),
      allDay: false,
      fields: {},
    })
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, allDay: true, startAt: local(6, 0, 0), endAt: local(6, 23, 59) },
        ROW,
        SEED,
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
        SEED,
      ),
    ).toEqual({ startAt: local(8, 0, 0), endAt: local(8, 23, 59), allDay: true, fields: {} })
  })

  it('sends no time while an event the dialog opened fixed stays fixed', () => {
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, fixed: true, startAt: local(6, 11, 0), endAt: local(6, 12, 0) },
        ROW,
        FIXED_SEED,
      ),
    ).toBeNull()
  })

  it('sends the time with fixed:false when Fixed is turned off and the event moved', () => {
    expect(
      seriesScopeEdit(
        { ...UNTOUCHED, fixed: false, startAt: local(6, 11, 0), endAt: local(6, 12, 0) },
        ROW,
        FIXED_SEED,
      ),
    ).toEqual({
      startAt: local(6, 11, 0),
      endAt: local(6, 12, 0),
      allDay: false,
      fields: { fixed: false },
    })
  })

  it('sends no time for a legacy save without a date', () => {
    expect(seriesScopeEdit({ ...UNTOUCHED, startAt: null, endAt: null }, ROW, SEED)).toBeNull()
  })
})

// #945: the calendar's live row can change while the edit dialog is open (a
// chip lock landing, another tab), so `fixed` is compared with the value the
// dialog opened with, never the row's: only a change the person made is sent,
// and a stale `fixed: false` never lifts the server's fixed guard.
describe('seriesScopeEdit against the Fixed the dialog opened with (#945)', () => {
  // The live row, fixed or unfixed since the dialog opened.
  const FIXED_SINCE = { ...ROW, fixed: true }
  const UNFIXED_SINCE = { ...ROW, fixed: false }
  const MOVED = { startAt: local(6, 11, 0), endAt: local(6, 12, 0) }

  it("sends a stale dialog's move with no fixed", () => {
    expect(seriesScopeEdit({ ...UNTOUCHED, ...MOVED, fixed: false }, FIXED_SINCE, SEED)).toEqual({
      ...MOVED,
      allDay: false,
      fields: {},
    })
  })

  it('sends a deliberate unfix plus a move as fixed:false with the time', () => {
    expect(
      seriesScopeEdit({ ...UNTOUCHED, ...MOVED, fixed: false }, UNFIXED_SINCE, FIXED_SEED),
    ).toEqual({
      ...MOVED,
      allDay: false,
      fields: { fixed: false },
    })
  })

  it('sends a deliberate fix as fixed:true', () => {
    expect(seriesScopeEdit({ ...UNTOUCHED, fixed: true }, FIXED_SINCE, SEED)).toEqual({
      fields: { fixed: true },
    })
  })

  it('sends no time while a dialog opened fixed stays fixed, though the row changed since', () => {
    const row = { ...UNFIXED_SINCE, start: local(6, 7, 0), end: local(6, 8, 0) }
    expect(seriesScopeEdit({ ...UNTOUCHED, fixed: true }, row, FIXED_SEED)).toBeNull()
  })
})

// The level and the two Shared switches the same way: the live row's sharing can
// change while the dialog is open, and a save sends only what the person changed.
describe('seriesScopeEdit against the sharing the dialog opened with', () => {
  // The live row, every part of its sharing saved elsewhere since the dialog opened.
  const RESHARED: SeriesScopeRow & SharingSeed = {
    ...ROW,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: true,
  }

  it('is no change for a save that leaves the sharing as it opened', () => {
    expect(seriesScopeEdit(UNTOUCHED, RESHARED, SEED)).toBeNull()
  })

  it('sends a new title with no sharing', () => {
    expect(seriesScopeEdit({ ...UNTOUCHED, title: 'Long run' }, RESHARED, SEED)).toEqual({
      fields: { title: 'Long run' },
    })
  })

  // Each one is what the live row already holds: still the person's own change.
  it.each<{ readonly name: string; readonly change: Partial<SharingSeed> }>([
    { name: 'level', change: { visibility: 'private' } },
    { name: 'location share', change: { locationVisible: false } },
    { name: 'description share', change: { descriptionVisible: true } },
  ])('sends a changed $name alone', ({ change }) => {
    expect(seriesScopeEdit({ ...UNTOUCHED, ...change }, RESHARED, SEED)).toEqual({
      fields: change,
    })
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
        SEED,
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
        SEED,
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
        SEED,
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
        ROW,
        FIXED_SEED,
      ),
    ).toBeNull()
  })
})
