import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ImportedColors, ImportedTargets } from '@/lib/google-import'
import {
  CYBOND_EVENT_ID_PROPERTY,
  NO_CYBOND_EVENT,
  canImportCalendar,
  eventFollowsGoogle,
  importMark,
  importNoteApplies,
  googleCalendarColor,
  hasCybondEventRow,
  hasImportChanges,
  importedEventColor,
  importSummaryText,
  seriesImportMark,
  isCybondInserted,
  nextStoredSummary,
  selectImportCalendarSchema,
  syncTallyText,
} from '@/lib/google-import'

describe('isCybondInserted', () => {
  it('reads the private cybondEventId marker', () => {
    expect(CYBOND_EVENT_ID_PROPERTY).toBe('cybondEventId')
    expect(isCybondInserted({ extendedProperties: { private: { cybondEventId: 'e-1' } } })).toBe(
      true,
    )
  })

  it('is false for an event with no marker', () => {
    expect(isCybondInserted({})).toBe(false)
    expect(isCybondInserted({ extendedProperties: null })).toBe(false)
    expect(isCybondInserted({ extendedProperties: {} })).toBe(false)
    expect(isCybondInserted({ extendedProperties: { private: null } })).toBe(false)
    expect(isCybondInserted({ extendedProperties: { private: { other: 'x' } } })).toBe(false)
  })

  it('is false for an empty marker value', () => {
    expect(isCybondInserted({ extendedProperties: { private: { cybondEventId: '' } } })).toBe(false)
  })

  it('ignores the marker in shared properties: only the private one is Cybond-written', () => {
    expect(isCybondInserted({ extendedProperties: { shared: { cybondEventId: 'e-1' } } })).toBe(
      false,
    )
  })
})

// Ruling on the slice 1 ISSUE (cybond-specs#44): the sync skips only an insert
// whose marker names a real Cybond row. The schedule suggestion card's insert
// carries NO_CYBOND_EVENT ('none'): no Cybond row stands behind it, so it IS imported.
describe('hasCybondEventRow', () => {
  it('is true for a marker naming a Cybond event', () => {
    expect(hasCybondEventRow({ extendedProperties: { private: { cybondEventId: 'e-1' } } })).toBe(
      true,
    )
  })

  it("is false for the 'none' marker: no Cybond row stands behind it", () => {
    const card = { extendedProperties: { private: { cybondEventId: NO_CYBOND_EVENT } } }
    expect(isCybondInserted(card)).toBe(true)
    expect(hasCybondEventRow(card)).toBe(false)
  })

  it('is false with no marker', () => {
    expect(hasCybondEventRow({})).toBe(false)
  })
})

describe('selectImportCalendarSchema', () => {
  it('takes a calendar id and a boolean, nothing else', () => {
    const input = { calendarId: 'team@example.com', selected: true }
    expect(selectImportCalendarSchema.parse(input)).toEqual(input)
    expect(selectImportCalendarSchema.safeParse({ ...input, userId: 'u2' }).success).toBe(false)
    expect(selectImportCalendarSchema.safeParse({ calendarId: 'x', selected: 'yes' }).success).toBe(
      false,
    )
    expect(selectImportCalendarSchema.safeParse({ calendarId: '', selected: true }).success).toBe(
      false,
    )
  })

  it('refuses the primary alias: the stored key is the address', () => {
    expect(
      selectImportCalendarSchema.safeParse({ calendarId: 'primary', selected: true }).success,
    ).toBe(false)
  })
})

describe('googleCalendarColor', () => {
  it('keeps a #rrggbb hex, lower-cased, as calendarList sends it', () => {
    // Google's own calendar colours (calendarList `backgroundColor`).
    for (const hex of ['#ac725e', '#d06b64', '#f83a22', '#fa573c', '#16a765', '#4986e7', '#9fe1e7'])
      expect(googleCalendarColor(hex)).toBe(hex)
    expect(googleCalendarColor('#D50000')).toBe('#d50000')
    expect(googleCalendarColor('#F6bF26')).toBe('#f6bf26')
  })

  it('reads anything else as no colour', () => {
    for (const value of [
      '#fff',
      'd50000',
      '#d500001',
      '#d5000',
      '#gggggg',
      ' #d50000',
      '#d50000 ',
      '#d50000\n',
      'red',
      'rgb(213, 0, 0)',
      'url(x)',
      '',
      null,
      undefined,
      0xd50000,
      { hex: '#d50000' },
    ])
      expect(googleCalendarColor(value)).toBeNull()
  })
})

describe('canImportCalendar', () => {
  it('refuses only a free/busy calendar, whose events cannot be listed', () => {
    expect(canImportCalendar('owner')).toBe(true)
    expect(canImportCalendar('writer')).toBe(true)
    expect(canImportCalendar('reader')).toBe(true)
    expect(canImportCalendar('freeBusyReader')).toBe(false)
  })
})

describe('syncTallyText', () => {
  it('says how many calendars synced, in plain words', () => {
    expect(syncTallyText({ synced: 1, failed: 0, skipped: 0, lostLease: 0, deferred: 0 })).toBe(
      '1 calendar synced.',
    )
    expect(syncTallyText({ synced: 2, failed: 0, skipped: 0, lostLease: 0, deferred: 0 })).toBe(
      '2 calendars synced.',
    )
  })

  it('adds each other outcome only when it happened', () => {
    expect(syncTallyText({ synced: 1, failed: 2, skipped: 1, lostLease: 1, deferred: 0 })).toBe(
      '1 calendar synced, 2 failed, 1 skipped (already syncing), 1 interrupted.',
    )
    expect(syncTallyText({ synced: 0, failed: 1, skipped: 0, lostLease: 0, deferred: 0 })).toBe(
      '0 calendars synced, 1 failed.',
    )
  })

  it('says how many calendars the round left unstarted, and to press again (#407)', () => {
    expect(syncTallyText({ synced: 3, failed: 0, skipped: 0, lostLease: 0, deferred: 1 })).toBe(
      '3 calendars synced, 1 not started (press Sync now again).',
    )
    expect(syncTallyText({ synced: 0, failed: 0, skipped: 0, lostLease: 0, deferred: 2 })).toBe(
      '0 calendars synced, 2 not started (press Sync now again).',
    )
  })

  it('says so when nothing is selected', () => {
    expect(syncTallyText({ synced: 0, failed: 0, skipped: 0, lostLease: 0, deferred: 0 })).toBe(
      'No calendars are selected.',
    )
  })
})

describe('importSummaryText', () => {
  it('reads a last sync summary as counts, with the repeating items Cybond cannot repeat', () => {
    expect(
      importSummaryText({
        created: 12,
        updated: 1,
        removed: 0,
        fallbackEvents: 0,
        fallbackMasters: 0,
      }),
    ).toBe('12 added, 1 updated')
    expect(
      importSummaryText({
        created: 0,
        updated: 0,
        removed: 1,
        fallbackEvents: 12,
        fallbackMasters: 2,
      }),
    ).toBe("1 removed, 12 events from 2 repeating items Cybond can't repeat yet")
    expect(
      importSummaryText({
        created: 0,
        updated: 0,
        removed: 0,
        fallbackEvents: 1,
        fallbackMasters: 1,
      }),
    ).toBe("1 event from 1 repeating item Cybond can't repeat yet")
    const update = { created: 0, updated: 1, removed: 0, fallbackEvents: 0, fallbackMasters: 0 }
    expect(importSummaryText({ ...update, heldNearby: 2 })).toBe(
      '1 updated, 2 nearby sessions kept less visible',
    )
    expect(importSummaryText({ ...update, heldNearby: 1 })).toBe(
      '1 updated, 1 nearby session kept less visible',
    )
    expect(
      importSummaryText({
        created: 0,
        updated: 0,
        removed: 0,
        fallbackEvents: 0,
        fallbackMasters: 0,
      }),
    ).toBe('No changes')
  })
})

// scheduling-advisor#444: the edit dialog says a Google change overwrites an
// edit, so the flag must be true only for a row the sync would rewrite: an
// upcoming, pending event with an active link, or such an occurrence of an
// imported series that is not fixed (docs/agents/google-import.md, "A Google
// edit follows the delete rule"). Fixed is left to the dialog's live switch.
describe('eventFollowsGoogle', () => {
  const NOW = new Date('2027-01-05T12:00:00.000Z')
  const LATER = new Date('2027-01-05T12:00:00.001Z')
  const TARGETS: ImportedTargets = {
    eventIds: new Set(['evt-linked']),
    keptEventIds: new Set(['ovr-kept']),
    seriesIds: new Set(['ser-open', 'ser-fixed']),
    unfixedSeriesIds: new Set(['ser-open']),
    outlookIds: new Set(),
  }

  function event(over: Partial<Parameters<typeof eventFollowsGoogle>[0]> = {}) {
    return { id: 'evt-linked', seriesId: null, status: 'pending' as const, startAt: LATER, ...over }
  }

  it('is true for an upcoming pending event with an active link', () => {
    expect(eventFollowsGoogle(event(), TARGETS, NOW)).toBe(true)
  })

  it('is true for an upcoming pending occurrence of an imported series that is not fixed', () => {
    expect(eventFollowsGoogle(event({ id: 'occ-1', seriesId: 'ser-open' }), TARGETS, NOW)).toBe(
      true,
    )
  })

  it('is false for an occurrence of a fixed imported series, which Google never rewrites', () => {
    expect(eventFollowsGoogle(event({ id: 'occ-2', seriesId: 'ser-fixed' }), TARGETS, NOW)).toBe(
      false,
    )
  })

  // scheduling-advisor#450: an override carries its series id, but the sync
  // never writes a detached link and the series clear skips a linked event.
  it('is false for an override the sync keeps, though its series is imported and not fixed', () => {
    expect(eventFollowsGoogle(event({ id: 'ovr-kept', seriesId: 'ser-open' }), TARGETS, NOW)).toBe(
      false,
    )
  })

  it('is false for a kept event of a series that is no longer imported', () => {
    expect(eventFollowsGoogle(event({ id: 'ovr-kept', seriesId: 'ser-own' }), TARGETS, NOW)).toBe(
      false,
    )
    expect(eventFollowsGoogle(event({ id: 'ovr-kept' }), TARGETS, NOW)).toBe(false)
  })

  it('is false for an event with no link and no imported series', () => {
    expect(eventFollowsGoogle(event({ id: 'evt-own' }), TARGETS, NOW)).toBe(false)
    expect(eventFollowsGoogle(event({ id: 'occ-3', seriesId: 'ser-own' }), TARGETS, NOW)).toBe(
      false,
    )
  })

  it('is false once the event has begun: one starting exactly at now is kept', () => {
    expect(eventFollowsGoogle(event({ startAt: NOW }), TARGETS, NOW)).toBe(false)
    expect(
      eventFollowsGoogle(event({ startAt: new Date('2027-01-04T12:00:00.000Z') }), TARGETS, NOW),
    ).toBe(false)
  })

  it('is false for a completed event and for one with no time', () => {
    expect(eventFollowsGoogle(event({ status: 'completed' }), TARGETS, NOW)).toBe(false)
    expect(eventFollowsGoogle(event({ startAt: null }), TARGETS, NOW)).toBe(false)
  })
})

// #674 part C: an imported event shows its Google calendar's colour on the
// owner's own calendar, unless the person picked a colour on the event.
describe('importedEventColor', () => {
  const COLORS: ImportedColors = {
    events: new Map([
      ['evt-linked', '#0b8043'],
      ['ovr-linked', '#d50000'],
    ]),
    series: new Map([['ser-imported', '#039be5']]),
  }

  function event(over: Partial<Parameters<typeof importedEventColor>[0]> = {}) {
    return { id: 'evt-linked', seriesId: null, color: null, ...over }
  }

  it("is the colour of the event's own link", () => {
    expect(importedEventColor(event(), COLORS)).toBe('#0b8043')
  })

  it("is the series' colour for an occurrence of an imported series", () => {
    expect(importedEventColor(event({ id: 'occ-1', seriesId: 'ser-imported' }), COLORS)).toBe(
      '#039be5',
    )
  })

  it("prefers the event's own link over its series' link", () => {
    expect(importedEventColor(event({ id: 'ovr-linked', seriesId: 'ser-imported' }), COLORS)).toBe(
      '#d50000',
    )
  })

  it('is null once the person picked a colour on the event: their colour wins', () => {
    expect(importedEventColor(event({ color: 'violet' }), COLORS)).toBeNull()
    expect(
      importedEventColor(event({ id: 'occ-1', seriesId: 'ser-imported', color: 'red' }), COLORS),
    ).toBeNull()
  })

  it('is null for an event with no link and no imported series', () => {
    expect(importedEventColor(event({ id: 'evt-own' }), COLORS)).toBeNull()
    expect(importedEventColor(event({ id: 'occ-2', seriesId: 'ser-own' }), COLORS)).toBeNull()
  })

  // Owner ruling: no nearest-named-colour fallback. A stored value that is
  // not `#rrggbb` never reaches a style; the event keeps the normal palette.
  it.each(['red', '#fff', 'url(x)', '#0b8043;color:red', '', '<b>'])(
    'is null for a stored colour that is not #rrggbb (%j)',
    (bad) => {
      const colors: ImportedColors = {
        events: new Map([['evt-linked', bad]]),
        series: new Map([['ser-imported', bad]]),
      }
      expect(importedEventColor(event(), colors)).toBeNull()
      expect(
        importedEventColor(event({ id: 'occ-1', seriesId: 'ser-imported' }), colors),
      ).toBeNull()
    },
  )

  it('lower-cases a stored colour', () => {
    const colors: ImportedColors = {
      events: new Map([['evt-linked', '#0B8043']]),
      series: new Map(),
    }
    expect(importedEventColor(event(), colors)).toBe('#0b8043')
  })
})

// A page left open: the server's `imported` boolean was true when the page
// rendered (the event started after that render), so the dialog re-checks the
// start against the clock when it opens (#453).
describe('importNoteApplies', () => {
  const START = '2027-01-05T12:00:00.000Z'

  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps the note while the event has not started', () => {
    vi.useFakeTimers({ now: new Date('2027-01-05T11:59:59.999Z') })
    expect(importNoteApplies(true, START)).toBe(true)
  })

  it('drops the note once the page has stayed open past the start', () => {
    vi.useFakeTimers({ now: new Date('2027-01-05T11:00:00.000Z') })
    expect(importNoteApplies(true, START)).toBe(true)
    vi.setSystemTime(new Date(START))
    expect(importNoteApplies(true, START)).toBe(false)
    vi.setSystemTime(new Date('2027-01-05T13:00:00.000Z'))
    expect(importNoteApplies(true, START)).toBe(false)
  })

  it('never turns a false server answer or an event with no start into true', () => {
    vi.useFakeTimers({ now: new Date('2027-01-05T11:00:00.000Z') })
    expect(importNoteApplies(false, START)).toBe(false)
    expect(importNoteApplies(true, null)).toBe(false)
    expect(importNoteApplies(undefined, START)).toBe(false)
  })
})

describe('importMark and seriesImportMark (cybond-specs#62)', () => {
  const NOW = new Date('2027-01-05T12:00:00.000Z')
  const TARGETS: ImportedTargets = {
    eventIds: new Set(['evt-google', 'evt-outlook']),
    keptEventIds: new Set(['ovr-kept']),
    seriesIds: new Set(['ser-google', 'ser-outlook']),
    unfixedSeriesIds: new Set(['ser-google', 'ser-outlook']),
    outlookIds: new Set(['evt-outlook', 'ser-outlook', 'ovr-kept']),
  }

  function mark(id: string, seriesId: string | null = null): unknown {
    const startAt = new Date('2027-01-06T12:00:00.000Z')
    return importMark({ id, seriesId, status: 'pending', startAt }, TARGETS, NOW)
  }

  it('names Outlook on an event it writes, through its own link or its series', () => {
    expect(mark('evt-outlook')).toEqual({ imported: true, importedFrom: 'outlook' })
    expect(mark('occ-1', 'ser-outlook')).toEqual({ imported: true, importedFrom: 'outlook' })
  })

  it('sends nothing but the boolean for a Google event', () => {
    expect(mark('evt-google')).toStrictEqual({ imported: true })
    expect(mark('occ-2', 'ser-google')).toStrictEqual({ imported: true })
  })

  it('names no calendar on an event no sync writes any more', () => {
    expect(mark('ovr-kept', 'ser-outlook')).toStrictEqual({ imported: false })
    expect(mark('evt-own')).toStrictEqual({ imported: false })
  })

  it('marks a series the same way', () => {
    expect(seriesImportMark('ser-outlook', TARGETS)).toEqual({
      imported: true,
      importedFrom: 'outlook',
    })
    expect(seriesImportMark('ser-google', TARGETS)).toStrictEqual({ imported: true })
    expect(seriesImportMark('ser-own', TARGETS)).toStrictEqual({ imported: false })
  })
})

describe('hasImportChanges (#413)', () => {
  const none = { created: 0, updated: 0, removed: 0, fallbackEvents: 0, fallbackMasters: 0 }

  it('is true for any created, updated or removed count', () => {
    expect(hasImportChanges({ ...none, created: 1 })).toBe(true)
    expect(hasImportChanges({ ...none, updated: 1 })).toBe(true)
    expect(hasImportChanges({ ...none, removed: 1 })).toBe(true)
  })

  it('is false for a run that changed nothing, whatever its fallback counts say', () => {
    expect(hasImportChanges(none)).toBe(false)
    expect(hasImportChanges({ ...none, fallbackEvents: 3, fallbackMasters: 1 })).toBe(false)
  })
})

describe('nextStoredSummary (#413)', () => {
  const none = { created: 0, updated: 0, removed: 0, fallbackEvents: 0, fallbackMasters: 0 }
  const NOW = new Date('2026-12-20T10:00:00.000Z')
  const FIRST = {
    ...none,
    created: 12,
    mapperVersion: 1,
    changedAt: '2026-12-01T09:00:00.000Z',
  }

  it('keeps the last change over a run with none, moving only the mapper version', () => {
    expect(nextStoredSummary(FIRST, none, NOW, 2)).toEqual({ ...FIRST, mapperVersion: 2 })
  })

  it('keeps a carried flag the previous summary held', () => {
    expect(nextStoredSummary({ ...FIRST, uidBackfilled: true }, none, NOW, 2)).toEqual({
      ...FIRST,
      mapperVersion: 2,
      uidBackfilled: true,
    })
  })

  it('stores the run and its instant when it changed something', () => {
    const run = { ...none, updated: 2 }
    expect(nextStoredSummary(FIRST, run, NOW, 2)).toEqual({
      ...run,
      mapperVersion: 2,
      changedAt: NOW.toISOString(),
    })
  })

  it('stores a first run with nothing as it is, stamped', () => {
    expect(nextStoredSummary(null, none, NOW, 2)).toEqual({
      ...none,
      mapperVersion: 2,
      changedAt: NOW.toISOString(),
    })
  })
})
