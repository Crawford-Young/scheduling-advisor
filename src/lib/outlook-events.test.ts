// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mapGoogleRecurrence } from './google-rrule'
import {
  OUTLOOK_EVENT_SELECT,
  OutlookShapeError,
  importedCalendar,
  importedOccurrence,
  importedOneOff,
  importedSeries,
  importedSeriesSince,
  outlookOccurrenceRef,
  outlookRuleOf,
  type OutlookEvent,
  type OutlookRecurrence,
  type OutlookSeriesChanges,
} from './outlook-events'

const UTC = 'UTC'
const at = (dateTime: string) => ({ dateTime, timeZone: UTC })

const ONE_OFF: OutlookEvent = {
  id: 'one=',
  '@odata.etag': 'W/"v1"',
  type: 'singleInstance',
  iCalUId: 'uid-1',
  isAllDay: false,
  subject: 'Planning',
  bodyPreview: 'Bring notes',
  location: { displayName: 'Room 1' },
  start: at('2027-03-01T09:00:00.0000000'),
  end: at('2027-03-01T10:00:00.0000000'),
}

type Pattern = OutlookRecurrence['pattern']
type Range = OutlookRecurrence['range']

// Graph fills every field it does not use with a default.
function recurrence(pattern: Partial<Pattern>, range: Partial<Range> = {}): OutlookRecurrence {
  return {
    pattern: {
      type: 'weekly',
      interval: 1,
      month: 0,
      dayOfMonth: 0,
      daysOfWeek: [],
      firstDayOfWeek: 'sunday',
      index: 'first',
      ...pattern,
    },
    range: {
      type: 'noEnd',
      startDate: '2027-03-01',
      endDate: '0001-01-01',
      recurrenceTimeZone: 'Eastern Standard Time',
      numberOfOccurrences: 0,
      ...range,
    },
  }
}

/** Mondays at 09:00 in New York, from 1 March 2027 (UTC-5; DST starts 14 March). */
const MASTER: OutlookEvent = {
  ...ONE_OFF,
  id: 'series=',
  type: 'seriesMaster',
  start: at('2027-03-01T14:00:00.0000000'),
  end: at('2027-03-01T15:00:00.0000000'),
  recurrence: recurrence({ daysOfWeek: ['monday'] }),
}
const NO_CHANGES = { exceptions: [], cancelled: [] }

function masterOf(event: OutlookEvent, cancelled: readonly string[] | null = []) {
  return importedSeries(event, { exceptions: [], cancelled })[0]!
}
/** What the existing mapper makes of a series: the point of the whole translation. */
function mappingOf(event: OutlookEvent, cancelled?: readonly string[] | null) {
  return mapGoogleRecurrence(masterOf(event, cancelled), UTC)
}

describe('the fields asked for', () => {
  it('never include a guest, the organizer, the body or a meeting link', () => {
    expect(OUTLOOK_EVENT_SELECT.split(',').sort()).toEqual(
      [
        'id',
        'changeKey',
        'type',
        'iCalUId',
        'originalStart',
        'originalStartTimeZone',
        'isAllDay',
        'isCancelled',
        'sensitivity',
        'subject',
        'bodyPreview',
        'location',
        'start',
        'end',
        'recurrence',
      ].sort(),
    )
  })
})

describe('importedOneOff', () => {
  it('maps a timed event', () => {
    expect(importedOneOff(ONE_OFF)).toEqual({
      id: 'one=',
      etag: 'W/"v1"',
      status: 'confirmed',
      iCalUID: 'uid-1',
      summary: 'Planning',
      description: 'Bring notes',
      location: 'Room 1',
      start: { dateTime: '2027-03-01T09:00:00.000Z' },
      end: { dateTime: '2027-03-01T10:00:00.000Z' },
    })
  })

  it('maps an all-day event to its dates, the end exclusive', () => {
    const event = importedOneOff({
      ...ONE_OFF,
      isAllDay: true,
      start: at('2027-03-01T00:00:00.0000000'),
      end: at('2027-03-03T00:00:00'),
    })
    expect(event).toMatchObject({ start: { date: '2027-03-01' }, end: { date: '2027-03-03' } })
  })

  it.each(['personal', 'private', 'confidential', 'something new'])(
    'marks a %s event private',
    (sensitivity) => {
      expect(importedOneOff({ ...ONE_OFF, sensitivity }).visibility).toBe('private')
    },
  )

  it.each(['normal', null, undefined])('gives no level for a sensitivity of %s', (sensitivity) => {
    expect(importedOneOff({ ...ONE_OFF, sensitivity })).not.toHaveProperty('visibility')
  })

  it('reads a cancelled event, one without a place, and a missing etag', () => {
    const event = { ...ONE_OFF, isCancelled: true, location: null, '@odata.etag': undefined }
    expect(importedOneOff({ ...event, changeKey: 'ck' })).toMatchObject({
      status: 'cancelled',
      location: undefined,
      etag: '"ck"',
    })
  })

  it('refuses one without a version: a constant would hide its later edits', () => {
    const event = { ...ONE_OFF, '@odata.etag': undefined, changeKey: '' }
    expect(() => importedOneOff(event)).toThrow(OutlookShapeError)
  })

  it.each(['start', 'end'] as const)('refuses an all-day event whose %s is off midnight', (key) => {
    const midnights = { start: at('2027-03-01T00:00:00'), end: at('2027-03-02T00:00:00') }
    const event = { ...ONE_OFF, isAllDay: true, ...midnights, [key]: at('2027-03-01T05:00:00') }
    expect(() => importedOneOff(event)).toThrow(OutlookShapeError)
  })

  it('keeps the date in the UID of an invitation to one date, and clears a series’', () => {
    const uid = `040000008200E00074C5B7101A82E00807EB0301${'0'.repeat(32)}01000000AB`
    expect(importedOneOff({ ...ONE_OFF, iCalUId: uid }).iCalUID).toBe(uid)
    expect(masterOf({ ...MASTER, iCalUId: uid }).iCalUID).toBe(uid.replace('07EB0301', '00000000'))
  })

  it.each([
    ['another zone', { dateTime: '2027-03-01T09:00:00', timeZone: 'Pacific Standard Time' }],
    ['an offset', at('2027-03-01T09:00:00+02:00')],
    ['a day that does not exist', at('2027-13-01T09:00:00')],
  ])('refuses a time with %s', (_, start) => {
    expect(() => importedOneOff({ ...ONE_OFF, start })).toThrow(OutlookShapeError)
  })
})

describe('outlookRuleOf', () => {
  it.each<[string, Partial<Pattern>, string]>([
    ['daily', { type: 'daily', interval: 3 }, 'FREQ=DAILY;INTERVAL=3'],
    [
      'weekly',
      { type: 'weekly', daysOfWeek: ['monday', 'Friday'] },
      'FREQ=WEEKLY;BYDAY=MO,FR;INTERVAL=1',
    ],
    [
      'monthly by date',
      { type: 'absoluteMonthly', dayOfMonth: 15 },
      'FREQ=MONTHLY;BYMONTHDAY=15;INTERVAL=1',
    ],
    [
      'monthly by weekday',
      { type: 'relativeMonthly', daysOfWeek: ['tuesday'], index: 'second' },
      'FREQ=MONTHLY;BYDAY=2TU;INTERVAL=1',
    ],
    [
      'monthly by the last of several days',
      { type: 'relativeMonthly', daysOfWeek: ['saturday', 'sunday'], index: 'last' },
      'FREQ=MONTHLY;BYDAY=SA,SU;BYSETPOS=-1;INTERVAL=1',
    ],
    [
      'monthly with the default index left out',
      { type: 'relativeMonthly', daysOfWeek: ['wednesday'], index: null },
      'FREQ=MONTHLY;BYDAY=1WE;INTERVAL=1',
    ],
    [
      'yearly by date',
      { type: 'absoluteYearly', dayOfMonth: 4, month: 7 },
      'FREQ=YEARLY;BYMONTH=7;BYMONTHDAY=4;INTERVAL=1',
    ],
    [
      'yearly by weekday',
      { type: 'relativeYearly', daysOfWeek: ['thursday'], index: 'fourth', month: 11 },
      'FREQ=YEARLY;BYMONTH=11;BYDAY=4TH;INTERVAL=1',
    ],
  ])('writes %s', (_, pattern, rule) => {
    expect(outlookRuleOf(recurrence(pattern))).toBe(`RRULE:${rule}`)
  })

  it.each<[Partial<Range>, string]>([
    [{ type: 'endDate', endDate: '2027-06-30' }, ';UNTIL=20270630'],
    [{ type: 'numbered', numberOfOccurrences: 10 }, ';COUNT=10'],
  ])('ends with %o', (range, end) => {
    expect(outlookRuleOf(recurrence({ type: 'daily' }, range))).toBe(
      `RRULE:FREQ=DAILY;INTERVAL=1${end}`,
    )
  })

  it.each<[string, Partial<Pattern>, Partial<Range>]>([
    ['an unknown type', { type: 'hourly' }, {}],
    ['no interval', { type: 'daily', interval: 0 }, {}],
    ['a week without days', { type: 'weekly', daysOfWeek: null }, {}],
    ['an unknown day', { type: 'weekly', daysOfWeek: ['monday', 'someday'] }, {}],
    ['a month without a date', { type: 'absoluteMonthly' }, {}],
    ['a month without days', { type: 'relativeMonthly' }, {}],
    ['an unknown index', { type: 'relativeMonthly', daysOfWeek: ['monday'], index: 'fifth' }, {}],
    ['a year without a month', { type: 'absoluteYearly', dayOfMonth: 4 }, {}],
    ['a weekday year without a month', { type: 'relativeYearly', daysOfWeek: ['monday'] }, {}],
    ['a weekday year without days', { type: 'relativeYearly', month: 3 }, {}],
    ['an unreadable end date', { type: 'daily' }, { type: 'endDate', endDate: 'soon' }],
    ['no end date', { type: 'daily' }, { type: 'endDate', endDate: null }],
    ['no count', { type: 'daily' }, { type: 'numbered' }],
    ['an unknown range', { type: 'daily' }, { type: 'someday' }],
  ])('refuses %s, so the series falls back', (_, pattern, range) => {
    const event = { ...MASTER, recurrence: recurrence(pattern, range) }
    expect(masterOf(event).recurrence).toEqual(['RRULE:FREQ=UNREADABLE'])
    expect(mappingOf(event)).toEqual({ kind: 'unsupported', reason: 'malformed' })
  })
})

describe('importedSeries', () => {
  it('becomes a Cybond series in its own zone', () => {
    expect(mappingOf(MASTER)).toMatchObject({
      kind: 'series',
      series: {
        rule: { freq: 'weekly', weekdays: [1] },
        timeZone: 'America/New_York',
        startMinutes: 540,
        durationMin: 60,
        until: null,
      },
    })
  })

  it('takes the zone it was made in when the rule names none', () => {
    const event = {
      ...MASTER,
      recurrence: recurrence({ daysOfWeek: ['monday'] }, { recurrenceTimeZone: '' }),
      originalStartTimeZone: 'Eastern Standard Time',
    }
    expect(masterOf(event).start?.timeZone).toBe('America/New_York')
  })

  it.each([
    ['another zone', 'UTC', 'Eastern Standard Time'],
    ['one that cannot be read', 'Eastern Standard Time', 'Customized'],
  ])('falls back when the event names %s than its rule', (_, ruleZone, eventZone) => {
    const event = {
      ...MASTER,
      recurrence: recurrence({ daysOfWeek: ['monday'] }, { recurrenceTimeZone: ruleZone }),
      originalStartTimeZone: eventZone,
    }
    expect(mappingOf(event)).toEqual({ kind: 'unsupported', reason: 'time-zone' })
  })

  it('reads two spellings of one zone as that zone', () => {
    const event = { ...MASTER, originalStartTimeZone: 'America/New_York' }
    expect(masterOf(event).start?.timeZone).toBe('America/New_York')
  })

  it("falls back, never to the calendar's zone, when its zone cannot be read", () => {
    const event = {
      ...MASTER,
      recurrence: recurrence({ daysOfWeek: ['monday'] }, { recurrenceTimeZone: 'Customized' }),
    }
    expect(mappingOf(event)).toEqual({ kind: 'unsupported', reason: 'time-zone' })
    expect(masterOf(event, ['OID.x.2027-03-08']).etag).not.toBe(MASTER['@odata.etag'])
  })

  it('falls back when the rule starts on another day than the first event', () => {
    const event = {
      ...MASTER,
      recurrence: recurrence({ daysOfWeek: ['monday'] }, { startDate: '2027-02-22' }),
    }
    expect(mappingOf(event)).toEqual({ kind: 'unsupported', reason: 'malformed' })
  })

  it('lists each deleted occurrence at its own local time, across a clock change', () => {
    const items = importedSeries(MASTER, {
      exceptions: [],
      cancelled: ['OID.series=.2027-03-08', 'OID.series=.2027-03-15'],
    })
    expect(items[0]!.etag).toBe('W/"v1"')
    expect(items.slice(1)).toEqual([
      {
        id: 'series=_20270308T140000Z',
        etag: '"cancelled"',
        status: 'cancelled',
        iCalUID: 'uid-1',
        recurringEventId: 'series=',
        originalStartTime: { dateTime: '2027-03-08T14:00:00.000Z' },
      },
      expect.objectContaining({
        id: 'series=_20270315T130000Z',
        originalStartTime: { dateTime: '2027-03-15T13:00:00.000Z' },
      }),
    ])
  })

  it.each([
    ['no list', null],
    ['an id without a date', ['OID.series=']],
    ['a date that does not exist', ['OID.series=.2027-02-30']],
  ])('falls back on %s of deleted occurrences, under an etag that follows it', (_, cancelled) => {
    expect(mappingOf(MASTER, cancelled)).toEqual({ kind: 'unsupported', reason: 'malformed' })
    const { etag } = masterOf(MASTER, cancelled)
    expect(etag).toBe(masterOf(MASTER, cancelled).etag)
    expect(etag).not.toBe(masterOf(MASTER, ['another']).etag)
  })

  it('lists moved occurrences under the id of their original start', () => {
    const exception: OutlookEvent = {
      ...ONE_OFF,
      id: 'moved=',
      type: 'exception',
      originalStart: '2027-03-08T14:00:00Z',
      start: at('2027-03-09T16:00:00'),
      end: at('2027-03-09T17:00:00'),
    }
    expect(importedSeries(MASTER, { exceptions: [exception], cancelled: [] })[1]).toMatchObject({
      id: 'series=_20270308T140000Z',
      recurringEventId: 'series=',
      originalStartTime: { dateTime: '2027-03-08T14:00:00.000Z' },
      start: { dateTime: '2027-03-09T16:00:00.000Z' },
    })
  })

  it('keeps an all-day series in dates', () => {
    const event: OutlookEvent = {
      ...MASTER,
      isAllDay: true,
      start: at('2027-03-01T00:00:00'),
      end: at('2027-03-02T00:00:00'),
    }
    const items = importedSeries(event, { exceptions: [], cancelled: ['OID.series=.2027-03-08'] })
    expect(items[0]!.start).toEqual({ date: '2027-03-01', timeZone: 'America/New_York' })
    expect(items[1]).toMatchObject({
      id: 'series=_20270308',
      originalStartTime: { date: '2027-03-08' },
    })
    expect(mappingOf(event)).toEqual({ kind: 'unsupported', reason: 'all-day' })
  })

  it('refuses a series without a rule', () => {
    expect(() => importedSeries({ ...MASTER, recurrence: null }, NO_CHANGES)).toThrow(
      OutlookShapeError,
    )
  })
})

describe('importedSeriesSince', () => {
  const FROM = new Date('2027-03-20T12:00:00.000Z')
  const since = (event: OutlookEvent, changes: OutlookSeriesChanges = NO_CHANGES) =>
    importedSeriesSince(event, changes, FROM).map(({ id }) => id)
  const ending = (range: Partial<Range>, pattern: Partial<Pattern> = {}): OutlookEvent => ({
    ...MASTER,
    recurrence: recurrence({ daysOfWeek: ['monday'], ...pattern }, range),
  })
  const numbered = (numberOfOccurrences: number | null): Partial<Range> => ({
    type: 'numbered',
    numberOfOccurrences,
  })
  const moved = (from: string, to: string): OutlookEvent => ({
    ...ONE_OFF,
    id: `moved-${from}`,
    type: 'exception',
    originalStart: `${from}T14:00:00Z`,
    start: at(`${to}T16:00:00`),
    end: at(`${to}T17:00:00`),
  })

  it.each<[string, OutlookEvent, boolean]>([
    ['no end', MASTER, true],
    ['a last date long gone', ending({ type: 'endDate', endDate: '2027-03-08' }), false],
    ['a last date still ahead', ending({ type: 'endDate', endDate: '2027-04-05' }), true],
    ['a last date it cannot read', ending({ type: 'endDate', endDate: null }), true],
    // Two Mondays end 8 March, three on the 15th, four on the 22nd.
    ['a count used up', ending({ type: 'numbered', numberOfOccurrences: 2 }), false],
    ['a count with one to go', ending({ type: 'numbered', numberOfOccurrences: 4 }), true],
    // Every other week: the mapper cannot place it, so it gets its longest run, from 1 March.
    ['an unmapped count used up', ending(numbered(1), { interval: 2 }), false],
    ['an unmapped count that may not be', ending(numbered(2), { interval: 2 }), true],
    ['a count it cannot read', ending(numbered(null), { interval: 2 }), true],
    ['a count without an interval', ending(numbered(1), { interval: null }), true],
    ['a count of an unknown pattern', ending(numbered(1), { type: 'lunar' }), true],
    ['a count without a pattern', ending(numbered(1), { type: null }), true],
    ['no end the mapper cannot place', ending({}, { interval: 2 }), true],
  ])('for a series with %s, keeps it: %s', (_, event, kept) => {
    expect(since(event)).toEqual(kept ? ['series='] : [])
  })

  it.each<[string, Partial<Range>, Partial<Pattern>?]>([
    ['a last date', { type: 'endDate', endDate: '2027-03-08' }],
    ['a count', { type: 'numbered', numberOfOccurrences: 2 }],
    ['an unmapped count', { type: 'numbered', numberOfOccurrences: 1 }, { interval: 2 }],
  ])('counts the length of the last occurrence after %s', (_, range, pattern) => {
    const event = { ...ending(range, pattern), end: at('2027-03-15T15:00:00') }
    expect(since(event)).toEqual(['series='])
  })

  it('gives an unmapped count a whole period more than its last occurrence needs', () => {
    const lastOf = (type: string, count: number, startedOn: string): OutlookEvent => ({
      ...MASTER,
      start: at(`${startedOn}T14:00:00`),
      end: at(`${startedOn}T15:00:00`),
      recurrence: recurrence({ type, interval: 1 }, numbered(count)),
    })
    // The last occurrence of each is on or after 21 March, inside the window.
    expect(since(lastOf('absoluteMonthly', 3, '2027-01-31'))).toEqual(['series='])
    expect(since(lastOf('relativeMonthly', 3, '2027-01-26'))).toEqual(['series='])
    expect(since(lastOf('absoluteYearly', 5, '2023-03-22'))).toEqual(['series='])
    expect(since(lastOf('relativeYearly', 5, '2023-03-22'))).toEqual(['series='])
    // And these ended years before it.
    expect(since(lastOf('absoluteMonthly', 3, '2020-01-31'))).toEqual([])
    expect(since(lastOf('relativeYearly', 3, '2015-03-22'))).toEqual([])
  })

  it('ends a counted series by its longest run when its deleted dates cannot be read', () => {
    expect(since(ending(numbered(2)), { exceptions: [], cancelled: null })).toEqual([])
    expect(since(ending(numbered(4)), { exceptions: [], cancelled: null })).toEqual(['series='])
  })

  it('keeps a series whose last date, far west of UTC, ends inside the window', () => {
    // 23:30 on 19 March at UTC-12 is 11:30 on the 20th in UTC; the hour ends after 12:00.
    const event = {
      ...MASTER,
      start: at('2027-03-06T11:30:00'),
      end: at('2027-03-06T12:30:00'),
      recurrence: recurrence(
        { daysOfWeek: ['friday'] },
        {
          type: 'endDate',
          startDate: '2027-03-05',
          endDate: '2027-03-19',
          recurrenceTimeZone: 'Dateline Standard Time',
        },
      ),
    }
    expect(since(event)).toEqual(['series='])
  })

  it('reads the dates of an all-day series', () => {
    const allDay = (endDate: string): OutlookEvent => ({
      ...ending({ type: 'endDate', endDate }),
      isAllDay: true,
      start: at('2027-03-01T00:00:00'),
      end: at('2027-03-02T00:00:00'),
    })
    const cancelled = ['OID.series=.2027-03-08', 'OID.series=.2027-03-22']
    expect(since(allDay('2027-03-08'), { exceptions: [], cancelled: [cancelled[0]!] })).toEqual([])
    expect(since(allDay('2027-03-29'), { exceptions: [], cancelled })).toEqual([
      'series=',
      'series=_20270322',
    ])
  })

  it('drops moved and deleted occurrences that were and are before it', () => {
    const changes = {
      exceptions: [
        moved('2027-03-01', '2027-03-02'),
        moved('2027-03-08', '2027-03-23'),
        moved('2027-03-29', '2027-03-19'),
      ],
      cancelled: ['OID.series=.2027-03-15', 'OID.series=.2027-04-05'],
    }
    expect(since(MASTER, changes)).toEqual([
      'series=',
      'series=_20270308T140000Z',
      'series=_20270329T140000Z',
      'series=_20270405T130000Z',
    ])
  })

  it('keeps a series that is over while an occurrence moved past it is not', () => {
    const event = ending({ type: 'endDate', endDate: '2027-03-08' })
    const changes = { exceptions: [moved('2027-03-08', '2027-03-23')], cancelled: [] }
    expect(since(event, changes)).toEqual(['series=', 'series=_20270308T140000Z'])
  })
})

describe('importedOccurrence', () => {
  const ALL_DAY = { id: 'series=', isAllDay: true }
  const occurrence: OutlookEvent = {
    ...ONE_OFF,
    id: 'occ=',
    type: 'occurrence',
    originalStart: '2027-03-08T05:00:00Z',
    originalStartTimeZone: 'Eastern Standard Time',
  }

  it.each([
    ['midnight UTC, which is the date itself', '2027-03-08T00:00:00Z', 'series=_20270308'],
    ['local midnight as an instant', '2027-03-08T05:00:00Z', 'series=_20270308'],
    ['local midnight east of UTC', '2027-03-07T18:30:00Z', 'series=_20270308'],
  ])('dates an all-day occurrence from %s', (_, originalStart, id) => {
    const zone = originalStart.includes('18:30') ? 'India Standard Time' : 'Eastern Standard Time'
    const event = { ...occurrence, originalStart, originalStartTimeZone: zone }
    expect(importedOccurrence(event, ALL_DAY).id).toBe(id)
  })

  it('takes the UTC date when the zone cannot be read', () => {
    const event = { ...occurrence, originalStartTimeZone: null }
    expect(importedOccurrence(event, ALL_DAY).id).toBe('series=_20270308')
  })

  it.each([
    ['its original start', { originalStart: null }],
    ['a readable original start', { originalStart: 'soon' }],
  ])('refuses one without %s', (_, change) => {
    expect(() => importedOccurrence({ ...occurrence, ...change }, MASTER)).toThrow(
      OutlookShapeError,
    )
  })
})

describe('outlookOccurrenceRef', () => {
  it('reads both forms of an occurrence id, and nothing else', () => {
    expect(outlookOccurrenceRef('a_b=_20270308T140000Z')).toEqual({
      masterId: 'a_b=',
      originalAt: new Date('2027-03-08T14:00:00.000Z'),
    })
    expect(outlookOccurrenceRef('a=_20270308')).toEqual({
      masterId: 'a=',
      originalAt: new Date('2027-03-08T00:00:00.000Z'),
    })
    expect(outlookOccurrenceRef('AAMkAGI2=')).toBeNull()
    expect(outlookOccurrenceRef('a=_20271308')).toBeNull()
  })
})

describe('importedCalendar', () => {
  it.each([
    [{ canEdit: true, isDefaultCalendar: true }, 'owner', true],
    [{ canEdit: true, isDefaultCalendar: false }, 'writer', false],
    [{ canEdit: false }, 'reader', false],
  ])('reads %o as %s', (flags, accessRole, primary) => {
    expect(importedCalendar({ id: 'c=', name: 'Team', hexColor: '#0078d4', ...flags })).toEqual({
      id: 'c=',
      summary: 'Team',
      primary,
      accessRole,
      backgroundColor: '#0078d4',
    })
  })

  it('has no colour when Outlook sends an empty one', () => {
    expect(importedCalendar({ id: 'c=', hexColor: '' }).backgroundColor).toBeNull()
  })
})
