import { describe, expect, it } from 'vitest'
import {
  CYBOND_EVENT_ID_PROPERTY,
  NO_CYBOND_EVENT,
  canImportCalendar,
  hasCybondEventRow,
  importSummaryText,
  isCybondInserted,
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
    expect(syncTallyText({ synced: 1, failed: 0, skipped: 0, lostLease: 0 })).toBe(
      '1 calendar synced.',
    )
    expect(syncTallyText({ synced: 2, failed: 0, skipped: 0, lostLease: 0 })).toBe(
      '2 calendars synced.',
    )
  })

  it('adds each other outcome only when it happened', () => {
    expect(syncTallyText({ synced: 1, failed: 2, skipped: 1, lostLease: 1 })).toBe(
      '1 calendar synced, 2 failed, 1 skipped (already syncing), 1 interrupted.',
    )
    expect(syncTallyText({ synced: 0, failed: 1, skipped: 0, lostLease: 0 })).toBe(
      '0 calendars synced, 1 failed.',
    )
  })

  it('says so when nothing is selected', () => {
    expect(syncTallyText({ synced: 0, failed: 0, skipped: 0, lostLease: 0 })).toBe(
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
