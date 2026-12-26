import { describe, expect, it } from 'vitest'

import page1 from '../../../tests/fixtures/google/events.first-sync.page-1.json'
import page2 from '../../../tests/fixtures/google/events.first-sync.page-2.json'
import incremental from '../../../tests/fixtures/google/events.incremental.json'
import type { eventSeries } from '@/db/schema'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import type { SharingLevel } from '@/lib/session-sharing'
import { DESELECTED_ETAG, GOOGLE_LINK_KINDS, GOOGLE_LINK_STATES } from '@/lib/google-import'
import {
  HORIZON_WEEKS,
  generateSeriesSeeds,
  localDayKeys,
  ruleEditWindow,
} from '@/lib/series-generation'
import { seriesOccurrenceStarts } from '@/lib/wall-clock-shift'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import type { ReadSharingChoice } from '@/server/sharing-choice-rows'
import {
  RDATE_ETAG,
  UNTITLED,
  eventFields,
  expansionWindow,
  fallbackExpansions,
  instantOf,
  listedWhole,
  generationOptions,
  googlePrivacy,
  matchKey,
  needsAdoptionList,
  needsSlot,
  needsUidBackfill,
  planSync,
  revivedLinks,
  absentLinks,
  seriesMatchKey,
  seriesTimes,
  stricterVisibility,
  uidKey,
  uidKeyOf,
  withDonors,
  withGenerations,
  type DonorLink,
  type FetchedExpansion,
  type LinkRow,
  type LinkWrite,
  type SeriesSharing,
  type SyncPlan,
  type SyncState,
  type TargetEvent,
} from './plan'

type SeriesRow = (typeof eventSeries)['$inferSelect']

const TZ = 'America/New_York'
const NOW = new Date('2027-01-05T12:00:00Z')
const FIRST: GoogleEvent[] = [...page1.items, ...page2.items] as GoogleEvent[]
const INCREMENTAL = incremental.items as GoogleEvent[]
const byId = (items: GoogleEvent[], id: string): GoogleEvent => items.find((i) => i.id === id)!
const DENTIST = byId(FIRST, 'dentist0001')
const GYM = byId(FIRST, 'gym0001')
const TEAM = byId(FIRST, 'teamsync0001')
const CONFERENCE = byId(FIRST, 'conference0001')
const DENTIST_START = new Date('2027-01-07T20:30:00Z')

function ids(): () => string {
  let n = 0
  return () => `id-${++n}`
}

function state(overrides: Partial<SyncState> = {}): SyncState {
  return {
    userId: 'u1',
    calendarId: 'cal@example.com',
    now: NOW,
    timeZone: TZ,
    firstSync: true,
    fullList: false,
    items: [],
    links: new Map(),
    events: new Map(),
    series: new Map(),
    matches: new Map(),
    expansions: [],
    newId: ids(),
    ...overrides,
  }
}

function link(googleEventId: string, fields: Partial<LinkRow> = {}): LinkRow {
  return {
    googleEventId,
    kind: 'event',
    state: 'active',
    eventId: null,
    seriesId: null,
    recurringEventId: null,
    originalStartAt: null,
    etag: '"old"',
    exdates: [],
    expandedThrough: null,
    icalUid: null,
    ...fields,
  }
}

function event(id: string, fields: Partial<TargetEvent> = {}): TargetEvent {
  return {
    id,
    seriesId: null,
    startAt: new Date('2027-02-01T12:00:00Z'),
    endAt: new Date('2027-02-01T13:00:00Z'),
    allDay: false,
    status: 'pending',
    fixed: false,
    ...fields,
  }
}

function seriesRow(id: string, fields: Partial<SeriesRow> = {}): SeriesRow {
  return {
    id,
    userId: 'u1',
    title: 'Gym',
    description: null,
    location: null,
    color: null,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null,
    details: [],
    fixed: false,
    remindMinutesBefore: null,
    usesGear: false,
    freq: 'weekly',
    weekdays: [1, 3, 5],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 420,
    durationMin: 60,
    timeZone: TZ,
    until: null,
    startsAt: new Date('2026-11-02T12:00:00Z'),
    generatedThrough: null,
    importOffsetMin: 0,
    dayVariants: [],
    mergedIntoId: null,
    slots: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...fields,
  }
}

const map = <T>(entries: [string, T][]): Map<string, T> => new Map(entries)
const linkOf = (plan: ReturnType<typeof planSync>, id: string) =>
  plan.links.find((l) => l.googleEventId === id)

describe('eventFields and instantOf', () => {
  it('reads a timed event', () => {
    expect(eventFields(DENTIST, TZ)).toEqual({
      title: 'Dentist',
      description: 'Bring the insurance card',
      location: '12 Main St',
      startAt: DENTIST_START,
      endAt: new Date('2027-01-07T21:15:00Z'),
      allDay: false,
    })
  })

  it("spans an all-day event from its first day's 00:00 to its last day's 23:59", () => {
    expect(eventFields(CONFERENCE, TZ)).toMatchObject({
      startAt: new Date('2027-01-20T05:00:00Z'),
      endAt: new Date('2027-01-22T04:59:00Z'),
      allDay: true,
      description: null,
      location: null,
    })
  })

  it('names an untitled event and clamps an end before the start', () => {
    const f = eventFields(
      { start: { dateTime: '2027-01-08T10:00:00Z' }, end: { dateTime: '2027-01-08T09:00:00Z' } },
      TZ,
    )
    expect(f).toMatchObject({ title: UNTITLED, endAt: new Date('2027-01-08T10:00:00Z') })
    expect(
      eventFields({ summary: '  ', start: { dateTime: '2027-01-08T10:00:00Z' } }, TZ),
    ).toMatchObject({ title: UNTITLED, endAt: new Date('2027-01-08T10:00:00Z') })
  })

  it('clips a title past the event title cap, as imported data (#423)', () => {
    const f = eventFields({ ...DENTIST, summary: 't'.repeat(MAX_TITLE_LENGTH + 1) }, TZ)
    expect(f).toMatchObject({ title: 't'.repeat(MAX_TITLE_LENGTH) })
  })

  it('answers null without a readable start', () => {
    expect(eventFields({ summary: 'x' }, TZ)).toBeNull()
    expect(instantOf({ dateTime: 'garbage' }, TZ)).toBeNull()
    expect(instantOf({ date: '2027/01/01' }, TZ)).toBeNull()
    expect(instantOf(null, TZ)).toBeNull()
    expect(instantOf({ date: '2027-01-11' }, TZ)).toEqual(new Date('2027-01-11T05:00:00Z'))
  })
})

describe('fallbackExpansions', () => {
  const { from, through } = expansionWindow(NOW)

  it('fetches every new master Cybond cannot repeat over the whole window', () => {
    expect(fallbackExpansions(FIRST, new Map(), TZ, NOW)).toEqual([
      { masterId: 'teamsync0001', from, through, full: true },
      { masterId: 'birthday0001', from, through, full: true },
    ])
  })

  it('skips an unchanged or dead master, and slides an unlisted one only when it falls behind', () => {
    const links = map<LinkRow>([
      ['teamsync0001', link('teamsync0001', { kind: 'fallback', etag: TEAM.etag! })],
      ['birthday0001', link('birthday0001', { kind: 'fallback', state: 'suppressed' })],
      ['old', link('old', { kind: 'fallback', expandedThrough: new Date('2027-01-20T00:00:00Z') })],
      ['fresh', link('fresh', { kind: 'fallback', expandedThrough: through })],
      ['never', link('never', { kind: 'fallback' })],
      ['gone', link('gone', { kind: 'fallback', state: 'detached' })],
    ])
    const marked = {
      ...TEAM,
      id: 'marked',
      extendedProperties: { private: { cybondEventId: 'e9' } },
    }
    expect(fallbackExpansions([...FIRST, marked], links, TZ, NOW)).toEqual([
      { masterId: 'old', from: new Date('2027-01-20T00:00:00Z'), through, full: false },
      { masterId: 'never', from, through, full: false },
    ])
  })
})

describe('planSync: first sync', () => {
  const teamInstances: GoogleEvent[] = [
    {
      id: 'teamsync0001_20270112T150000Z',
      etag: '"i1"',
      status: 'confirmed',
      summary: 'Team sync',
      recurringEventId: 'teamsync0001',
      originalStartTime: { dateTime: '2027-01-12T10:00:00-05:00' },
      start: { dateTime: '2027-01-12T10:00:00-05:00' },
      end: { dateTime: '2027-01-12T10:30:00-05:00' },
    },
    { etag: '"no-id"', recurringEventId: 'teamsync0001' },
  ]
  const { from, through } = expansionWindow(NOW)
  const expansions: FetchedExpansion[] = [
    { masterId: 'teamsync0001', from, through, full: true, instances: teamInstances },
    { masterId: 'birthday0001', from, through, full: true, instances: [] },
  ]
  const plan = planSync(
    state({
      items: FIRST,
      expansions,
      matches: map([[matchKey('Dentist', DENTIST_START), 'mine']]),
    }),
  )

  it('suppresses a title-and-start match and never imports or touches it', () => {
    expect(linkOf(plan, 'dentist0001')).toMatchObject({
      state: 'suppressed',
      suppression: 'match',
      eventId: null,
    })
    expect(plan.eventInserts.some((e) => e.title === 'Dentist')).toBe(false)
    expect(plan.eventUpdates).toEqual([])
    expect(plan.eventDeletes).toEqual([])
  })

  it('makes a supported master a private, unfixed series with its EXDATEs, skipping missing slots', () => {
    const [series] = plan.seriesInserts
    expect(series).toMatchObject({ title: 'Gym', freq: 'weekly', weekdays: [1, 3, 5] })
    expect(series).toMatchObject({ visibility: 'private', fixed: false, tracked: false })
    expect(series).toMatchObject({ importOffsetMin: 0, slots: [] })
    // The columns' UTC default stamps the insert, never the run's clock (#545).
    expect(series).not.toHaveProperty('createdAt')
    expect(series).not.toHaveProperty('updatedAt')
    expect(linkOf(plan, 'gym0001')).toMatchObject({
      kind: 'series',
      seriesId: series!.id,
      exdates: ['2026-12-25T12:00:00.000Z'],
    })
    // The occurrences are planned by sync.ts (planSeriesGeneration); the plan asks for them.
    expect(series!.generatedThrough).toBeNull()
    expect(plan.generations).toHaveLength(1)
    const [generation] = plan.generations
    expect(generation).toMatchObject({ rebuild: false, series: { id: series!.id } })
    expect(generation!.window).toEqual(ruleEditWindow(NOW, series as SeriesRow))
    expect([...generation!.skipStartAtMs].map((ms) => new Date(ms).toISOString()).sort()).toEqual([
      '2026-12-25T12:00:00.000Z',
      '2027-01-11T12:00:00.000Z',
      '2027-01-13T12:00:00.000Z',
    ])
  })

  it('links the cancelled instance to the series and imports the override as a kept event', () => {
    const series = plan.seriesInserts[0]!
    expect(linkOf(plan, 'gym0001_20270111T120000Z')).toMatchObject({
      kind: 'cancelled',
      seriesId: series.id,
      eventId: null,
      originalStartAt: new Date('2027-01-11T12:00:00Z'),
    })
    const override = linkOf(plan, 'gym0001_20270113T120000Z')!
    expect(override).toMatchObject({ kind: 'override', seriesId: null })
    expect(plan.eventInserts.find((e) => e.id === override.eventId)).toMatchObject({
      seriesId: series.id,
      startAt: new Date('2027-01-13T23:00:00Z'),
    })
  })

  it('tells the new series where the override it inserts stands, so none lands beside it (#475)', () => {
    const [generation] = plan.generations
    expect([...generation!.keptStartAtMs].map((ms) => new Date(ms).toISOString())).toEqual([
      '2027-01-13T23:00:00.000Z',
    ])
  })

  it('makes unsupported masters fallback links and imports their instances as plain events', () => {
    expect(linkOf(plan, 'teamsync0001')).toMatchObject({
      kind: 'fallback',
      expandedThrough: through,
    })
    expect(linkOf(plan, 'birthday0001')).toMatchObject({ kind: 'fallback' })
    const instance = linkOf(plan, 'teamsync0001_20270112T150000Z')!
    expect(instance).toMatchObject({ kind: 'instance', recurringEventId: 'teamsync0001' })
    expect(plan.eventInserts.find((e) => e.id === instance.eventId)).toMatchObject({
      seriesId: null,
      title: 'Team sync',
    })
    expect(plan.summary).toMatchObject({ fallbackEvents: 1, fallbackMasters: 2 })
    expect(plan.fallbackReasons).toEqual({ interval: 1, 'all-day': 1 })
  })

  it("imports the 'none'-marked card insert and the all-day one-off", () => {
    expect(linkOf(plan, 'cybondinsert0001')).toMatchObject({ kind: 'event' })
    expect(linkOf(plan, 'conference0001')).toMatchObject({ kind: 'event' })
  })

  it('skips an insert naming a real Cybond row, an id-less item and a start-less one-off', () => {
    const real = {
      ...DENTIST,
      id: 'real',
      extendedProperties: { private: { cybondEventId: 'e1' } },
    }
    const p = planSync(state({ items: [real, { etag: 'x' }, { id: 'nostart', etag: 'x' }] }))
    expect(p.links).toEqual([])
  })

  it('matches only on the first sync', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [DENTIST],
        matches: map([[matchKey('Dentist', DENTIST_START), 'mine']]),
      }),
    )
    expect(linkOf(p, 'dentist0001')).toMatchObject({ state: 'active', kind: 'event' })
  })
})

describe('planSync: the first sync’s series and instance match (#415)', () => {
  const GYM_ID = 'gym0001'
  const GYM_CHILDREN = FIRST.filter((item) => item.recurringEventId === GYM_ID)
  /** The person's own series, as Google's Gym master would make it. */
  const mine = (fields: Partial<SeriesRow> = {}) => seriesMatchKey(seriesRow('mine', fields))
  const planGym = (key: string, firstSync = true) =>
    planSync(
      state({
        firstSync,
        items: [GYM, ...GYM_CHILDREN],
        seriesMatches: map([[key, 'mine']]),
      }),
    )

  it('suppresses a master matching the person’s series, and imports none of it', () => {
    const p = planGym(mine())
    expect(linkOf(p, GYM_ID)).toEqual(
      expect.objectContaining({
        kind: 'series',
        state: 'suppressed',
        suppression: 'match',
        seriesId: null,
        eventId: null,
      }),
    )
    // No second series, no generation to fill one, and no child of it imported.
    expect(p.seriesInserts).toEqual([])
    expect(p.generations).toEqual([])
    expect(p.eventInserts).toEqual([])
    expect(p.links.map((l) => l.googleEventId)).toEqual([GYM_ID])
    expect(p.summary).toMatchObject({ created: 0, updated: 0, removed: 0 })
  })

  it('compares the title trimmed and in any case, and the weekdays in any order', () => {
    const p = planGym(mine({ title: '  gYM ', weekdays: [5, 1, 3, 3] }))
    expect(linkOf(p, GYM_ID)).toMatchObject({ state: 'suppressed', suppression: 'match' })
  })

  it.each([
    // Google's whole-second UNTIL against Cybond's end of that day.
    [
      'UNTIL',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20270130T045959Z',
      '2027-01-30T04:59:59.999Z',
    ],
    // COUNT=3 ends on Friday 2026-11-06; Cybond ends that day in New York.
    ['COUNT', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=3', '2026-11-07T04:59:59.999Z'],
  ])('matches a master ending by %s against the series ending that day', (_n, rule, until) => {
    const ended: GoogleEvent = { ...GYM, recurrence: [rule] }
    const p = planSync(
      state({
        items: [ended],
        seriesMatches: map([[mine({ until: new Date(until) }), 'mine']]),
      }),
    )
    expect(linkOf(p, GYM_ID)).toMatchObject({ state: 'suppressed', suppression: 'match' })
    expect(p.seriesInserts).toEqual([])
  })

  it.each([
    ['title', { title: 'Swim' }],
    ['first start', { startsAt: new Date('2026-11-04T12:00:00Z') }],
    ['weekdays', { weekdays: [1, 3] }],
    ['frequency', { freq: 'daily', weekdays: null }],
    ['end', { until: new Date('2027-06-01T00:00:00Z') }],
  ] as const)('imports the master as a series when the %s differs', (_name, fields) => {
    const p = planGym(mine(fields as Partial<SeriesRow>))
    expect(linkOf(p, GYM_ID)).toMatchObject({ kind: 'series', state: 'active' })
    expect(p.seriesInserts).toHaveLength(1)
  })

  it('matches a series only on the first sync', () => {
    const p = planGym(mine(), false)
    expect(linkOf(p, GYM_ID)).toMatchObject({ kind: 'series', state: 'active' })
    expect(p.seriesInserts).toHaveLength(1)
  })

  it('never matches a master the mapper cannot repeat: its instances are matched instead', () => {
    const team = seriesMatchKey(seriesRow('mine', { title: 'Team sync', freq: 'weekly' }))
    const p = planSync(state({ items: [TEAM], seriesMatches: map([[team, 'mine']]) }))
    expect(linkOf(p, 'teamsync0001')).toMatchObject({ kind: 'fallback', state: 'active' })
  })

  describe('a fallback instance', () => {
    const { from, through } = expansionWindow(NOW)
    const INSTANCE: GoogleEvent = {
      id: 'teamsync0001_20270112T150000Z',
      etag: '"i1"',
      status: 'confirmed',
      summary: 'Team sync',
      recurringEventId: 'teamsync0001',
      originalStartTime: { dateTime: '2027-01-12T10:00:00-05:00' },
      start: { dateTime: '2027-01-12T10:00:00-05:00' },
      end: { dateTime: '2027-01-12T10:30:00-05:00' },
    }
    const INSTANCE_START = new Date('2027-01-12T15:00:00Z')
    const planTeam = (key: string, extra: Partial<SyncState> = {}) =>
      planSync(
        state({
          items: [TEAM],
          expansions: [
            { masterId: 'teamsync0001', from, through, full: true, instances: [INSTANCE] },
          ],
          matches: map([[key, 'mine']]),
          ...extra,
        }),
      )

    it('matching the person’s event by title and start is suppressed, not imported', () => {
      const p = planTeam(matchKey('Team sync', INSTANCE_START))
      expect(linkOf(p, INSTANCE.id!)).toEqual(
        expect.objectContaining({
          kind: 'instance',
          state: 'suppressed',
          suppression: 'match',
          eventId: null,
          recurringEventId: 'teamsync0001',
          originalStartAt: INSTANCE_START,
        }),
      )
      expect(p.eventInserts).toEqual([])
      expect(p.summary).toMatchObject({ fallbackEvents: 0, fallbackMasters: 1 })
    })

    it('listed as an exception is matched the same way', () => {
      const p = planSync(
        state({
          items: [TEAM, INSTANCE],
          matches: map([[matchKey('Team sync', INSTANCE_START), 'mine']]),
        }),
      )
      expect(linkOf(p, INSTANCE.id!)).toMatchObject({ state: 'suppressed', suppression: 'match' })
      expect(p.eventInserts).toEqual([])
    })

    it.each([
      ['title', matchKey('Standup', INSTANCE_START)],
      ['start', matchKey('Team sync', new Date('2027-01-12T15:30:00Z'))],
    ])('is imported when the %s differs', (_name, key) => {
      const p = planTeam(key)
      expect(linkOf(p, INSTANCE.id!)).toMatchObject({ kind: 'instance', state: 'active' })
      expect(p.eventInserts).toHaveLength(1)
    })

    it('is matched only on the first sync', () => {
      const p = planTeam(matchKey('Team sync', INSTANCE_START), { firstSync: false })
      expect(linkOf(p, INSTANCE.id!)).toMatchObject({ kind: 'instance', state: 'active' })
    })
  })
})

// cybond-specs#58: Google holds each time of the day as a master of its own.
describe('seriesTimes', () => {
  const noon = { slot: 1, startMinutes: 720, durationMin: 30 }
  /** Mondays, Wednesdays and Fridays at 07:00 New York from Monday 2026-01-05. */
  const START = new Date('2026-01-05T12:00:00.000Z')
  const times = (fields: Partial<SeriesRow>) =>
    seriesTimes(seriesRow('mine', { startsAt: START, ...fields })).map((time) => ({
      title: time.title,
      startsAt: time.startsAt?.toISOString() ?? null,
      freq: time.freq,
      weekdays: time.weekdays,
    }))
  const own = {
    title: 'Gym',
    startsAt: START.toISOString(),
    freq: 'weekly',
    weekdays: [1, 3, 5],
  }

  it('is the series alone when it has no extra time', () => {
    expect(times({ slots: [] })).toEqual([own])
  })

  it('adds each extra time as a series of its own: its title, days and first start', () => {
    expect(
      times({
        slots: [noon, { ...noon, slot: 2, startMinutes: 360, title: 'Swim', weekdays: [3] }],
      }),
    ).toEqual([
      own,
      { ...own, startsAt: '2026-01-05T17:00:00.000Z' },
      { title: 'Swim', startsAt: '2026-01-07T11:00:00.000Z', freq: 'weekly', weekdays: [3] },
    ])
  })

  it('keeps the first day for a time before the series’ own start on it', () => {
    expect(times({ slots: [{ ...noon, startMinutes: 360 }] })[1]!.startsAt).toBe(
      '2026-01-05T11:00:00.000Z',
    )
  })

  it('names some weekdays of a daily series as a weekly rule', () => {
    expect(
      times({ freq: 'daily', weekdays: null, slots: [{ ...noon, weekdays: [2] }] })[1],
    ).toEqual({
      title: 'Gym',
      startsAt: '2026-01-06T17:00:00.000Z',
      freq: 'weekly',
      weekdays: [2],
    })
  })

  it('leaves out the extra times of a series with no first start, or that never run', () => {
    expect(times({ startsAt: null, slots: [noon] })).toHaveLength(1)
    expect(times({ slots: [{ ...noon, weekdays: [2] }] })).toEqual([own])
  })
})

describe('seriesMatchKey', () => {
  it('reads only the title, first start and rule, each normalized', () => {
    const base = seriesMatchKey(seriesRow('a'))
    expect(seriesMatchKey(seriesRow('b', { title: ' GYM', weekdays: [3, 1, 5] }))).toBe(base)
    // Text, zone, length and time are not the rule: the first start already fixes the time.
    expect(
      seriesMatchKey(
        seriesRow('c', { description: 'x', durationMin: 90, timeZone: 'UTC', startMinutes: 1 }),
      ),
    ).toBe(base)
    expect(seriesMatchKey(seriesRow('d', { startsAt: null }))).not.toBe(base)
    expect(
      seriesMatchKey(seriesRow('e', { freq: 'monthly', weekdays: null, dayOfMonth: 2 })),
    ).not.toBe(
      seriesMatchKey(
        seriesRow('f', { freq: 'monthly', weekdays: null, nthOrdinal: 1, nthWeekday: 1 }),
      ),
    )
  })

  describe('the end is the last occurrence it allows', () => {
    // Mon/Wed/Fri at 07:00 New York; 2027-01-29 is a Friday.
    const key = (until: Date | null, fields: Partial<SeriesRow> = {}) =>
      seriesMatchKey(seriesRow('u', { until, ...fields }))

    it('reads Google’s whole-second UNTIL and Cybond’s end of day as one end', () => {
      const cybond = new Date('2027-01-30T04:59:59.999Z')
      const google = new Date('2027-01-30T04:59:59.000Z')
      expect(key(google)).toBe(key(cybond))
    })

    it('reads an UNTIL at the last slot’s start and the end of that day as one end', () => {
      const atSlot = new Date('2027-01-29T12:00:00.000Z')
      const endOfDay = new Date('2027-01-30T04:59:59.999Z')
      expect(key(atSlot)).toBe(key(endOfDay))
      // The days after the last slot (Sat, Sun) allow no more occurrences either.
      expect(key(new Date('2027-01-31T04:59:59.999Z'))).toBe(key(endOfDay))
    })

    it('tells ends that allow different occurrences apart, and an end from no end', () => {
      const friday = new Date('2027-01-30T04:59:59.999Z')
      const wednesday = new Date('2027-01-28T04:59:59.999Z')
      expect(key(wednesday)).not.toBe(key(friday))
      expect(key(friday)).not.toBe(key(null))
    })

    it('falls back to the instant when no occurrence is allowed, the series has no first start or none in a zone', () => {
      const early = new Date('2026-11-01T04:59:59.999Z')
      expect(key(early)).not.toBe(key(new Date('2026-11-01T04:59:59.000Z')))
      const noStart = { startsAt: null }
      expect(key(early, noStart)).not.toBe(key(new Date('2026-11-01T04:59:59.000Z'), noStart))
    })

    it('reads a series with no zone in UTC', () => {
      const utc = { timeZone: null, startsAt: new Date('2026-11-02T07:00:00Z'), startMinutes: 420 }
      expect(key(new Date('2027-01-29T07:00:00.000Z'), utc)).toBe(
        key(new Date('2027-01-29T23:59:59.999Z'), utc),
      )
    })

    it('finds a yearly rule’s last occurrence up to a year before its end', () => {
      const yearly = { freq: 'yearly', weekdays: null, month: 11, dayOfMonth: 2 } as const
      // Every 2 November at 07:00 New York; the next after 2030 is 2031-11-02T12:00Z.
      expect(key(new Date('2031-11-02T11:59:59.999Z'), yearly)).toBe(
        key(new Date('2030-11-02T12:00:00.000Z'), yearly),
      )
    })

    it('keeps an end at the last instants a Date holds as the instant', () => {
      const last = new Date(8.64e15)
      expect(key(last)).not.toBe(key(new Date(8.64e15 - 1)))
    })

    it('reads an end a century out by its last occurrence too, walking only its last year', () => {
      // 2199-12-31 is a Tuesday: the last slot is Mon 2199-12-30 at 07:00 New York.
      const endOfDay = new Date('2200-01-01T04:59:59.999Z')
      expect(key(new Date('2200-01-01T04:59:59.000Z'))).toBe(key(endOfDay))
      expect(key(new Date('2199-12-30T12:00:00.000Z'))).toBe(key(endOfDay))
      expect(key(new Date('2199-12-30T11:59:59.999Z'))).not.toBe(key(endOfDay))
    })
  })
})

describe('planSync: a master title past the cap is clipped, as imported data (#423)', () => {
  const long = 'g'.repeat(MAX_TITLE_LENGTH + 1)
  const clipped = 'g'.repeat(MAX_TITLE_LENGTH)

  it('on a new series', () => {
    const p = planSync(state({ items: [{ ...GYM, summary: long }] }))

    expect(p.seriesInserts).toHaveLength(1)
    expect(p.seriesInserts[0]!.title).toBe(clipped)
  })

  it('on a changed series', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [{ ...GYM, summary: long }],
        links: map([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]]),
        series: map([['s1', seriesRow('s1')]]),
      }),
    )

    expect(p.seriesUpdates).toEqual([
      { id: 's1', fields: expect.objectContaining({ title: clipped }) },
    ])
  })
})

describe('planSync: what is never written', () => {
  it('marks a target-less active link suppressed, and leaves suppressed, detached and unknown alone', () => {
    const p = planSync(
      state({
        items: [DENTIST, CONFERENCE, GYM, TEAM],
        links: map<LinkRow>([
          ['dentist0001', link('dentist0001')],
          ['conference0001', link('conference0001', { state: 'suppressed' })],
          ['gym0001', link('gym0001', { kind: 'series', state: 'detached', seriesId: 's1' })],
          ['teamsync0001', link('teamsync0001', { kind: 'mystery' })],
        ]),
      }),
    )
    expect(p.links).toEqual([
      expect.objectContaining({
        googleEventId: 'dentist0001',
        state: 'suppressed',
        suppression: 'deleted',
      }),
    ])
    expect(p.unknownKinds).toBe(1)
    expect(p.eventInserts).toEqual([])
    expect(p.seriesInserts).toEqual([])
  })

  it('does nothing for an unchanged etag', () => {
    const p = planSync(
      state({
        items: [DENTIST],
        links: map([['dentist0001', link('dentist0001', { eventId: 'e1', etag: DENTIST.etag! })]]),
        events: map([['e1', event('e1')]]),
      }),
    )
    expect(p.links).toEqual([])
  })
})

describe('planSync: Google changes', () => {
  const dentistLink = link('dentist0001', { eventId: 'e1' })
  const conferenceLink = link('conference0001', { eventId: 'e2' })

  it('rewrites an active event, and deletes an upcoming one Google deleted', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: INCREMENTAL.slice(0, 2),
        links: map([
          ['dentist0001', dentistLink],
          ['conference0001', conferenceLink],
        ]),
        events: map([
          ['e1', event('e1')],
          ['e2', event('e2')],
        ]),
      }),
    )
    expect(p.eventUpdates).toEqual([
      { id: 'e1', fields: expect.objectContaining({ startAt: new Date('2027-01-08T16:00:00Z') }) },
    ])
    expect(p.eventDeletes).toEqual(['e2'])
    expect(linkOf(p, 'conference0001')).toMatchObject({
      state: 'suppressed',
      suppression: 'deleted',
      eventId: null,
    })
    expect(linkOf(p, 'dentist0001')).toMatchObject({ etag: '"3410000000000010"', state: 'active' })
    expect(p.summary).toMatchObject({ updated: 1, removed: 1 })
  })

  it('never rewrites a fixed event or deletes a past one: each link is detached', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: INCREMENTAL.slice(0, 2),
        links: map([
          ['dentist0001', dentistLink],
          ['conference0001', conferenceLink],
        ]),
        events: map([
          ['e1', event('e1', { fixed: true })],
          ['e2', event('e2', { startAt: new Date('2027-01-01T12:00:00Z') })],
        ]),
      }),
    )
    expect(p.eventUpdates).toEqual([])
    expect(p.eventDeletes).toEqual([])
    expect(linkOf(p, 'dentist0001')).toMatchObject({ state: 'detached', eventId: 'e1' })
    expect(linkOf(p, 'conference0001')).toMatchObject({ state: 'detached', eventId: 'e2' })
  })

  it('suppresses an event link whose target vanished between reads', () => {
    const p = planSync(
      state({ items: [INCREMENTAL[0]!], links: map([['dentist0001', dentistLink]]) }),
    )
    expect(linkOf(p, 'dentist0001')).toMatchObject({ state: 'suppressed', suppression: 'deleted' })
    const q = planSync(
      state({
        items: [{ ...CONFERENCE, status: 'cancelled' }],
        links: map([['conference0001', conferenceLink]]),
      }),
    )
    expect(linkOf(q, 'conference0001')).toMatchObject({
      state: 'suppressed',
      suppression: 'deleted',
      eventId: null,
    })
  })

  it('rebuilds a changed series: upcoming loose occurrences go, kept ones and missing slots stay', () => {
    const moved = INCREMENTAL.find((i) => i.id === 'gym0001_20270115T120000Z')!
    const p = planSync(
      state({
        firstSync: false,
        items: INCREMENTAL.filter((i) => i.id!.startsWith('gym')),
        links: map<LinkRow>([
          ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })],
          [
            'gym0001_20270113T120000Z',
            link('gym0001_20270113T120000Z', {
              kind: 'override',
              eventId: 'ov',
              recurringEventId: 'gym0001',
              originalStartAt: new Date('2027-01-13T12:00:00Z'),
            }),
          ],
        ]),
        // Moved an hour in Cybond since the last sync (#474).
        series: map([['s1', seriesRow('s1', { importOffsetMin: 60 })]]),
        events: map([
          ['ov', event('ov', { seriesId: 's1', startAt: new Date('2027-01-13T23:00:00Z') })],
          // Google's 12:00Z slot, where the move put it (#496).
          [
            'slot15',
            event('slot15', { seriesId: 's1', startAt: new Date('2027-01-15T13:00:00Z') }),
          ],
          [
            'fix',
            event('fix', {
              seriesId: 's1',
              fixed: true,
              startAt: new Date('2027-01-18T12:00:00Z'),
            }),
          ],
        ]),
      }),
    )
    expect(p.seriesClears).toEqual(['s1'])
    expect(p.seriesEnds).toEqual([])
    // Written from Google again, the series is back in Google's frame: no offset (#474).
    expect(p.seriesUpdates[0]).toMatchObject({
      id: 's1',
      fields: { until: new Date('2027-03-31T03:59:59Z'), importOffsetMin: 0 },
    })
    // No stamp in the plan: the sync's batch stamps the series row itself (#473).
    expect(p.seriesUpdates[0]!.fields).not.toHaveProperty('updatedAt')
    expect(p.eventDeletes).toEqual(['slot15'])
    expect(p.generations).toHaveLength(1)
    const [generation] = p.generations
    expect(generation).toMatchObject({
      rebuild: true,
      series: {
        id: 's1',
        generatedThrough: null,
        until: new Date('2027-03-31T03:59:59Z'),
        importOffsetMin: 0,
      },
    })
    for (const skipped of ['13', '15']) {
      expect(generation!.skipStartAtMs.has(Date.parse(`2027-01-${skipped}T12:00:00.000Z`))).toBe(
        true,
      )
    }
    const override = linkOf(p, moved.id!)!
    expect(p.eventInserts.find((e) => e.id === override.eventId)).toMatchObject({
      title: 'Gym (legs)',
      seriesId: 's1',
    })
  })

  it('detaches a changed master whose series is fixed, and suppresses one whose series is gone', () => {
    const items = [{ ...GYM, etag: '"new"' }]
    const links = map<LinkRow>([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]])
    const fixed = planSync(
      state({ items, links, series: map([['s1', seriesRow('s1', { fixed: true })]]) }),
    )
    expect(fixed.seriesUpdates).toEqual([])
    expect(linkOf(fixed, 'gym0001')).toMatchObject({ state: 'detached' })
    const gone = planSync(state({ items, links }))
    expect(linkOf(gone, 'gym0001')).toMatchObject({ state: 'suppressed', suppression: 'deleted' })
  })

  it('ends a deleted series (past occurrences stay) and detaches its link; a fixed one is left whole', () => {
    const items = [{ id: 'gym0001', etag: '"x"', status: 'cancelled' }]
    const links = map<LinkRow>([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]])
    const p = planSync(state({ items, links, series: map([['s1', seriesRow('s1')]]) }))
    expect(p.seriesEnds).toEqual(['s1'])
    expect(p.seriesClears).toEqual([])
    expect(p.seriesUpdates).toEqual([{ id: 's1', fields: { until: NOW } }])
    expect(linkOf(p, 'gym0001')).toMatchObject({ state: 'detached', seriesId: 's1' })
    const fixed = planSync(
      state({ items, links, series: map([['s1', seriesRow('s1', { fixed: true })]]) }),
    )
    expect(fixed.seriesEnds).toEqual([])
    expect(linkOf(fixed, 'gym0001')).toMatchObject({ state: 'detached' })
  })

  it('a cancelled override drops its upcoming event and becomes a cancelled slot', () => {
    const p = planSync(
      state({
        items: [
          {
            id: 'gym0001_20270113T120000Z',
            etag: '"c"',
            status: 'cancelled',
            recurringEventId: 'gym0001',
            originalStartTime: { dateTime: '2027-01-13T07:00:00-05:00' },
          },
        ],
        links: map<LinkRow>([
          ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
          [
            'gym0001_20270113T120000Z',
            link('gym0001_20270113T120000Z', {
              kind: 'override',
              eventId: 'ov',
              recurringEventId: 'gym0001',
            }),
          ],
        ]),
        events: map([
          ['ov', event('ov', { seriesId: 's1', startAt: new Date('2027-01-13T12:00:00Z') })],
        ]),
      }),
    )
    expect(p.eventDeletes).toEqual(['ov'])
    expect(linkOf(p, 'gym0001_20270113T120000Z')).toMatchObject({
      kind: 'cancelled',
      seriesId: 's1',
      eventId: null,
    })
    expect(p.summary.removed).toBe(1)
  })

  it('a cancellation or an override after an "All in series" move finds the moved occurrence (#496)', () => {
    const id = 'gym0001_20270113T120000Z'
    const slot = new Date('2027-01-13T12:00:00Z')
    const instance: GoogleEvent = {
      id,
      etag: '"c"',
      recurringEventId: 'gym0001',
      originalStartTime: { dateTime: '2027-01-13T07:00:00-05:00' },
    }
    const planFor = (item: GoogleEvent) =>
      planSync(
        state({
          items: [item],
          links: map<LinkRow>([
            ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
          ]),
          // Moved an hour later in Cybond; a row still at Google's instant is another one.
          series: map([['s1', seriesRow('s1', { importOffsetMin: 60 })]]),
          events: map([
            ['mv', event('mv', { seriesId: 's1', startAt: new Date('2027-01-13T13:00:00Z') })],
            ['other', event('other', { seriesId: 's1', startAt: slot })],
          ]),
        }),
      )

    const cancelled = planFor({ ...instance, status: 'cancelled' })
    expect(cancelled.eventDeletes).toEqual(['mv'])
    expect(linkOf(cancelled, id)).toMatchObject({
      kind: 'cancelled',
      seriesId: 's1',
      originalStartAt: slot,
    })

    const override = planFor({
      ...instance,
      status: 'confirmed',
      summary: 'Gym (late)',
      start: { dateTime: '2027-01-13T10:00:00-05:00' },
      end: { dateTime: '2027-01-13T11:00:00-05:00' },
    })
    expect(override.eventDeletes).toEqual(['mv'])
    expect(override.eventInserts).toEqual([
      expect.objectContaining({ seriesId: 's1', startAt: new Date('2027-01-13T15:00:00Z') }),
    ])
    expect(linkOf(override, id)).toMatchObject({
      kind: 'override',
      state: 'active',
      originalStartAt: slot,
    })
  })

  describe('a cancellation or an override after a rule edit in Cybond (#570)', () => {
    // Google's 07:00 EST slot; the rule edit moved the series to 08:00 (13:00Z).
    const id = 'gym0001_20270113T120000Z'
    const slot = new Date('2027-01-13T12:00:00Z')
    const edited = new Date('2027-01-13T13:00:00Z')
    const instance: GoogleEvent = {
      id,
      etag: '"c"',
      recurringEventId: 'gym0001',
      originalStartTime: { dateTime: '2027-01-13T07:00:00-05:00' },
    }
    const planFor = (item: GoogleEvent, rows: [string, TargetEvent][]) =>
      planSync(
        state({
          items: [item],
          links: map<LinkRow>([
            ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
          ]),
          series: map([['s1', seriesRow('s1', { startMinutes: 480 })]]),
          events: map(rows),
        }),
      )
    const editedRow: [string, TargetEvent] = [
      'ed',
      event('ed', { seriesId: 's1', startAt: edited }),
    ]

    it("cancels the row where the edited rule generates on the slot's day", () => {
      const p = planFor({ ...instance, status: 'cancelled' }, [editedRow])
      expect(p.eventDeletes).toEqual(['ed'])
      expect(linkOf(p, id)).toMatchObject({ kind: 'cancelled', originalStartAt: slot })
    })

    it('replaces that row with the override', () => {
      const p = planFor(
        {
          ...instance,
          status: 'confirmed',
          summary: 'Gym (late)',
          start: { dateTime: '2027-01-13T10:00:00-05:00' },
          end: { dateTime: '2027-01-13T11:00:00-05:00' },
        },
        [editedRow],
      )
      expect(p.eventDeletes).toEqual(['ed'])
      expect(p.eventInserts).toEqual([
        expect.objectContaining({ seriesId: 's1', startAt: new Date('2027-01-13T15:00:00Z') }),
      ])
    })

    it("tries Google's own instant first", () => {
      const p = planFor({ ...instance, status: 'cancelled' }, [
        editedRow,
        ['own', event('own', { seriesId: 's1', startAt: slot })],
      ])
      expect(p.eventDeletes).toEqual(['own'])
    })

    it('reads only the moved slots when the same run rewrites the series from Google', () => {
      // Google moves the master to 09:00 and overrides one instance in one run;
      // the old rule's 08:00 row of that day is fixed. It is not the occurrence:
      // the override is created as when Google sends the two in separate runs.
      const overrideId = 'gym0001_20270113T140000Z'
      const p = planSync(
        state({
          items: [
            {
              ...GYM,
              etag: '"new"',
              start: { dateTime: '2026-11-02T09:00:00-05:00', timeZone: TZ },
              end: { dateTime: '2026-11-02T10:00:00-05:00', timeZone: TZ },
            },
            {
              id: overrideId,
              etag: '"o"',
              status: 'confirmed',
              summary: 'Gym (late)',
              recurringEventId: 'gym0001',
              originalStartTime: { dateTime: '2027-01-13T09:00:00-05:00' },
              start: { dateTime: '2027-01-13T11:00:00-05:00' },
              end: { dateTime: '2027-01-13T12:00:00-05:00' },
            },
          ],
          links: map<LinkRow>([
            ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
          ]),
          series: map([['s1', seriesRow('s1', { startMinutes: 480 })]]),
          events: map([['fx', event('fx', { seriesId: 's1', startAt: edited, fixed: true })]]),
        }),
      )
      expect(p.eventInserts).toEqual([
        expect.objectContaining({ seriesId: 's1', startAt: new Date('2027-01-13T16:00:00Z') }),
      ])
      expect(linkOf(p, overrideId)).toMatchObject({ kind: 'override', state: 'active' })
    })
  })

  it('finds the occurrence the move put in the repeated hour of a fall-back night (#504)', () => {
    // A 00:30 EDT rule moved to 01:30. Before #555 the move's SQL read 01:30 as
    // standard time (06:30Z); the moved rule generates the first (05:30Z).
    const id = 'gym0001_20271107T043000Z'
    const cancelledOn = (startAt: Date) =>
      planSync(
        state({
          items: [
            {
              id,
              etag: '"c"',
              status: 'cancelled',
              recurringEventId: 'gym0001',
              originalStartTime: { dateTime: '2027-11-07T00:30:00-04:00' },
            },
          ],
          links: map<LinkRow>([
            ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
          ]),
          series: map([
            ['s1', seriesRow('s1', { startMinutes: 90, importOffsetMin: 60, timeZone: TZ })],
          ]),
          events: map([['mv', event('mv', { seriesId: 's1', startAt })]]),
        }),
      )

    expect(cancelledOn(new Date('2027-11-07T06:30:00Z')).eventDeletes).toEqual(['mv'])
    expect(cancelledOn(new Date('2027-11-07T05:30:00Z')).eventDeletes).toEqual(['mv'])
  })

  describe("a DST night's cancel takes its own row, never another link's (#513)", () => {
    // The #504 night: the cancelled slot's row can stand at 05:30Z (where the
    // moved rule generates it) or 06:30Z (where the move's SQL put it).
    const id = 'gym0001_20271107T043000Z'
    const generated = new Date('2027-11-07T05:30:00Z')
    const sqlMoved = new Date('2027-11-07T06:30:00Z')
    const cancelWith = (rows: [string, TargetEvent][], links: [string, LinkRow][] = []) =>
      planSync(
        state({
          items: [
            {
              id,
              etag: '"c"',
              status: 'cancelled',
              recurringEventId: 'gym0001',
              originalStartTime: { dateTime: '2027-11-07T00:30:00-04:00' },
            },
          ],
          links: map<LinkRow>([
            ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
            ...links,
          ]),
          series: map([
            ['s1', seriesRow('s1', { startMinutes: 90, importOffsetMin: 60, timeZone: TZ })],
          ]),
          events: map(rows),
        }),
      )
    // Google moved another instance onto the other candidate: its override row.
    const otherOverride: [string, LinkRow] = [
      'gym0001_20271108T053000Z',
      link('gym0001_20271108T053000Z', {
        kind: 'override',
        eventId: 'ov',
        recurringEventId: 'gym0001',
        originalStartAt: new Date('2027-11-08T06:30:00Z'),
      }),
    ]

    it("leaves another link's override at either candidate, listed first or not", () => {
      for (const [ovAt, mvAt] of [
        [generated, sqlMoved],
        [sqlMoved, generated],
      ] as const) {
        const p = cancelWith(
          [
            ['ov', event('ov', { seriesId: 's1', startAt: ovAt })],
            ['mv', event('mv', { seriesId: 's1', startAt: mvAt })],
          ],
          [otherOverride],
        )
        expect(p.eventDeletes).toEqual(['mv'])
      }
    })

    it("tries the candidates in order: the moved rule's instant first", () => {
      const p = cancelWith([
        ['sql', event('sql', { seriesId: 's1', startAt: sqlMoved })],
        ['gen', event('gen', { seriesId: 's1', startAt: generated })],
      ])
      expect(p.eventDeletes).toEqual(['gen'])
    })

    it('removes nothing when only a linked row stands at the candidates', () => {
      const p = cancelWith(
        [['ov', event('ov', { seriesId: 's1', startAt: sqlMoved })]],
        [otherOverride],
      )
      expect(p.eventDeletes).toEqual([])
      expect(linkOf(p, id)).toMatchObject({ kind: 'cancelled', state: 'active' })
    })
  })

  describe('a new override moved onto a regular slot leaves one row there (#520)', () => {
    // Google moves Wednesday's Gym onto Friday's 07:00 EST slot, and the master
    // is unchanged: the run brings the override alone, as an incremental sync does.
    const id = 'gym0001_20270113T120000Z'
    const friday = new Date('2027-01-15T12:00:00Z')
    const overrideOnFriday: GoogleEvent = {
      id,
      etag: '"o"',
      status: 'confirmed',
      summary: 'Gym (moved)',
      recurringEventId: 'gym0001',
      originalStartTime: { dateTime: '2027-01-13T07:00:00-05:00' },
      start: { dateTime: '2027-01-15T07:00:00-05:00' },
      end: { dateTime: '2027-01-15T08:00:00-05:00' },
    }
    const syncWith = (rows: [string, TargetEvent][], links: [string, LinkRow][] = []) =>
      planSync(
        state({
          firstSync: false,
          items: [overrideOnFriday],
          links: map<LinkRow>([
            ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
            ...links,
          ]),
          series: map([['s1', seriesRow('s1')]]),
          events: map([
            ['wed', event('wed', { seriesId: 's1', startAt: new Date('2027-01-13T12:00:00Z') })],
            ...rows,
          ]),
        }),
      )

    it("removes the loose occurrence at the override's instant", () => {
      const p = syncWith([['fri', event('fri', { seriesId: 's1', startAt: friday })]])
      expect(p.eventDeletes).toEqual(['wed', 'fri'])
      expect(p.eventInserts).toEqual([
        expect.objectContaining({ seriesId: 's1', title: 'Gym (moved)', startAt: friday }),
      ])
      expect(linkOf(p, id)).toMatchObject({ kind: 'override', state: 'active' })
      expect(p.summary).toMatchObject({ created: 1, removed: 2 })
    })

    it("keeps a fixed row, another link's row and another series' row there", () => {
      const p = syncWith(
        [
          ['fix', event('fix', { seriesId: 's1', startAt: friday, fixed: true })],
          ['linked', event('linked', { seriesId: 's1', startAt: friday })],
          ['s2-row', event('s2-row', { seriesId: 's2', startAt: friday })],
        ],
        [['elsewhere', link('elsewhere', { kind: 'override', eventId: 'linked' })]],
      )
      expect(p.eventDeletes).toEqual(['wed'])
      expect(p.eventInserts).toHaveLength(1)
    })

    it("keeps another link's row when it is the only row there (#525)", () => {
      const p = syncWith(
        [['linked', event('linked', { seriesId: 's1', startAt: friday })]],
        [['elsewhere', link('elsewhere', { kind: 'override', eventId: 'linked' })]],
      )
      expect(p.eventDeletes).toEqual(['wed'])
    })

    it('keeps a checked-in row there, counted as none removed (#796)', () => {
      const p = syncWith([
        ['fri', event('fri', { seriesId: 's1', startAt: friday, checkedIn: true })],
      ])
      expect(p.eventDeletes).toEqual(['wed'])
      expect(p.eventInserts).toEqual([expect.objectContaining({ startAt: friday })])
      expect(p.summary).toMatchObject({ created: 1, removed: 1 })
    })

    it('removes the loose row behind a fixed row at the same start (#525)', () => {
      const p = syncWith([
        ['fix', event('fix', { seriesId: 's1', startAt: friday, fixed: true })],
        ['fri', event('fri', { seriesId: 's1', startAt: friday })],
      ])
      expect(p.eventDeletes).toEqual(['wed', 'fri'])
    })

    // #798: an override Google moved stays in the check-in of a series the person tracks.
    it.each([true, false])('gives the new override its series’ tracked value (%s)', (tracked) => {
      const p = planSync(
        state({
          firstSync: false,
          items: [overrideOnFriday],
          links: map<LinkRow>([
            ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
          ]),
          series: map([['s1', seriesRow('s1', { tracked })]]),
          events: map([
            ['wed', event('wed', { seriesId: 's1', startAt: new Date('2027-01-13T12:00:00Z') })],
          ]),
        }),
      )
      expect(p.eventInserts).toEqual([expect.objectContaining({ seriesId: 's1', tracked })])
    })

    it('removes every loose row there, a duplicate included (#525)', () => {
      const p = syncWith([
        ['fri', event('fri', { seriesId: 's1', startAt: friday })],
        ['fri2', event('fri2', { seriesId: 's1', startAt: friday })],
      ])
      expect(p.eventDeletes).toEqual(['wed', 'fri', 'fri2'])
      expect(p.summary).toMatchObject({ created: 1, removed: 3 })
    })
  })

  describe('an updated override moved onto a regular slot leaves one row there (#525)', () => {
    // Google had moved Wednesday's Gym to 10:00 EST; it now moves the same
    // override onto Friday's 07:00 EST slot, and the master is unchanged.
    const id = 'gym0001_20270113T120000Z'
    const wednesday = new Date('2027-01-13T12:00:00Z')
    const friday = new Date('2027-01-15T12:00:00Z')
    const overrideLink = link(id, {
      kind: 'override',
      eventId: 'ov',
      recurringEventId: 'gym0001',
      originalStartAt: wednesday,
      etag: '"o1"',
    })
    const movedTo = (start: Date): GoogleEvent => ({
      id,
      etag: '"o2"',
      status: 'confirmed',
      summary: 'Gym (moved)',
      recurringEventId: 'gym0001',
      originalStartTime: { dateTime: '2027-01-13T07:00:00-05:00' },
      start: { dateTime: start.toISOString() },
      end: { dateTime: new Date(start.getTime() + 60 * 60_000).toISOString() },
    })
    const syncWith = (
      rows: [string, TargetEvent][],
      links: [string, LinkRow][] = [],
      ov: Partial<TargetEvent> = {},
      start: Date = friday,
    ) =>
      planSync(
        state({
          firstSync: false,
          items: [movedTo(start)],
          links: map<LinkRow>([
            ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
            [id, overrideLink],
            ...links,
          ]),
          series: map([['s1', seriesRow('s1')]]),
          events: map([
            [
              'ov',
              event('ov', { seriesId: 's1', startAt: new Date('2027-01-13T15:00:00Z'), ...ov }),
            ],
            ...rows,
          ]),
        }),
      )

    it('moves the override and removes the loose occurrence at its new start', () => {
      const p = syncWith([['fri', event('fri', { seriesId: 's1', startAt: friday })]])
      expect(p.eventUpdates).toEqual([
        { id: 'ov', fields: expect.objectContaining({ startAt: friday }) },
      ])
      expect(p.eventDeletes).toEqual(['fri'])
      expect(linkOf(p, id)).toMatchObject({ kind: 'override', state: 'active', etag: '"o2"' })
      expect(p.summary).toMatchObject({ updated: 1, removed: 1 })
    })

    it('removes every loose row there: behind a fixed row, and a duplicate', () => {
      const p = syncWith([
        ['fix', event('fix', { seriesId: 's1', startAt: friday, fixed: true })],
        ['fri', event('fri', { seriesId: 's1', startAt: friday })],
        ['fri2', event('fri2', { seriesId: 's1', startAt: friday })],
      ])
      expect(p.eventDeletes).toEqual(['fri', 'fri2'])
    })

    it('keeps a checked-in row there and removes the loose ones (#813)', () => {
      const p = syncWith([
        ['ci', event('ci', { seriesId: 's1', startAt: friday, checkedIn: true })],
        ['fri', event('fri', { seriesId: 's1', startAt: friday })],
      ])
      expect(p.eventDeletes).toEqual(['fri'])
    })

    it('keeps a lone checked-in row there, counted as none removed (#796)', () => {
      const p = syncWith([
        ['ci', event('ci', { seriesId: 's1', startAt: friday, checkedIn: true })],
      ])
      expect(p.eventDeletes).toEqual([])
      expect(p.eventUpdates).toEqual([
        { id: 'ov', fields: expect.objectContaining({ startAt: friday }) },
      ])
      expect(p.summary).toMatchObject({ updated: 1, removed: 0 })
    })

    it("keeps another link's row when it is the only row there", () => {
      const p = syncWith(
        [['linked', event('linked', { seriesId: 's1', startAt: friday })]],
        [['elsewhere', link('elsewhere', { kind: 'override', eventId: 'linked' })]],
      )
      expect(p.eventDeletes).toEqual([])
      expect(p.eventUpdates).toHaveLength(1)
    })

    it("keeps another series' row and a completed row there", () => {
      const p = syncWith([
        ['s2-row', event('s2-row', { seriesId: 's2', startAt: friday })],
        ['done', event('done', { seriesId: 's1', startAt: friday, status: 'completed' })],
      ])
      expect(p.eventDeletes).toEqual([])
    })

    it('never removes its own row when it stays at its start', () => {
      const p = syncWith([], [], { startAt: friday })
      expect(p.eventUpdates).toHaveLength(1)
      expect(p.eventDeletes).toEqual([])
    })

    describe('a loose row the person moved beside the override in Cybond', () => {
      const userMoved: [string, TargetEvent] = [
        'userMoved',
        event('userMoved', { seriesId: 's1', startAt: friday }),
      ]

      it('stays on an edit that leaves the override where it stands', () => {
        const p = syncWith([userMoved], [], { startAt: friday })
        expect(p.eventUpdates).toEqual([
          { id: 'ov', fields: expect.objectContaining({ title: 'Gym (moved)', startAt: friday }) },
        ])
        expect(p.eventDeletes).toEqual([])
        expect(p.summary).toMatchObject({ updated: 1, removed: 0 })
      })

      it('goes when Google moves the override onto it', () => {
        const p = syncWith([userMoved])
        expect(p.eventDeletes).toEqual(['userMoved'])
      })
    })

    it('removes nothing when the override itself stays (fixed): its link detaches', () => {
      const p = syncWith([['fri', event('fri', { seriesId: 's1', startAt: friday })]], [], {
        fixed: true,
      })
      expect(p.eventUpdates).toEqual([])
      expect(p.eventDeletes).toEqual([])
      expect(linkOf(p, id)).toMatchObject({ state: 'detached' })
    })
  })

  it('removes no occurrence for a cancellation that names no original start', () => {
    const plan = planSync(
      state({
        items: [{ id: 'gym0001_x', etag: '"c"', status: 'cancelled', recurringEventId: 'gym0001' }],
        links: map<LinkRow>([
          ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
        ]),
        series: map([['s1', seriesRow('s1', { importOffsetMin: 60 })]]),
        events: map([['mv', event('mv', { seriesId: 's1' })]]),
      }),
    )
    expect(plan.eventDeletes).toEqual([])
    expect(linkOf(plan, 'gym0001_x')).toMatchObject({ kind: 'cancelled', originalStartAt: null })
  })

  describe('a rebuild leaves each linked row of the series its instant (#475)', () => {
    const LEGS = 'gym0001_20270115T120000Z'
    const at = (iso: string): Date => new Date(iso)
    const master = link('gym0001', { kind: 'series', seriesId: 's1' })
    const override = (id: string, eventId: string, slot: string): LinkRow =>
      link(id, {
        kind: 'override',
        eventId,
        recurringEventId: 'gym0001',
        originalStartAt: at(slot),
      })
    const cancelGone: GoogleEvent = {
      id: 'gone',
      etag: '"gone2"',
      status: 'cancelled',
      recurringEventId: 'gym0001',
      originalStartTime: { dateTime: '2027-01-20T12:00:00Z' },
    }
    const rows = map([
      // A linked row no item touches: it stays where it stands.
      ['ov', event('ov', { seriesId: 's1', startAt: at('2027-01-13T23:00:00Z') })],
      // A linked row Google cancels in this run: the batch deletes it.
      ['ov-gone', event('ov-gone', { seriesId: 's1', startAt: at('2027-01-20T13:00:00Z') })],
      // A loose row (the clear removes it), and another series' linked row.
      ['loose', event('loose', { seriesId: 's1', startAt: at('2027-01-18T12:00:00Z') })],
      ['other', event('other', { seriesId: 's2', startAt: at('2027-01-19T12:00:00Z') })],
    ])
    const starts = (p: ReturnType<typeof planSync>): string[] =>
      [...p.generations[0]!.keptStartAtMs].map((ms) => new Date(ms).toISOString()).sort()

    it('where a kept row stands, where Google moves an override, and none a cancel deletes', () => {
      const p = planSync(
        state({
          firstSync: false,
          items: [...INCREMENTAL.filter((i) => i.id!.startsWith('gym')), cancelGone],
          links: map<LinkRow>([
            ['gym0001', master],
            ['kept', override('kept', 'ov', '2027-01-13T12:00:00Z')],
            ['gone', override('gone', 'ov-gone', '2027-01-20T12:00:00Z')],
            [LEGS, override(LEGS, 'ov15', '2027-01-15T12:00:00Z')],
            ['elsewhere', link('elsewhere', { eventId: 'other' })],
          ]),
          series: map([['s1', seriesRow('s1')]]),
          events: new Map([
            ...rows,
            ['ov15', event('ov15', { seriesId: 's1', startAt: at('2027-01-15T12:00:00Z') })],
          ]),
        }),
      )
      expect(p.generations).toMatchObject([{ rebuild: true, series: { id: 's1' } }])
      expect(p.eventDeletes).toEqual(['ov-gone'])
      // The legs override moves from 12:00Z to 12:30Z in the same batch.
      expect(starts(p)).toEqual(['2027-01-13T23:00:00.000Z', '2027-01-15T12:30:00.000Z'])
    })

    it("not where a completed linked row stands: only pending rows, as a rule edit's read (#520)", () => {
      const p = planSync(
        state({
          firstSync: false,
          items: [{ ...GYM, etag: '"new"' }],
          links: map<LinkRow>([
            ['gym0001', master],
            ['kept', override('kept', 'ov', '2027-01-13T12:00:00Z')],
            ['done', override('done', 'ov-done', '2027-01-22T12:00:00Z')],
          ]),
          series: map([['s1', seriesRow('s1')]]),
          events: new Map([
            ...rows,
            [
              'ov-done',
              event('ov-done', {
                seriesId: 's1',
                status: 'completed',
                startAt: at('2027-01-22T13:00:00Z'),
              }),
            ],
          ]),
        }),
      )
      expect(p.generations).toMatchObject([{ rebuild: true, series: { id: 's1' } }])
      expect(starts(p)).toEqual(['2027-01-13T23:00:00.000Z'])
    })

    it('where an override the same run inserts stands', () => {
      const p = planSync(
        state({
          firstSync: false,
          items: INCREMENTAL.filter((i) => i.id!.startsWith('gym')),
          links: map<LinkRow>([
            ['gym0001', master],
            ['kept', override('kept', 'ov', '2027-01-13T12:00:00Z')],
          ]),
          series: map([['s1', seriesRow('s1')]]),
          events: rows,
        }),
      )
      const legs = linkOf(p, LEGS)!
      expect(p.eventInserts.find((e) => e.id === legs.eventId)).toMatchObject({ seriesId: 's1' })
      expect(starts(p)).toEqual(['2027-01-13T23:00:00.000Z', '2027-01-15T12:30:00.000Z'])
    })
  })

  it('updates a live override, keeps a fixed slot (suppressed override), and detaches a fixed override', () => {
    const master = link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })
    const item = INCREMENTAL.find((i) => i.id === 'gym0001_20270115T120000Z')!
    const update = planSync(
      state({
        items: [item],
        links: map<LinkRow>([
          ['gym0001', master],
          [
            item.id!,
            link(item.id!, { kind: 'override', eventId: 'ov', recurringEventId: 'gym0001' }),
          ],
        ]),
        events: map([['ov', event('ov', { seriesId: 's1' })]]),
      }),
    )
    expect(update.eventUpdates).toEqual([
      { id: 'ov', fields: expect.objectContaining({ title: 'Gym (legs)' }) },
    ])
    const fixedSlot = planSync(
      state({
        items: [item],
        links: map<LinkRow>([['gym0001', master]]),
        events: map([
          [
            'f',
            event('f', { seriesId: 's1', fixed: true, startAt: new Date('2027-01-15T12:00:00Z') }),
          ],
        ]),
      }),
    )
    expect(fixedSlot.eventInserts).toEqual([])
    expect(linkOf(fixedSlot, item.id!)).toMatchObject({
      kind: 'override',
      state: 'suppressed',
      suppression: 'match',
      eventId: null,
    })
    const fixedOverride = planSync(
      state({
        items: [{ ...item, status: 'cancelled' }],
        links: map<LinkRow>([
          ['gym0001', master],
          [
            item.id!,
            link(item.id!, { kind: 'override', eventId: 'ov', recurringEventId: 'gym0001' }),
          ],
        ]),
        events: map([['ov', event('ov', { seriesId: 's1', fixed: true })]]),
      }),
    )
    expect(linkOf(fixedOverride, item.id!)).toMatchObject({ state: 'detached', eventId: 'ov' })
  })

  it('a checked-in occurrence at an override or cancellation slot is held, not deleted (#813)', () => {
    const master = link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })
    const item = INCREMENTAL.find((i) => i.id === 'gym0001_20270115T120000Z')!
    const slot = new Date('2027-01-15T12:00:00Z')
    for (const status of ['confirmed', 'cancelled'] as const) {
      const p = planSync(
        state({
          items: [{ ...item, status }],
          links: map<LinkRow>([['gym0001', master]]),
          events: map([['ci', event('ci', { seriesId: 's1', startAt: slot, checkedIn: true })]]),
        }),
      )
      expect(p.eventDeletes, status).toEqual([])
      expect(p.eventInserts, status).toEqual([])
    }
  })

  it('of two rows at one slot, the checked-in one holds it, so the loose row beside it is not deleted (#813)', () => {
    const master = link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })
    const item = INCREMENTAL.find((i) => i.id === 'gym0001_20270115T120000Z')!
    const slot = new Date('2027-01-15T12:00:00Z')
    // The loose row is listed first: only the preference picks the checked-in one.
    const p = planSync(
      state({
        items: [item],
        links: map<LinkRow>([['gym0001', master]]),
        events: map([
          ['loose', event('loose', { seriesId: 's1', startAt: slot })],
          ['ci', event('ci', { seriesId: 's1', startAt: slot, checkedIn: true })],
        ]),
      }),
    )
    expect(p.eventDeletes).not.toContain('ci')
    expect(p.eventInserts).toEqual([])
    expect(linkOf(p, item.id!)).toMatchObject({ kind: 'override', state: 'suppressed' })
  })

  it.each([
    ['a completed row', 'completed', NOW],
    // The run's `now` lies weeks past the row: older than the occurrence read's window.
    ['a pending row older than the window', 'pending', new Date('2027-03-01T00:00:00Z')],
  ] as const)(
    '%s at the slot holds it: the override is suppressed, a cancellation keeps it (#420)',
    (_label, status, now) => {
      const item = INCREMENTAL.find((i) => i.id === 'gym0001_20270115T120000Z')!
      const at = {
        now,
        links: map<LinkRow>([
          ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
        ]),
        events: map([
          ['h', event('h', { seriesId: 's1', startAt: new Date('2027-01-15T12:00:00Z'), status })],
        ]),
      }
      const override = planSync(state({ ...at, items: [item] }))
      expect(override.eventInserts).toEqual([])
      expect(override.eventDeletes).toEqual([])
      expect(linkOf(override, item.id!)).toMatchObject({
        kind: 'override',
        state: 'suppressed',
        suppression: 'match',
        eventId: null,
      })
      const cancel = planSync(state({ ...at, items: [{ ...item, status: 'cancelled' }] }))
      expect(cancel.eventDeletes).toEqual([])
      expect(linkOf(cancel, item.id!)).toMatchObject({ kind: 'cancelled', seriesId: 's1' })
    },
  )

  it('a held row holds its slot even beside a changeable row at the same instant (#420)', () => {
    const item = INCREMENTAL.find((i) => i.id === 'gym0001_20270115T120000Z')!
    const slot = new Date('2027-01-15T12:00:00Z')
    const links = map<LinkRow>([
      ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
    ])
    for (const held of [{ status: 'completed' as const }, { fixed: true }]) {
      // The changeable row comes first: a pending row the person dragged onto the slot.
      const events = map([
        ['dragged', event('dragged', { seriesId: 's1', startAt: slot })],
        ['held', event('held', { seriesId: 's1', startAt: slot, ...held })],
      ])
      const p = planSync(state({ items: [item], links, events }))
      expect(p.eventDeletes).toEqual([])
      expect(p.eventInserts).toEqual([])
      expect(linkOf(p, item.id!)).toMatchObject({ state: 'suppressed', eventId: null })
    }
  })

  it.each([
    ['fixed', { fixed: true }],
    ['completed', { status: 'completed' as const }],
  ])(
    'a cancellation leaves a changeable row standing beside a %s one at its slot (known limit, #577, #587, #300)',
    (_label, held) => {
      // Which of the two is the slot's own row needs each row's original slot
      // (#300): the held row is taken, and the changeable pending row stays. The
      // sync reads both for a cancellation: a fixed or upcoming completed row through the
      // occurrence read (#880), an older one through the slot read (`needsSlot`, #587).
      const item = INCREMENTAL.find((i) => i.id === 'gym0001_20270115T120000Z')!
      const slot = new Date('2027-01-15T12:00:00Z')
      const links = map<LinkRow>([
        ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
      ])
      const events = map([
        ['pending', event('pending', { seriesId: 's1', startAt: slot })],
        ['held', event('held', { seriesId: 's1', startAt: slot, ...held })],
      ])
      const cancelled = { ...item, status: 'cancelled' }
      expect(needsSlot(cancelled, undefined)).toBe(true)
      const p = planSync(state({ items: [cancelled], links, events }))
      expect(p.eventDeletes).toEqual([])
      expect(p.eventUpdates).toEqual([])
      expect(linkOf(p, item.id!)).toMatchObject({
        kind: 'cancelled',
        state: 'active',
        seriesId: 's1',
        eventId: null,
      })
    },
  )

  describe('a held row at a slot changes the plan of no child needsSlot leaves out (#577, #587)', () => {
    // sync.ts reads the series' rows of any status and age once per run, at
    // every instant `seriesOccurrenceStarts` names for each child `needsSlot`
    // selects. A held row there that the occurrence read leaves out (one older
    // than it, completed or pending; it lists every status since #880) may
    // change only those children's plans: for any other
    // child it would be in the state or not depending on which other children
    // the run lists. Every instant `applyChild` tries is among those it reads
    // at, so a child it selects always sees its own slot's rows.
    const item = INCREMENTAL.find((i) => i.id === 'gym0001_20270115T120000Z')!
    const original = instantOf(item.originalStartTime, TZ)!
    const master = link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })
    // Google changed the master's rule: this run rewrites the series.
    const changedMaster = INCREMENTAL.find((i) => i.id === 'gym0001')!
    const own = event('own', { seriesId: 's1' })
    // Each case plans every link shape twice per slot, and the rewrite case
    // regenerates the series each time: about 4 s on CI under coverage.
    const PROPERTY_TIMEOUT_MS = 30_000
    const links: (LinkRow | undefined)[] = [undefined]
    for (const kind of [...GOOGLE_LINK_KINDS, 'unknown'])
      for (const linkState of GOOGLE_LINK_STATES)
        for (const etag of [item.etag!, '"old"'])
          for (const target of [true, false]) {
            const byEvent = !['series', 'cancelled', 'fallback'].includes(kind)
            links.push(
              link(item.id!, {
                kind,
                state: linkState,
                etag,
                recurringEventId: 'gym0001',
                eventId: target && byEvent ? own.id : null,
                seriesId: target && !byEvent ? 's2' : null,
              }),
            )
          }

    it.each([
      ['one candidate', seriesRow('s1'), [], 1],
      // Moved to 08:00 by a rule edit in Cybond: Google's 07:00, then 08:00 (#570).
      ['a rule edit in Cybond', seriesRow('s1', { startMinutes: 480 }), [], 2],
      // Moved an hour by "All in series" (#496), then to 09:00 by a rule edit.
      [
        'a move and a rule edit in Cybond',
        seriesRow('s1', { importOffsetMin: 60, startMinutes: 540 }),
        [],
        2,
      ],
      // The plan tries only the moved slots of a series it rewrites; the read
      // still covers the rule's own instant, where nothing it finds may count.
      [
        'a series the same run rewrites from Google',
        seriesRow('s1', { startMinutes: 480 }),
        [changedMaster],
        2,
      ],
    ] as const)(
      '%s',
      (_label, series, masters, candidateCount) => {
        const candidates = seriesOccurrenceStarts(series, original)
        expect(candidates).toHaveLength(candidateCount)
        const loose = candidates.map((at, i) =>
          event(`loose-${i}`, { seriesId: 's1', startAt: at }),
        )
        // The run's `now` lies weeks past the old row: older than the occurrence read.
        const OLD_NOW = new Date('2027-03-01T00:00:00Z')
        const helds = [
          ['upcoming completed', 'completed', NOW],
          ['old completed', 'completed', OLD_NOW],
          ['old pending', 'pending', OLD_NOW],
        ] as const
        for (const [heldLabel, status, now] of helds) {
          const plan = (
            childStatus: string,
            childLink: LinkRow | undefined,
            rows: readonly TargetEvent[],
          ) =>
            planSync(
              state({
                now,
                items: [...masters, { ...item, status: childStatus }],
                links: map<LinkRow>([
                  ['gym0001', master],
                  ...(childLink ? [[item.id!, childLink] as [string, LinkRow]] : []),
                ]),
                series: map([['s1', series]]),
                events: map([own, ...rows].map((r) => [r.id, r] as [string, TargetEvent])),
                newId: () => 'new',
              }),
            )
          for (const childStatus of ['confirmed', 'cancelled'])
            for (const childLink of links) {
              const selected = needsSlot({ ...item, status: childStatus }, childLink)
              let changed = false
              for (const [k, at] of candidates.entries())
                for (const base of [[], loose]) {
                  const held = event('held', { seriesId: 's1', startAt: at, status })
                  const withHeld = plan(childStatus, childLink, [...base, held])
                  const without = plan(childStatus, childLink, base)
                  const label = `${heldLabel} at candidate ${k}, ${base.length} loose: ${childStatus} ${childLink?.kind} ${childLink?.state} ${childLink?.etag} ${childLink?.eventId}`
                  // An upcoming row is in the occurrence read of a series this run rewrites,
                  // so its own plan reads it too: only the child's plan is under test there.
                  const rewritten = masters.length > 0 && now === NOW
                  if (!selected && !rewritten) expect(withHeld, label).toEqual(without)
                  else changed ||= JSON.stringify(withHeld) !== JSON.stringify(without)
                }
              // Not vacuous: a new override always looks its slot up, and so does a
              // new cancellation, which only a held row it may not delete can stop.
              const probe = childLink === undefined
              if (
                probe &&
                (childStatus === 'confirmed' || (status === 'completed' && now === NOW))
              ) {
                expect(changed, `${heldLabel}: ${childStatus} with no link`).toBe(true)
              }
            }
        }
      },
      PROPERTY_TIMEOUT_MS,
    )
  })

  it('ignores a child whose master is unknown, dead or has lost its series', () => {
    const child = INCREMENTAL.find((i) => i.id === 'gym0001_20270115T120000Z')!
    for (const master of [
      undefined,
      link('gym0001', { kind: 'series', state: 'suppressed' }),
      link('gym0001', { kind: 'event', eventId: 'e1' }),
    ]) {
      const p = planSync(
        state({ items: [child], links: master ? map([['gym0001', master]]) : new Map() }),
      )
      expect(p.links).toEqual([])
    }
  })

  it('changes kind: an event that gains a rule becomes a series; a series whose rule Cybond cannot repeat becomes a fallback', () => {
    const gained = planSync(
      state({
        items: [{ ...GYM }],
        links: map([['gym0001', link('gym0001', { eventId: 'e1' })]]),
        events: map([['e1', event('e1')]]),
      }),
    )
    expect(gained.eventDeletes).toEqual(['e1'])
    expect(linkOf(gained, 'gym0001')).toMatchObject({ kind: 'series', eventId: null })
    const lost = planSync(
      state({
        items: [{ ...TEAM, id: 'gym0001' }],
        links: map<LinkRow>([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]]),
        series: map([['s1', seriesRow('s1')]]),
        expansions: [{ masterId: 'gym0001', ...expansionWindow(NOW), full: true, instances: [] }],
      }),
    )
    expect(lost.seriesEnds).toEqual(['s1'])
    expect(lost.seriesClears).toEqual([])
    expect(linkOf(lost, 'gym0001')).toMatchObject({ kind: 'fallback', seriesId: null })
    const fixed = planSync(
      state({
        items: [{ ...GYM }],
        links: map([['gym0001', link('gym0001', { eventId: 'e1' })]]),
        events: map([['e1', event('e1', { fixed: true })]]),
      }),
    )
    expect(linkOf(fixed, 'gym0001')).toMatchObject({ kind: 'event', state: 'detached' })
    const flattened = planSync(
      state({
        items: [DENTIST],
        links: map<LinkRow>([
          ['dentist0001', link('dentist0001', { kind: 'cancelled', seriesId: 's9' })],
        ]),
      }),
    )
    expect(linkOf(flattened, 'dentist0001')).toMatchObject({ kind: 'event' })
    const stuck = planSync(
      state({
        items: [DENTIST],
        links: map<LinkRow>([
          ['dentist0001', link('dentist0001', { kind: 'series', seriesId: 's1' })],
        ]),
        series: map([['s1', seriesRow('s1', { fixed: true })]]),
      }),
    )
    expect(linkOf(stuck, 'dentist0001')).toMatchObject({ kind: 'series', state: 'detached' })
  })
})

describe('planSync: fallback masters', () => {
  const { from, through } = expansionWindow(NOW)
  const master = link('teamsync0001', {
    kind: 'fallback',
    expandedThrough: new Date('2027-01-20T00:00:00Z'),
  })
  const instanceLink = (id: string, eventId: string, at: string, fields: Partial<LinkRow> = {}) =>
    link(id, {
      kind: 'instance',
      eventId,
      recurringEventId: 'teamsync0001',
      originalStartAt: new Date(at),
      ...fields,
    })
  const instance = (id: string, at: string, etag = '"i"'): GoogleEvent => ({
    id,
    etag,
    status: 'confirmed',
    summary: 'Team sync',
    recurringEventId: 'teamsync0001',
    originalStartTime: { dateTime: at },
    start: { dateTime: at },
    end: { dateTime: at },
  })

  it('slides the window: only new instances are added, and the mark moves', () => {
    const p = planSync(
      state({
        firstSync: false,
        links: map<LinkRow>([
          ['teamsync0001', master],
          ['a', instanceLink('a', 'ea', '2027-01-19T15:00:00Z', { etag: '"i"' })],
        ]),
        expansions: [
          {
            masterId: 'teamsync0001',
            from: master.expandedThrough!,
            through,
            full: false,
            instances: [
              instance('a', '2027-01-19T15:00:00Z'),
              instance('b', '2027-02-02T15:00:00Z'),
            ],
          },
          { masterId: 'nobody', from, through, full: false, instances: [] },
        ],
      }),
    )
    expect(linkOf(p, 'teamsync0001')).toMatchObject({ expandedThrough: through })
    expect(linkOf(p, 'b')).toMatchObject({ kind: 'instance' })
    expect(linkOf(p, 'a')).toBeUndefined()
  })

  it('a changed master re-expands: instances gone from the window are removed, others kept', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [{ ...TEAM, etag: '"new"' }],
        links: map<LinkRow>([
          ['teamsync0001', master],
          ['a', instanceLink('a', 'ea', '2027-01-19T15:00:00Z')],
          ['b', instanceLink('b', 'eb', '2027-01-26T15:00:00Z')],
          ['old', instanceLink('old', 'eo', '2026-11-01T15:00:00Z')],
          ['past', instanceLink('past', 'ep', '2027-01-04T15:00:00Z')],
        ]),
        events: map([
          ['ea', event('ea')],
          ['eb', event('eb')],
          ['ep', event('ep', { startAt: new Date('2027-01-04T15:00:00Z') })],
        ]),
        expansions: [
          {
            masterId: 'teamsync0001',
            from,
            through,
            full: true,
            instances: [instance('a', '2027-01-19T16:00:00Z', '"i2"')],
          },
        ],
      }),
    )
    expect(p.eventUpdates.map((u) => u.id)).toEqual(['ea'])
    expect(p.eventDeletes).toEqual(['eb'])
    expect(linkOf(p, 'b')).toMatchObject({ state: 'suppressed', eventId: null })
    expect(linkOf(p, 'past')).toMatchObject({ state: 'detached' })
    expect(linkOf(p, 'old')).toBeUndefined()
  })

  it('a deleted fallback master removes its upcoming instances and is suppressed', () => {
    const p = planSync(
      state({
        items: [{ id: 'teamsync0001', etag: '"d"', status: 'cancelled' }],
        links: map<LinkRow>([
          ['teamsync0001', master],
          ['a', instanceLink('a', 'ea', '2027-01-19T15:00:00Z')],
        ]),
        events: map([['ea', event('ea')]]),
      }),
    )
    expect(p.eventDeletes).toEqual(['ea'])
    expect(linkOf(p, 'teamsync0001')).toMatchObject({ state: 'suppressed', suppression: 'deleted' })
  })

  it('applies a changed or cancelled instance listed on its own, and ignores a cancelled unknown one', () => {
    const p = planSync(
      state({
        items: [
          instance('a', '2027-01-19T17:00:00Z', '"moved"'),
          { ...instance('b', '2027-01-26T15:00:00Z', '"gone"'), status: 'cancelled' },
          { ...instance('c', '2027-02-02T15:00:00Z', '"gone"'), status: 'cancelled' },
          { id: 'd', etag: '"x"', recurringEventId: 'teamsync0001' },
          instance('e', '2027-02-09T15:00:00Z'),
        ],
        links: map<LinkRow>([
          ['teamsync0001', { ...master, etag: TEAM.etag! }],
          ['a', instanceLink('a', 'ea', '2027-01-19T15:00:00Z')],
          ['b', instanceLink('b', 'eb', '2027-01-26T15:00:00Z')],
        ]),
        events: map([
          ['ea', event('ea')],
          ['eb', event('eb')],
        ]),
        expansions: [
          {
            masterId: 'teamsync0001',
            from,
            through,
            full: false,
            instances: [instance('e', '2027-02-09T15:00:00Z')],
          },
        ],
      }),
    )
    expect(p.eventUpdates.map((u) => u.id)).toEqual(['ea'])
    expect(p.eventDeletes).toEqual(['eb'])
    expect(linkOf(p, 'c')).toBeUndefined()
    expect(linkOf(p, 'd')).toBeUndefined()
    expect(p.eventInserts).toHaveLength(1)
  })
})

describe('generationOptions and withGenerations', () => {
  const series = seriesRow('s1')
  const window = ruleEditWindow(NOW, series)
  const skipStartAtMs = new Set([1])
  const keptStartAtMs = new Set([2])

  it('a new series skips fixed days and Google slots; a rebuild also replaces its loose rows', () => {
    const none = new Set<number>()
    expect(
      generationOptions(
        { series, window, skipStartAtMs, keptStartAtMs: none, rebuild: false },
        NOW,
      ),
    ).toEqual({ sharingChoices: 'afterwards', skipFixedDays: true, skipStartAtMs })
    expect(
      generationOptions({ series, window, skipStartAtMs, keptStartAtMs: none, rebuild: true }, NOW),
    ).toEqual({
      sharingChoices: 'afterwards',
      skipFixedDays: true,
      skipStartAtMs,
      skipStartedDay: true,
      replacing: { after: NOW, keepFixed: true, keptStartAtMs: none },
    })
  })

  it('leaves the instants of the linked rows the batch keeps to them, in both shapes (#475)', () => {
    // A rebuild reads those rows as removed, as the series clear spares them.
    expect(
      generationOptions({ series, window, skipStartAtMs, keptStartAtMs, rebuild: true }, NOW),
    ).toMatchObject({ skipStartAtMs, replacing: { after: NOW, keepFixed: true, keptStartAtMs } })
    // A new series has no rows to read: its kept ones are the overrides the batch inserts.
    expect(
      generationOptions({ series, window, skipStartAtMs, keptStartAtMs, rebuild: false }, NOW),
    ).toEqual({ sharingChoices: 'afterwards', skipFixedDays: true, skipStartAtMs: new Set([1, 2]) })
  })

  it('appends the generated rows and stores each series mark on its insert or update', () => {
    const mark = new Date('2027-03-02T00:00:00Z')
    const plan = planSync(
      state({
        items: [
          { ...GYM, id: 'new0001' },
          { ...GYM, etag: '"new"' },
        ],
        links: map<LinkRow>([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]]),
        series: map([['s1', series]]),
      }),
    )
    const newId = plan.seriesInserts[0]!.id!
    const row = { userId: 'u1', seriesId: 's1', title: 'Gym', startAt: NOW, endAt: NOW }
    const out = withGenerations(
      plan,
      new Map([
        [newId, { rows: [], generatedThrough: mark }],
        ['s1', { rows: [row], generatedThrough: mark }],
      ]),
    )
    expect(out.seriesInserts[0]!.generatedThrough).toEqual(mark)
    expect(out.seriesUpdates[0]!.fields.generatedThrough).toEqual(mark)
    expect(out.eventInserts).toEqual([...plan.eventInserts, row])
    const untouched = withGenerations(plan, new Map())
    expect(untouched.seriesInserts[0]!.generatedThrough).toBeNull()
    expect(untouched.seriesUpdates[0]!.fields).not.toHaveProperty('generatedThrough')
  })
})

describe('a Google update never loosens a session', () => {
  const at = (iso: string): Date => new Date(iso)
  const dayOf = (iso: string): string => [...localDayKeys(TZ, [at(iso).getTime()])][0]!
  const note = (id: string, shared: boolean) => ({ id, kind: 'note' as const, text: id, shared })
  const master = link('gym0001', { kind: 'series', seriesId: 's1' })
  const s1 = (
    id: string,
    iso: string,
    fields: Partial<TargetEvent> = {},
  ): [string, TargetEvent] => [
    id,
    event(id, { seriesId: 's1', startAt: at(iso), endAt: at(iso), ...fields }),
  ]
  const shared = { visibility: 'public', locationVisible: true, descriptionVisible: true } as const
  const rebuilt = (): ReturnType<typeof planSync> =>
    planSync(
      state({
        firstSync: false,
        items: [{ ...GYM, etag: '"new"' }],
        links: map<LinkRow>([
          ['gym0001', master],
          [
            'ov',
            link('ov', {
              kind: 'override',
              eventId: 'linked',
              recurringEventId: 'gym0001',
              originalStartAt: at('2027-01-25T12:00:00Z'),
            }),
          ],
        ]),
        series: map([['s1', seriesRow('s1')]]),
        events: new Map<string, TargetEvent>([
          // Two loose rows on one local day: the floor is the strictest of each field.
          s1('busy', '2027-01-11T12:00:00Z', {
            visibility: 'busy',
            locationVisible: true,
            descriptionVisible: true,
            details: [note('n1', true), note('n2', true)],
          }),
          s1('friends', '2027-01-11T23:00:00Z', {
            visibility: 'friends',
            locationVisible: false,
            descriptionVisible: false,
            details: [note('n1', true), null, 'text', { id: 7, shared: true }, note('n3', false)],
          }),
          s1('third', '2027-01-11T20:00:00Z', {
            ...shared,
            locationVisible: false,
            details: [note('n1', true)],
          }),
          // Stored details that are no list share no block.
          s1('malformed', '2027-01-22T12:00:00Z', { ...shared, details: 'oops' }),
          // A row read without its sharing sets no floor.
          s1('unread', '2027-01-13T12:00:00Z'),
          // The rows the clear keeps set a floor too, and their days are kept.
          s1('done', '2027-01-15T12:00:00Z', { ...shared, status: 'completed' }),
          s1('checked', '2027-01-18T12:00:00Z', { ...shared, checkedIn: true }),
          s1('fixed', '2027-01-20T12:00:00Z', { ...shared, fixed: true }),
          // Neither does a started, linked, unplaced or other series' row.
          s1('past', '2027-01-04T12:00:00Z', shared),
          s1('linked', '2027-01-25T12:00:00Z', shared),
          s1('unplaced', '2027-01-27T12:00:00Z', { ...shared, startAt: null }),
          [
            'other',
            event('other', { ...shared, seriesId: 's2', startAt: at('2027-01-29T12:00Z') }),
          ],
        ]),
      }),
    )

  it('orders the levels loosest first: the stricter of two always wins', () => {
    expect(stricterVisibility('public', 'friends')).toBe('friends')
    expect(stricterVisibility('busy', 'friends')).toBe('busy')
    expect(stricterVisibility('private', 'busy')).toBe('private')
    expect(stricterVisibility('public', 'public')).toBe('public')
  })

  it("reads Google's private and confidential flags as private, and nothing else", () => {
    expect(googlePrivacy({ visibility: 'private' })).toEqual({ visibility: 'private' })
    expect(googlePrivacy({ visibility: 'confidential' })).toEqual({ visibility: 'private' })
    expect(googlePrivacy({ visibility: 'default' })).toEqual({})
    expect(googlePrivacy({ visibility: 'public' })).toEqual({})
    expect(googlePrivacy({})).toEqual({})
    expect(eventFields({ ...DENTIST, visibility: 'confidential' }, TZ)).toMatchObject({
      visibility: 'private',
    })
    expect(eventFields(DENTIST, TZ)).not.toHaveProperty('visibility')
  })

  it("makes a series private when Google marks its master so, and leaves it when it doesn't", () => {
    const update = (item: GoogleEvent): SyncPlan['seriesUpdates'] =>
      planSync(
        state({
          firstSync: false,
          items: [item],
          links: map<LinkRow>([['gym0001', master]]),
          series: map([['s1', seriesRow('s1', { visibility: 'public' })]]),
        }),
      ).seriesUpdates
    expect(update({ ...GYM, etag: '"new"', visibility: 'private' })[0]!.fields).toMatchObject({
      visibility: 'private',
    })
    expect(update({ ...GYM, etag: '"new"' })[0]!.fields).not.toHaveProperty('visibility')
  })

  it('floors each upcoming local day of a rebuilt series at the strictest row that stood there', () => {
    const [generation] = rebuilt().generations
    expect(generation).toMatchObject({ rebuild: true, series: { id: 's1' } })
    const open = { ...shared, sharedBlockIds: new Set<string>() }
    expect(generation!.floors).toEqual(
      new Map([
        [
          dayOf('2027-01-11T12:00:00Z'),
          {
            visibility: 'busy',
            locationVisible: false,
            descriptionVisible: false,
            sharedBlockIds: new Set(['n1']),
          },
        ],
        // The completed, checked-in and fixed rows the clear keeps count too.
        [dayOf('2027-01-15T12:00:00Z'), open],
        [dayOf('2027-01-18T12:00:00Z'), open],
        [dayOf('2027-01-20T12:00:00Z'), open],
        [dayOf('2027-01-22T12:00:00Z'), open],
      ]),
    )
  })

  it('keeps the time of day of each row the clear keeps, so no second row lands on one', () => {
    const [generation] = rebuilt().generations
    const kept = ['2027-01-15T12:00:00Z', '2027-01-18T12:00:00Z', '2027-01-20T12:00:00Z'].map(
      (iso) => ({ startAt: new Date(iso), slot: 0 }),
    )
    expect(generation!.newZoneKeptSlots).toEqual(kept)
    expect(generationOptions(generation!, NOW)).toMatchObject({ keptSlotStarts: kept })
    // None of them covers its whole day: another time of the day still generates.
    expect(generation!.newZoneKeptDays).toEqual(new Set())
    // Each stands on a day the rule repeats, so generation's skip holds its one row back.
    expect(generation!.offRuleKept).toEqual([])
  })

  it('keeps the whole day of a kept all-day row, at every time of it', () => {
    const midnight = '2027-01-15T05:00:00Z'
    const [generation] = planSync(
      state({
        firstSync: false,
        items: [{ ...GYM, etag: '"new"' }],
        links: map<LinkRow>([['gym0001', master]]),
        series: map([['s1', seriesRow('s1')]]),
        events: new Map([s1('fixed', midnight, { ...shared, allDay: true, fixed: true })]),
      }),
    ).generations
    const days = new Set([dayOf(midnight)])
    expect(generation!.newZoneKeptDays).toEqual(days)
    expect(generation!.newZoneKeptSlots).toEqual([])
    const options = generationOptions(generation!, NOW)
    expect(options).toMatchObject({ skipLocalDays: days })
    expect(options).not.toHaveProperty('keptSlotStarts')
  })

  it('a new series carries neither: it has no rows to replace', () => {
    const plan = planSync(state({ items: [GYM] }))
    expect(plan.generations[0]).toMatchObject({ rebuild: false })
    expect(plan.generations[0]).not.toHaveProperty('floors')
    expect(plan.generations[0]).not.toHaveProperty('offRuleKept')
  })

  describe('a weekday move beside a kept session the person made private', () => {
    // Stored Monday, Wednesday and Friday; Google moves the rule to Tuesday and Thursday.
    const TUE_THU: GoogleEvent = {
      ...GYM,
      etag: '"new"',
      start: { dateTime: '2026-11-03T07:00:00-05:00', timeZone: TZ },
      end: { dateTime: '2026-11-03T08:00:00-05:00', timeZone: TZ },
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU,TH'],
    }
    const hidden = { ...shared, visibility: 'private', locationVisible: false } as const
    const generated = (iso: string) => ({
      userId: 'u1',
      seriesId: 's1',
      seriesSlot: 0,
      title: 'Gym',
      startAt: at(iso),
      endAt: at(iso),
      ...shared,
      details: [],
    })
    const mark = { generatedThrough: at('2027-03-02T00:00:00Z') }

    it.each([
      ['checked in', { checkedIn: true }],
      ['fixed', { fixed: true }],
      ['completed', { status: 'completed' as const }],
    ])('writes the new days no looser than a %s one', (_, kept) => {
      const plan = planSync(
        state({
          firstSync: false,
          items: [TUE_THU],
          links: map<LinkRow>([['gym0001', master]]),
          series: map([['s1', seriesRow('s1', { visibility: 'public' })]]),
          events: new Map([
            s1('open', '2027-01-11T12:00:00Z', shared),
            s1('kept', '2027-01-13T12:00:00Z', { ...hidden, ...kept }),
            s1('open2', '2027-01-15T12:00:00Z', shared),
          ]),
        }),
      )
      const rows = [generated('2027-01-12T12:00:00Z'), generated('2027-01-14T12:00:00Z')]
      const out = withGenerations(plan, new Map([['s1', { rows, ...mark }]]))
      expect(
        out.eventInserts
          .slice(plan.eventInserts.length)
          .map((row) => [row.visibility, row.locationVisible]),
      ).toEqual([
        ['private', false],
        ['private', false],
      ])
    })
  })

  it('writes each generated row no looser than its day’s floor, or the strictest one', () => {
    const plan = rebuilt()
    const base = { userId: 'u1', seriesId: 's1', seriesSlot: 0, title: 'Gym' }
    const row = (iso: string, fields: object) => ({
      ...base,
      startAt: at(iso),
      endAt: at(iso),
      ...fields,
    })
    const loose = row('2027-01-11T12:00:00Z', {
      ...shared,
      details: [note('n1', true), note('n2', true), note('n4', false)],
    })
    const bare = row('2027-01-11T13:00:00Z', {})
    const friends = row('2027-01-22T12:00:00Z', {
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: false,
      details: [note('n1', true)],
    })
    // A day no removed row stood on (a weekday change): the strictest floor of the rebuild.
    const free = row('2027-01-13T12:00:00Z', { ...shared, details: [note('n1', true)] })
    const mark = at('2027-03-02T00:00:00Z')
    const out = withGenerations(
      plan,
      new Map([['s1', { rows: [loose, bare, friends, free], generatedThrough: mark }]]),
    )
    expect(out.eventInserts.slice(plan.eventInserts.length)).toEqual([
      {
        ...loose,
        visibility: 'busy',
        locationVisible: false,
        descriptionVisible: false,
        details: [note('n1', true), note('n2', false), note('n4', false)],
      },
      {
        ...bare,
        visibility: 'private',
        locationVisible: false,
        descriptionVisible: false,
        details: [],
      },
      { ...friends, details: [note('n1', false)] },
      {
        ...free,
        visibility: 'busy',
        locationVisible: false,
        descriptionVisible: false,
        details: [note('n1', false)],
      },
    ])
  })

  it('takes the stricter row whichever one the read lists first', () => {
    const generation = (first: TargetEvent, second: TargetEvent) =>
      planSync(
        state({
          firstSync: false,
          items: [{ ...GYM, etag: '"new"' }],
          links: map<LinkRow>([['gym0001', master]]),
          series: map([['s1', seriesRow('s1')]]),
          events: new Map([
            [first.id, first],
            [second.id, second],
          ]),
        }),
      ).generations[0]!
    const [, open] = s1('open', '2027-01-12T12:00:00Z', shared)
    const [, hidden] = s1('hidden', '2027-01-12T20:00:00Z', {
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
    })
    const floor = {
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
      sharedBlockIds: new Set(),
    }
    const day = dayOf('2027-01-12T12:00:00Z')
    expect(generation(open, hidden).floors).toEqual(new Map([[day, floor]]))
    expect(generation(hidden, open).floors).toEqual(new Map([[day, floor]]))
  })

  it.each(['UTC', null])(
    'keys the removed and kept rows by their day in the zone they stand in (%s), not the new one',
    (timeZone) => {
      // Stored in UTC (a null zone is UTC); Google's master now reads New York.
      // 02:00 UTC is the day before there.
      const late = '2027-01-12T02:00:00Z'
      const checked = '2027-01-14T02:00:00Z'
      const utcDay = (iso: string): string => [...localDayKeys('UTC', [at(iso).getTime()])][0]!
      expect(utcDay(late)).not.toBe(dayOf(late))
      expect(utcDay(checked)).not.toBe(dayOf(checked))
      const [generation] = planSync(
        state({
          firstSync: false,
          items: [{ ...GYM, etag: '"new"' }],
          links: map<LinkRow>([['gym0001', master]]),
          series: map([['s1', seriesRow('s1', { timeZone })]]),
          events: new Map([
            s1('late', late, { ...shared, visibility: 'private' }),
            s1('checked', checked, { ...shared, checkedIn: true }),
          ]),
        }),
      ).generations
      expect(generation!.series.timeZone).toBe(TZ)
      expect(generation!.floors).toEqual(
        new Map([
          [utcDay(late), { ...shared, visibility: 'private', sharedBlockIds: new Set() }],
          [utcDay(checked), { ...shared, sharedBlockIds: new Set() }],
        ]),
      )
      expect(generation!.storedTimeZone).toBe(timeZone)
      expect(generation!.newZoneFloors).toEqual(
        new Map([
          [dayOf(late), { ...shared, visibility: 'private', sharedBlockIds: new Set() }],
          [dayOf(checked), { ...shared, sharedBlockIds: new Set() }],
        ]),
      )
      expect(generation!.newZoneKeptSlots).toEqual([{ startAt: at(checked), slot: 0 }])
    },
  )

  describe('after a Google zone change (stored in UTC, now New York)', () => {
    const zoneChanged = (events: [string, TargetEvent][]) =>
      planSync(
        state({
          firstSync: false,
          items: [{ ...GYM, etag: '"new"' }],
          links: map<LinkRow>([['gym0001', master]]),
          series: map([['s1', seriesRow('s1', { timeZone: 'UTC' })]]),
          events: new Map(events),
        }),
      )
    const generated = (iso: string) => ({
      userId: 'u1',
      seriesId: 's1',
      seriesSlot: 0,
      title: 'Gym',
      startAt: at(iso),
      endAt: at(iso),
      ...shared,
      details: [],
    })
    const mark = { generatedThrough: at('2027-03-02T00:00:00Z') }

    it('holds each generated row to the stricter of its old-zone and new-zone days', () => {
      // 02:00 UTC is the day before in New York.
      const plan = zoneChanged([
        s1('late', '2027-01-12T02:00:00Z', { ...shared, visibility: 'private' }),
        s1('open', '2027-01-13T02:00:00Z', shared),
      ])
      const rows = [
        // The hand-hidden instant itself.
        generated('2027-01-12T02:00:00Z'),
        // The open instant: its old-zone day is open, and so is its new-zone day.
        generated('2027-01-13T02:00:00Z'),
        // Open in New York, hidden in UTC: a neighbouring day comes out stricter.
        generated('2027-01-12T12:00:00Z'),
        // A floor on its old-zone day only, then on its new-zone day only.
        generated('2027-01-13T12:00:00Z'),
        generated('2027-01-11T12:00:00Z'),
        // A day no removed row stood on in either zone: the strictest floor.
        generated('2027-01-20T12:00:00Z'),
      ]
      const out = withGenerations(plan, new Map([['s1', { rows, ...mark }]]))
      expect(out.eventInserts.slice(plan.eventInserts.length).map((row) => row.visibility)).toEqual(
        ['private', 'public', 'private', 'public', 'private', 'private'],
      )
    })

    it('holds back only the row on a kept row’s new-zone day when the rule repeats that day', () => {
      // Checked in at 02:00 UTC on Thursday the 14th: Wednesday the 13th in New
      // York, a day the rule repeats.
      const checked = '2027-01-14T02:00:00Z'
      const plan = zoneChanged([s1('checked', checked, { ...shared, checkedIn: true })])
      const [generation] = plan.generations
      // Generation skips the kept row's day in the new zone, the zone it walks.
      expect(generationOptions(generation!, NOW)).toMatchObject({
        keptSlotStarts: [{ startAt: at(checked), slot: 0 }],
      })
      expect(generation!.offRuleKept).toEqual([])
      // That held its one row back: the next New York day, on its UTC day, stays.
      const sameUtcDay = generated('2027-01-14T12:00:00Z')
      const nextDay = generated('2027-01-15T12:00:00Z')
      const out = withGenerations(plan, new Map([['s1', { rows: [sameUtcDay, nextDay], ...mark }]]))
      expect(out.eventInserts.slice(plan.eventInserts.length)).toEqual([sameUtcDay, nextDay])
    })

    it('holds back the one row nearest a kept row on its stored-zone day when the rule skips its new-zone day', () => {
      // Checked in at 02:00 UTC on Friday the 15th: Thursday the 14th in New
      // York, a day the rule skips, so the row it stands beside is on its UTC day.
      const checked = '2027-01-15T02:00:00Z'
      const plan = zoneChanged([s1('checked', checked, { ...shared, checkedIn: true })])
      expect(plan.generations[0]!.offRuleKept).toEqual([{ startAt: at(checked), slot: 0 }])
      const nearest = generated('2027-01-15T00:30:00Z')
      const sameUtcDay = generated('2027-01-15T12:00:00Z')
      const nextDay = generated('2027-01-16T12:00:00Z')
      const out = withGenerations(
        plan,
        new Map([['s1', { rows: [nearest, sameUtcDay, nextDay], ...mark }]]),
      )
      expect(out.eventInserts.slice(plan.eventInserts.length)).toEqual([sameUtcDay, nextDay])
      // Whichever order generation lists them in.
      const reversed = withGenerations(
        plan,
        new Map([['s1', { rows: [nextDay, sameUtcDay, nearest], ...mark }]]),
      )
      expect(reversed.eventInserts.slice(plan.eventInserts.length)).toEqual([nextDay, sameUtcDay])
    })

    it('floors each time of a day on its own', () => {
      const plan = zoneChanged([
        s1('morning', '2027-01-13T14:00:00Z', { ...shared, visibility: 'private' }),
        s1('evening', '2027-01-13T20:00:00Z', { ...shared, seriesSlot: 1 }),
      ])
      const rows = [
        generated('2027-01-13T14:00:00Z'),
        { ...generated('2027-01-13T20:00:00Z'), seriesSlot: 1 },
      ]
      const out = withGenerations(plan, new Map([['s1', { rows, ...mark }]]))
      expect(out.eventInserts.slice(plan.eventInserts.length).map((row) => row.visibility)).toEqual(
        ['private', 'public'],
      )
    })

    it('holds back only the row of a kept row’s own time of the day', () => {
      // Off the rule's days in New York, as above, at the series' extra time.
      const checked = '2027-01-15T02:00:00Z'
      const plan = zoneChanged([
        s1('checked', checked, { ...shared, checkedIn: true, seriesSlot: 1 }),
      ])
      expect(plan.generations[0]!.offRuleKept).toEqual([{ startAt: at(checked), slot: 1 }])
      const nearest = generated('2027-01-15T00:30:00Z')
      const ownTime = { ...generated('2027-01-15T12:00:00Z'), seriesSlot: 1 }
      const out = withGenerations(plan, new Map([['s1', { rows: [nearest, ownTime], ...mark }]]))
      expect(out.eventInserts.slice(plan.eventInserts.length)).toEqual([nearest])
    })

    it('reads an ended rule as repeating on no day', () => {
      const checked = '2027-01-14T02:00:00Z'
      const plan = planSync(
        state({
          firstSync: false,
          items: [
            {
              ...GYM,
              etag: '"new"',
              recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20270110T000000Z'],
            },
          ],
          links: map<LinkRow>([['gym0001', master]]),
          series: map([['s1', seriesRow('s1', { timeZone: 'UTC' })]]),
          events: new Map([s1('checked', checked, { ...shared, checkedIn: true })]),
        }),
      )
      expect(plan.generations[0]!.offRuleKept).toEqual([{ startAt: at(checked), slot: 0 }])
    })
  })
})

describe("Google's private flag holds a master's hand-loosened rows", () => {
  const at = (iso: string): Date => new Date(iso)
  const SLOT = '2027-02-01T12:00:00Z'
  const open = { visibility: 'public', editedSinceSync: true } as const
  const privately = { id: 'i1', fields: { visibility: 'private' }, adoption: true }

  describe('an adopted fallback instance', () => {
    const adopt = (fields: Partial<TargetEvent>, visibility?: string) =>
      planSync(
        state({
          firstSync: false,
          items: [{ ...GYM, etag: '"new"', ...(visibility ? { visibility } : {}) }],
          links: map<LinkRow>([
            ['gym0001', link('gym0001', { kind: 'fallback' })],
            [
              'gym0001_x',
              link('gym0001_x', {
                kind: 'instance',
                eventId: 'i1',
                recurringEventId: 'gym0001',
                originalStartAt: at(SLOT),
              }),
            ],
          ]),
          events: map([['i1', event('i1', fields)]]),
        }),
      )

    it('the person made public becomes private when Google marks the master private', () => {
      const p = adopt(open, 'private')
      expect(p.adoptions).toEqual([{ eventId: 'i1', seriesId: p.seriesInserts[0]!.id }])
      expect(p.eventUpdates).toEqual([privately])
    })

    it('a row read without its level is held too', () => {
      expect(adopt({ editedSinceSync: true }, 'confidential').eventUpdates).toEqual([privately])
    })

    it('a row already private, one the sync may not change, or no Google flag: no update', () => {
      expect(adopt({ visibility: 'private' }, 'private').eventUpdates).toEqual([])
      expect(adopt({ ...open, fixed: true }, 'private').eventUpdates).toEqual([])
      expect(adopt(open).eventUpdates).toEqual([])
    })
  })

  describe("a series' override rows in a later sync", () => {
    const CHILD_SLOT = '2027-01-11T12:00:00Z'
    const child: GoogleEvent = {
      id: 'gym0001_child',
      etag: '"child-new"',
      status: 'confirmed',
      summary: 'Gym, moved',
      recurringEventId: 'gym0001',
      originalStartTime: { dateTime: CHILD_SLOT },
      start: { dateTime: '2027-01-11T14:00:00Z' },
      end: { dateTime: '2027-01-11T15:00:00Z' },
    }
    const override = (id: string, eventId: string | null, fields: Partial<LinkRow> = {}) =>
      link(id, {
        kind: 'override',
        eventId,
        recurringEventId: 'gym0001',
        originalStartAt: at(SLOT),
        ...fields,
      })
    const later = (items: GoogleEvent[], seriesFields: Partial<SeriesRow> = {}) =>
      planSync(
        state({
          firstSync: false,
          items,
          links: map<LinkRow>([
            ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })],
            ['ov1', override('ov1', 'i1')],
            ['ov2', override('ov2', 'i2', { originalStartAt: at(CHILD_SLOT) })],
            // Not held: a link with no row, a detached one, another master's, a cancel.
            ['ov3', override('ov3', null)],
            ['ov4', override('ov4', 'i4', { state: 'detached' })],
            ['ov5', override('ov5', 'i5', { recurringEventId: 'other0001' })],
            ['cx', link('cx', { kind: 'cancelled', seriesId: 's1', recurringEventId: 'gym0001' })],
          ]),
          series: map([['s1', seriesRow('s1', seriesFields)]]),
          events: map(
            ['i1', 'i2', 'i4', 'i5'].map((id) => [id, event(id, { ...open, seriesId: 's1' })]),
          ),
        }),
      )

    it('each row an override link names becomes private, a listed one in its own update', () => {
      const p = later([
        { ...GYM, etag: '"new"', visibility: 'private' },
        { ...child, id: 'ov2' },
      ])
      expect(p.eventUpdates).toEqual([
        expect.objectContaining({
          id: 'i2',
          fields: expect.objectContaining({ title: 'Gym, moved', visibility: 'private' }),
        }),
        privately,
      ])
      expect(p.eventUpdates[0]).not.toHaveProperty('adoption')
    })

    it('a series this run does not rewrite keeps its rows as they are', () => {
      // A fixed series: its link is detached and nothing is rewritten.
      const p = later([{ ...GYM, etag: '"new"', visibility: 'private' }], { fixed: true })
      expect(p.eventUpdates).toEqual([])
    })
  })
})

describe('planSync: kind changes', () => {
  const fallbackMaster = link('gym0001', { kind: 'fallback' })
  const instanceLink = link('gym0001_x', {
    kind: 'instance',
    eventId: 'i1',
    recurringEventId: 'gym0001',
    originalStartAt: new Date('2027-02-01T12:00:00Z'),
  })

  it('a fallback master Cybond can now repeat becomes a series; it adopts its instances (#756)', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [{ ...GYM, etag: '"new"' }],
        links: map<LinkRow>([
          ['gym0001', fallbackMaster],
          ['gym0001_x', instanceLink],
        ]),
        events: map([['i1', event('i1')]]),
      }),
    )
    const seriesId = p.seriesInserts[0]!.id
    expect(p.eventDeletes).toEqual([])
    expect(p.adoptions).toEqual([{ eventId: 'i1', seriesId }])
    // A delta never says the row's text is the master's: it stays an override.
    expect(p.linkDeletes).toEqual([])
    expect(linkOf(p, 'gym0001_x')).toMatchObject({ kind: 'override', eventId: 'i1' })
    expect(linkOf(p, 'gym0001')).toMatchObject({ kind: 'series', seriesId })
  })

  it('in a full list, an unlisted instance exactly on its slot becomes a plain occurrence', () => {
    const p = planSync(
      state({
        firstSync: false,
        fullList: true,
        items: [{ ...GYM, etag: '"new"' }],
        links: map<LinkRow>([
          ['gym0001', fallbackMaster],
          ['gym0001_x', instanceLink],
        ]),
        events: map([['i1', event('i1')]]),
      }),
    )
    expect(p.eventDeletes).toEqual([])
    expect(p.linkDeletes).toEqual(['gym0001_x'])
    expect(linkOf(p, 'gym0001_x')).toBeUndefined()
  })

  it('counts why each listed master falls back, a stored fallback included', () => {
    const period = (id: string): GoogleEvent => ({
      ...GYM,
      id,
      recurrence: ['RDATE;VALUE=PERIOD:20270201T120000Z/PT1H', 'RRULE:FREQ=WEEKLY;BYDAY=MO'],
    })
    const p = planSync(
      state({
        firstSync: false,
        items: [period('gym0001'), period('gym0002'), { ...GYM, id: 'gym0003' }],
        links: map<LinkRow>([['gym0001', fallbackMaster]]),
      }),
    )
    expect(p.summary.fallbackMasters).toBe(2)
    expect(p.fallbackReasons).toEqual({ 'rdate-period': 2 })
  })

  it('a fallback master that loses its rule becomes a one-off; a fixed instance is detached', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [{ ...DENTIST, id: 'gym0001' }],
        links: map<LinkRow>([
          ['gym0001', fallbackMaster],
          ['gym0001_x', instanceLink],
        ]),
        events: map([['i1', event('i1', { fixed: true })]]),
      }),
    )
    expect(p.eventDeletes).toEqual([])
    expect(linkOf(p, 'gym0001_x')).toMatchObject({ state: 'detached', eventId: 'i1' })
    expect(linkOf(p, 'gym0001')).toMatchObject({ kind: 'event', state: 'active' })
  })

  it('a series master that loses its rule ends the series and becomes a one-off', () => {
    const links = map<LinkRow>([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]])
    const items = [{ ...DENTIST, id: 'gym0001' }]
    const p = planSync(
      state({ firstSync: false, items, links, series: map([['s1', seriesRow('s1')]]) }),
    )
    expect(p.seriesEnds).toEqual(['s1'])
    expect(p.seriesClears).toEqual([])
    expect(p.seriesUpdates).toEqual([{ id: 's1', fields: { until: NOW } }])
    expect(linkOf(p, 'gym0001')).toMatchObject({ kind: 'event', seriesId: null })
    expect(linkOf(p, 'gym0001')!.eventId).toBe(p.eventInserts[0]!.id)
    // The series row was not read back (deleted between reads): nothing to end.
    const gone = planSync(state({ firstSync: false, items, links }))
    expect(gone.seriesEnds).toEqual([])
    expect(linkOf(gone, 'gym0001')).toMatchObject({ kind: 'event' })
  })

  it('an instance link listed as a one-off is replaced by a one-off event', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [{ ...DENTIST, id: 'gym0001_x' }],
        links: map<LinkRow>([['gym0001_x', instanceLink]]),
        events: map([['i1', event('i1')]]),
      }),
    )
    expect(p.eventDeletes).toEqual(['i1'])
    expect(linkOf(p, 'gym0001_x')).toMatchObject({ kind: 'event', recurringEventId: null })
  })
})

describe('planSync: edge shapes', () => {
  const master = (rrule: string, fields: Partial<GoogleEvent> = {}): GoogleEvent => ({
    ...GYM,
    recurrence: [rrule],
    ...fields,
  })

  it('maps daily, monthly and yearly masters, and names an untitled one', () => {
    const p = planSync(
      state({
        items: [
          master('RRULE:FREQ=DAILY', { id: 'd', summary: '  ' }),
          master('RRULE:FREQ=MONTHLY;BYMONTHDAY=2', { id: 'm' }),
          master('RRULE:FREQ=MONTHLY;BYDAY=1MO', { id: 'n' }),
          master('RRULE:FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=2', { id: 'y' }),
        ],
      }),
    )
    const [daily, monthly, nth, yearly] = p.seriesInserts
    expect(daily).toMatchObject({ freq: 'daily', title: UNTITLED, weekdays: null, month: null })
    expect(monthly).toMatchObject({ freq: 'monthly', dayOfMonth: 2, nthOrdinal: null })
    expect(nth).toMatchObject({ freq: 'monthly', nthOrdinal: 1, nthWeekday: 1, dayOfMonth: null })
    expect(yearly).toMatchObject({ freq: 'yearly', month: 11, dayOfMonth: 2 })
  })

  it('stores an etag-less item with an empty etag', () => {
    const p = planSync(state({ items: [{ ...DENTIST, etag: undefined }] }))
    expect(linkOf(p, 'dentist0001')).toMatchObject({ kind: 'event', etag: '' })
  })

  it('a changed fallback master keeps its mark when no expansion was fetched', () => {
    const mark = new Date('2027-01-20T00:00:00Z')
    const p = planSync(
      state({
        firstSync: false,
        items: [
          { ...TEAM, etag: '"new"' },
          { ...TEAM, id: 'other' },
        ],
        links: map<LinkRow>([
          ['teamsync0001', link('teamsync0001', { kind: 'fallback', expandedThrough: mark })],
        ]),
      }),
    )
    expect(linkOf(p, 'teamsync0001')).toMatchObject({ kind: 'fallback', expandedThrough: mark })
    expect(linkOf(p, 'other')).toMatchObject({ kind: 'fallback', expandedThrough: null })
  })

  it('leaves a start-less override and a cancelled unknown one-off alone', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [
          { id: 'ov', etag: '"x"', recurringEventId: 'gym0001' },
          { id: 'gone', etag: '"x"', status: 'cancelled' },
        ],
        links: map<LinkRow>([
          ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })],
          ['ov', link('ov', { kind: 'override', eventId: 'e1', recurringEventId: 'gym0001' })],
        ]),
        events: map([['e1', event('e1', { seriesId: 's1' })]]),
      }),
    )
    expect(p.links).toEqual([])
    expect(p.eventUpdates).toEqual([])
  })

  it('a full re-expansion keeps an instance link with no original start', () => {
    const { from, through } = expansionWindow(NOW)
    const p = planSync(
      state({
        firstSync: false,
        links: map<LinkRow>([
          ['teamsync0001', link('teamsync0001', { kind: 'fallback' })],
          [
            'loose',
            link('loose', { kind: 'instance', eventId: 'e1', recurringEventId: 'teamsync0001' }),
          ],
        ]),
        events: map([['e1', event('e1')]]),
        expansions: [{ masterId: 'teamsync0001', from, through, full: true, instances: [] }],
      }),
    )
    expect(linkOf(p, 'loose')).toBeUndefined()
    expect(p.eventDeletes).toEqual([])
  })
})

describe('planSync: a fallback master that becomes a series (review M1)', () => {
  // Team sync, Tuesdays 10:00 New York: INTERVAL=2 (fallback) turns weekly.
  const slot1 = new Date('2027-01-12T15:00:00Z')
  const slot2 = new Date('2027-01-26T15:00:00Z')
  const moved = new Date('2027-02-02T15:00:00Z')
  const weekly: GoogleEvent = {
    ...TEAM,
    etag: '"weekly"',
    recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU'],
  }
  const instance = (id: string, eventId: string, at: Date): LinkRow =>
    link(id, { kind: 'instance', eventId, recurringEventId: 'teamsync0001', originalStartAt: at })

  it('adopts the old instance rows and skips their slots, as an override or a cancellation (#756)', () => {
    const half = 30 * 60_000
    const p = planSync(
      state({
        firstSync: false,
        items: [weekly],
        links: map<LinkRow>([
          ['teamsync0001', link('teamsync0001', { kind: 'fallback' })],
          ['team_1', instance('team_1', 'e1', slot1)],
          ['team_2', instance('team_2', 'e2', slot2)],
          [
            'team_x',
            link('team_x', {
              kind: 'cancelled',
              recurringEventId: 'teamsync0001',
              originalStartAt: moved,
            }),
          ],
        ]),
        events: map([
          ['e1', event('e1', { startAt: slot1, endAt: new Date(slot1.getTime() + half) })],
          ['e2', event('e2', { startAt: slot2, endAt: new Date(slot2.getTime() + half) })],
        ]),
      }),
    )
    expect(p.eventDeletes).toEqual([])
    expect(p.adoptions.map((a) => a.eventId)).toEqual(['e1', 'e2'])
    expect(p.generations).toHaveLength(1)
    const skip = p.generations[0]!.skipStartAtMs
    expect(skip.has(slot1.getTime())).toBe(true)
    expect(skip.has(slot2.getTime())).toBe(true)
    expect(skip.has(moved.getTime())).toBe(true)
  })
})

describe('planSync: a row at exactly now (review m1)', () => {
  const deleted = { ...DENTIST, status: 'cancelled', etag: '"gone"' }

  it('keeps an event starting exactly at now: only rows strictly after now are deleted', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [deleted],
        links: map<LinkRow>([['dentist0001', link('dentist0001', { eventId: 'e1' })]]),
        events: map([['e1', event('e1', { startAt: NOW })]]),
      }),
    )
    expect(p.eventDeletes).toEqual([])
    expect(linkOf(p, 'dentist0001')).toMatchObject({ state: 'detached', eventId: 'e1' })
  })

  it('deletes an event starting one millisecond after now', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [deleted],
        links: map<LinkRow>([['dentist0001', link('dentist0001', { eventId: 'e1' })]]),
        events: map([['e1', event('e1', { startAt: new Date(NOW.getTime() + 1) })]]),
      }),
    )
    expect(p.eventDeletes).toEqual(['e1'])
  })
})

describe('planSync: a full list retires what Google no longer holds (review M3)', () => {
  const { from } = expansionWindow(NOW)
  const soon = new Date(NOW.getTime() + 86_400_000)
  const before = new Date(from.getTime() - 1)
  // Ends after `from` but before now: Google still lists it, so missing means deleted.
  const ending = new Date(NOW.getTime() - 86_400_000)
  const links = map<LinkRow>([
    ['listed', link('listed', { eventId: 'e-listed', etag: DENTIST.etag! })],
    ['gone', link('gone', { eventId: 'e-gone' })],
    ['gone-fixed', link('gone-fixed', { eventId: 'e-fixed' })],
    ['gone-old', link('gone-old', { eventId: 'e-old' })],
    ['gone-at-from', link('gone-at-from', { eventId: 'e-at-from' })],
    ['gone-series', link('gone-series', { kind: 'series', seriesId: 's-new' })],
    ['old-series', link('old-series', { kind: 'series', seriesId: 's-old' })],
    ['ended-series', link('ended-series', { kind: 'series', seriesId: 's-ended' })],
    ['ending-series', link('ending-series', { kind: 'series', seriesId: 's-ending' })],
    ['gone-fallback', link('gone-fallback', { kind: 'fallback' })],
    ['ended-fallback', link('ended-fallback', { kind: 'fallback' })],
    [
      'ended-fallback_1',
      link('ended-fallback_1', {
        kind: 'instance',
        eventId: 'e-ended-instance',
        recurringEventId: 'ended-fallback',
        originalStartAt: before,
      }),
    ],
    [
      'gone-fallback_1',
      link('gone-fallback_1', {
        kind: 'instance',
        eventId: 'e-instance',
        recurringEventId: 'gone-fallback',
        originalStartAt: soon,
      }),
    ],
    [
      'override',
      link('override', {
        kind: 'override',
        eventId: 'e-override',
        recurringEventId: 'old-series',
        originalStartAt: soon,
      }),
    ],
    ['suppressed', link('suppressed', { state: 'suppressed' })],
    ['detached', link('detached', { state: 'detached', eventId: 'e-detached' })],
    ['strange', link('strange', { kind: 'future-kind', eventId: 'e-strange' })],
  ])
  const targets = map([
    ['e-listed', event('e-listed', { startAt: soon })],
    ['e-gone', event('e-gone', { startAt: soon })],
    ['e-fixed', event('e-fixed', { startAt: soon, fixed: true })],
    ['e-old', event('e-old', { startAt: before })],
    ['e-at-from', event('e-at-from', { startAt: from })],
    ['e-instance', event('e-instance', { startAt: soon })],
    ['e-ended-instance', event('e-ended-instance', { startAt: before })],
    ['e-override', event('e-override', { startAt: soon })],
    ['e-detached', event('e-detached', { startAt: soon })],
    ['e-strange', event('e-strange', { startAt: soon })],
  ])
  const series = map([
    ['s-new', seriesRow('s-new', { startsAt: from })],
    // Starts before the window with no end: Google still lists its master.
    ['s-old', seriesRow('s-old', { startsAt: before })],
    // Ended before the window: Google's list never holds it, so its absence says nothing.
    ['s-ended', seriesRow('s-ended', { startsAt: before, until: before })],
    ['s-ending', seriesRow('s-ending', { startsAt: before, until: ending })],
  ])
  const listedItem = { ...DENTIST, id: 'listed' }

  it('retires each live event, series and fallback link missing from the list, in the window', () => {
    const p = planSync(
      state({
        firstSync: false,
        fullList: true,
        items: [listedItem],
        links,
        events: targets,
        series,
      }),
    )
    expect([...p.eventDeletes].sort()).toEqual(['e-gone', 'e-instance', 'e-override'])
    // A series that already ended is left as it is: retiring never moves it forward.
    expect(p.seriesEnds).toEqual(['s-new', 's-old'])
    expect(p.seriesUpdates).toEqual([
      { id: 's-new', fields: { until: NOW } },
      { id: 's-old', fields: { until: NOW } },
    ])
    expect(linkOf(p, 'gone')).toMatchObject({
      state: 'suppressed',
      suppression: 'deleted',
      eventId: null,
    })
    // In the window but past: the row stays and the link is detached.
    expect(linkOf(p, 'gone-at-from')).toMatchObject({ state: 'detached', eventId: 'e-at-from' })
    // A fixed row stays and its link is detached, as for a cancelled item.
    expect(linkOf(p, 'gone-fixed')).toMatchObject({ state: 'detached', eventId: 'e-fixed' })
    expect(linkOf(p, 'gone-series')).toMatchObject({ state: 'detached', seriesId: 's-new' })
    expect(linkOf(p, 'old-series')).toMatchObject({ state: 'detached', seriesId: 's-old' })
    expect(linkOf(p, 'ending-series')).toMatchObject({ state: 'detached', seriesId: 's-ending' })
    expect(linkOf(p, 'gone-fallback')).toMatchObject({
      state: 'suppressed',
      suppression: 'deleted',
    })
    expect(linkOf(p, 'gone-fallback_1')).toMatchObject({
      state: 'suppressed',
      suppression: 'deleted',
      eventId: null,
    })
    // A child retires with its master.
    expect(linkOf(p, 'override')).toMatchObject({
      state: 'suppressed',
      suppression: 'deleted',
      eventId: null,
    })
    expect(p.summary.removed).toBe(5)
    // Before the listed window (an old one-off, a series ended before it, a
    // fallback whose last instance link is before it), listed, not live, or an
    // unknown kind: left alone.
    for (const id of [
      'gone-old',
      'ended-series',
      'ended-fallback',
      'ended-fallback_1',
      'listed',
      'suppressed',
      'detached',
      'strange',
    ]) {
      expect(linkOf(p, id)).toBeUndefined()
    }
  })

  it('retires nothing on an incremental list, where a missing item is an unchanged one', () => {
    const p = planSync(
      state({ firstSync: false, fullList: false, items: [], links, events: targets, series }),
    )
    expect(p.eventDeletes).toEqual([])
    expect(p.seriesEnds).toEqual([])
    expect(p.links).toEqual([])
  })

  it('never slides an unlisted fallback master on a full list: it is gone', () => {
    const fallback = map<LinkRow>([['gone-fallback', link('gone-fallback', { kind: 'fallback' })]])
    expect(fallbackExpansions([], fallback, TZ, NOW, true)).toEqual([])
    expect(fallbackExpansions([], fallback, TZ, NOW, false)).toHaveLength(1)
  })
})

describe('planSync: a series Google deleted takes its children with it (review 3 M1)', () => {
  const { from } = expansionWindow(NOW)
  const soon = new Date(NOW.getTime() + 86_400_000)
  const past = new Date(NOW.getTime() - 86_400_000)
  const child = (id: string, fields: Partial<LinkRow>): [string, LinkRow] => [
    id,
    link(id, { kind: 'override', recurringEventId: 'gym', originalStartAt: soon, ...fields }),
  ]
  const links = map<LinkRow>([
    ['gym', link('gym', { kind: 'series', seriesId: 's1' })],
    child('gym_ov', { eventId: 'e-ov' }),
    child('gym_past', { eventId: 'e-past', originalStartAt: past }),
    child('gym_fixed', { eventId: 'e-fixed' }),
    child('gym_cancel', { kind: 'cancelled', seriesId: 's1' }),
    child('gym_gone', { state: 'suppressed' }),
    child('other_ov', { eventId: 'e-other', recurringEventId: 'other' }),
  ])
  const targets = map([
    ['e-ov', event('e-ov', { seriesId: 's1', startAt: soon })],
    ['e-past', event('e-past', { seriesId: 's1', startAt: past })],
    ['e-fixed', event('e-fixed', { seriesId: 's1', startAt: soon, fixed: true })],
    ['e-other', event('e-other', { startAt: soon })],
  ])
  const series = map([['s1', seriesRow('s1')]])
  const cancelledMaster = { id: 'gym', status: 'cancelled', etag: '"x"' }
  const cancelledOverride = {
    id: 'gym_ov',
    status: 'cancelled',
    etag: '"y"',
    recurringEventId: 'gym',
    originalStartTime: { dateTime: soon.toISOString() },
  }

  const expectChildrenRetired = (p: ReturnType<typeof planSync>): void => {
    expect(p.eventDeletes).toEqual(['e-ov'])
    expect(linkOf(p, 'gym')).toMatchObject({ state: 'detached', seriesId: 's1' })
    expect(linkOf(p, 'gym_ov')).toMatchObject({
      state: 'suppressed',
      suppression: 'deleted',
      eventId: null,
    })
    // A past or fixed override's row stays: its link is detached.
    expect(linkOf(p, 'gym_past')).toMatchObject({ state: 'detached', eventId: 'e-past' })
    expect(linkOf(p, 'gym_fixed')).toMatchObject({ state: 'detached', eventId: 'e-fixed' })
    // A cancelled slot has no row to delete; a suppressed link holds no target.
    expect(linkOf(p, 'gym_cancel')).toMatchObject({
      state: 'suppressed',
      suppression: 'deleted',
      seriesId: null,
    })
    expect(linkOf(p, 'gym_gone')).toBeUndefined()
    expect(linkOf(p, 'other_ov')).toBeUndefined()
    expect(p.links.filter((l) => l.state === 'active')).toEqual([])
    // The series and its one deleted override.
    expect(p.summary.removed).toBe(2)
  }

  it('P1: a full list missing the master retires its overrides', () => {
    const p = planSync(state({ firstSync: false, fullList: true, links, events: targets, series }))
    expectChildrenRetired(p)
  })

  it('P2: a cancelled master and its cancelled override in one page, in either order', () => {
    for (const items of [
      [cancelledMaster, cancelledOverride],
      [cancelledOverride, cancelledMaster],
    ]) {
      const p = planSync(state({ firstSync: false, items, links, events: targets, series }))
      expectChildrenRetired(p)
    }
  })

  it('a fixed series stays whole: its overrides keep their rows and their links are detached', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [cancelledMaster],
        links,
        events: targets,
        series: map([['s1', seriesRow('s1', { fixed: true })]]),
      }),
    )
    expect(p.eventDeletes).toEqual([])
    expect(p.seriesUpdates).toEqual([])
    expect(linkOf(p, 'gym_ov')).toMatchObject({ state: 'detached', eventId: 'e-ov' })
    expect(linkOf(p, 'gym_cancel')).toMatchObject({ state: 'detached', seriesId: 's1' })
    expect(p.links.filter((l) => l.state === 'active')).toEqual([])
    expect(p.summary.removed).toBe(0)
  })

  it('m3: a series that already ended is not touched again: only its link is retired', () => {
    for (const until of [past, NOW]) {
      const p = planSync(
        state({
          firstSync: false,
          items: [cancelledMaster],
          links: map<LinkRow>([['gym', link('gym', { kind: 'series', seriesId: 's1' })]]),
          series: map([['s1', seriesRow('s1', { until })]]),
        }),
      )
      expect(p.seriesUpdates).toEqual([])
      expect(p.seriesEnds).toEqual([])
      expect(p.summary.removed).toBe(0)
      expect(linkOf(p, 'gym')).toMatchObject({ state: 'detached', seriesId: 's1' })
    }
  })

  it('an incremental master cancel retires its children when none of them is listed', () => {
    const p = planSync(
      state({ firstSync: false, items: [cancelledMaster], links, events: targets, series }),
    )
    expectChildrenRetired(p)
  })

  it("a completed override's row stays and its link is detached", () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [cancelledMaster],
        links: map<LinkRow>([
          ['gym', link('gym', { kind: 'series', seriesId: 's1' })],
          child('gym_done', { eventId: 'e-done' }),
        ]),
        events: map([
          ['e-done', event('e-done', { seriesId: 's1', startAt: soon, status: 'completed' })],
        ]),
        series,
      }),
    )
    expect(p.eventDeletes).toEqual([])
    expect(linkOf(p, 'gym_done')).toMatchObject({ state: 'detached', eventId: 'e-done' })
    expect(p.summary.removed).toBe(1)
  })

  it('M1: a series turned fallback takes its override with it when Google deletes it', () => {
    // A series → fallback change leaves its override and cancelled links active
    // (fallback expansion reuses them); the master's later delete retires them.
    const fallbackLinks = map<LinkRow>([
      ['gym', link('gym', { kind: 'fallback' })],
      child('gym_ov', { eventId: 'e-ov' }),
      child('gym_cancel', { kind: 'cancelled', seriesId: 's1' }),
      child('gym_i1', { kind: 'instance', eventId: 'e-i1' }),
      child('gym_past', { eventId: 'e-past', originalStartAt: past }),
    ])
    const fallbackTargets = map([
      ['e-ov', event('e-ov', { seriesId: 's1', startAt: soon })],
      ['e-i1', event('e-i1', { startAt: soon })],
      ['e-past', event('e-past', { seriesId: 's1', startAt: past })],
    ])
    for (const path of [{ items: [cancelledMaster] }, { fullList: true }]) {
      const p = planSync(
        state({ firstSync: false, ...path, links: fallbackLinks, events: fallbackTargets }),
      )
      expect([...p.eventDeletes].sort()).toEqual(['e-i1', 'e-ov'])
      expect(linkOf(p, 'gym')).toMatchObject({ state: 'suppressed', eventId: null })
      expect(linkOf(p, 'gym_ov')).toMatchObject({ state: 'suppressed', eventId: null })
      expect(linkOf(p, 'gym_i1')).toMatchObject({ state: 'suppressed', eventId: null })
      expect(linkOf(p, 'gym_cancel')).toMatchObject({ state: 'suppressed', seriesId: null })
      expect(linkOf(p, 'gym_past')).toMatchObject({ state: 'detached', eventId: 'e-past' })
      expect(p.links.filter((l) => l.state === 'active')).toEqual([])
      expect(p.summary.removed).toBe(2)
    }
  })

  it('m2: a fallback master is in the listed window only by an active instance link', () => {
    const before = new Date(from.getTime() - 1)
    const p = planSync(
      state({
        firstSync: false,
        fullList: true,
        links: map<LinkRow>([
          ['fb', link('fb', { kind: 'fallback' })],
          [
            'fb_1',
            link('fb_1', {
              kind: 'instance',
              state: 'suppressed',
              recurringEventId: 'fb',
              originalStartAt: soon,
            }),
          ],
          [
            'fb_0',
            link('fb_0', {
              kind: 'instance',
              eventId: 'e-before',
              recurringEventId: 'fb',
              originalStartAt: before,
            }),
          ],
        ]),
        events: map([['e-before', event('e-before', { startAt: before })]]),
      }),
    )
    expect(p.links).toEqual([])
    expect(p.summary.removed).toBe(0)
  })
})

describe('planSync: a series Google deleted releases its item (#377)', () => {
  const soon = new Date(NOW.getTime() + 86_400_000)
  const past = new Date(NOW.getTime() - 86_400_000)
  const cancelled = (id: string): GoogleEvent => ({ id, status: 'cancelled', etag: '"x"' })
  const seriesLink = (id: string, seriesId: string): [string, LinkRow] => [
    id,
    link(id, { kind: 'series', seriesId }),
  ]

  it('stamps released_at on the link it detaches when the series ends, by a cancel or a full list', () => {
    const links = map<LinkRow>([seriesLink('gym', 's1')])
    const series = map([['s1', seriesRow('s1')]])
    for (const path of [{ items: [cancelled('gym')] }, { fullList: true }]) {
      const p = planSync(state({ firstSync: false, ...path, links, series }))
      expect(p.seriesUpdates).toEqual([{ id: 's1', fields: { until: NOW } }])
      // Detached, so a kept past or fixed row stays; released, so it owns nothing.
      expect(linkOf(p, 'gym')).toMatchObject({ state: 'detached', seriesId: 's1', releasedAt: NOW })
    }
  })

  it('releases a link whose series already ended or is gone: nothing upcoming is held', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [cancelled('ended'), cancelled('gone')],
        links: map<LinkRow>([seriesLink('ended', 's-ended'), seriesLink('gone', 's-gone')]),
        series: map([['s-ended', seriesRow('s-ended', { until: past })]]),
      }),
    )
    expect(linkOf(p, 'ended')).toMatchObject({ state: 'detached', releasedAt: NOW })
    expect(linkOf(p, 'gone')).toMatchObject({ state: 'detached', releasedAt: NOW })
  })

  it('keeps owning a fixed series (left whole), a kept one-off, kept children and a fallback', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [cancelled('fixed'), cancelled('dentist'), cancelled('team')],
        links: map<LinkRow>([
          seriesLink('fixed', 's-fixed'),
          ['dentist', link('dentist', { eventId: 'e-fixed' })],
          ['team', link('team', { kind: 'fallback' })],
          [
            'fixed_ov',
            link('fixed_ov', {
              kind: 'override',
              eventId: 'e-ov',
              recurringEventId: 'fixed',
              originalStartAt: soon,
            }),
          ],
        ]),
        events: map([
          ['e-fixed', event('e-fixed', { startAt: soon, fixed: true })],
          ['e-ov', event('e-ov', { seriesId: 's-fixed', startAt: soon })],
        ]),
        series: map([['s-fixed', seriesRow('s-fixed', { fixed: true })]]),
      }),
    )
    for (const id of ['fixed', 'dentist', 'fixed_ov']) {
      expect(linkOf(p, id)).toMatchObject({ state: 'detached' })
      expect(linkOf(p, id)).not.toHaveProperty('releasedAt')
    }
    // A deleted fallback master is suppressed and released: it owns nothing.
    expect(linkOf(p, 'team')).toMatchObject({ state: 'suppressed', releasedAt: NOW })
  })

  it('releases every link a Google delete suppresses, never one the person deleted in Cybond', () => {
    const soon = new Date(NOW.getTime() + 86_400_000)
    const p = planSync(
      state({
        firstSync: false,
        items: [cancelled('dentist'), cancelled('gym'), { ...DENTIST, id: 'mine', etag: '"n"' }],
        links: map<LinkRow>([
          ['dentist', link('dentist', { eventId: 'e-dentist' })],
          seriesLink('gym', 's1'),
          [
            'gym_ov',
            link('gym_ov', {
              kind: 'override',
              eventId: 'e-ov',
              recurringEventId: 'gym',
              originalStartAt: soon,
            }),
          ],
          ['mine', link('mine')],
        ]),
        events: map([
          ['e-dentist', event('e-dentist', { startAt: soon })],
          ['e-ov', event('e-ov', { seriesId: 's1', startAt: soon })],
        ]),
        series: map([['s1', seriesRow('s1')]]),
      }),
    )
    for (const id of ['dentist', 'gym_ov']) {
      expect(linkOf(p, id)).toMatchObject({
        state: 'suppressed',
        suppression: 'deleted',
        releasedAt: NOW,
      })
    }
    // The person deleted this row in Cybond: suppressed, not released, so it still owns.
    expect(linkOf(p, 'mine')).toMatchObject({ state: 'suppressed', suppression: 'deleted' })
    expect(linkOf(p, 'mine')).not.toHaveProperty('releasedAt')
  })

  it('never releases a link on any other write', () => {
    const p = planSync(state({ items: FIRST }))
    expect(p.links.length).toBeGreaterThan(0)
    expect(p.links.filter((l) => 'releasedAt' in l)).toEqual([])
  })
})

describe('planSync: a released series’ kept rows hold their slots in the new one (#735)', () => {
  // Friday 8 January and Saturday 9 January, 07:00 New York: a kept fixed
  // occurrence and a kept override's original slot of the ended series.
  const FIXED = Date.parse('2027-01-08T12:00:00Z')
  const OVERRIDDEN = Date.parse('2027-01-15T12:00:00Z')
  const SATURDAY = Date.parse('2027-01-09T12:00:00Z')
  const OTHER_MEETING = Date.parse('2027-01-22T12:00:00Z')
  const releasedKept = map<ReadonlySet<number>>([
    [GYM.iCalUID!, new Set([FIXED, OVERRIDDEN, SATURDAY])],
    ['other@google.com', new Set([OTHER_MEETING])],
  ])
  const skipped = (p: ReturnType<typeof planSync>): ReadonlySet<number> =>
    p.generations[0]!.skipStartAtMs

  it('a new series never generates at a kept row’s instant, nor at another meeting’s', () => {
    const skip = skipped(planSync(state({ items: [GYM], releasedKept })))
    for (const at of [FIXED, OVERRIDDEN]) expect(skip.has(at)).toBe(true)
    expect(skip.has(OTHER_MEETING)).toBe(false)
    // A master Google sends no iCalUID for has no meeting to hold.
    const anonymous = skipped(
      planSync(state({ items: [{ ...GYM, iCalUID: undefined }], releasedKept })),
    )
    expect(anonymous.has(FIXED)).toBe(false)
  })

  it('a rebuild holds them too, so a later Google edit never fills them', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [GYM],
        links: map<LinkRow>([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]]),
        series: map([['s1', seriesRow('s1')]]),
        releasedKept,
      }),
    )
    expect(p.generations).toMatchObject([{ rebuild: true, series: { id: 's1' } }])
    for (const at of [FIXED, OVERRIDDEN]) expect(skipped(p).has(at)).toBe(true)
  })

  it('a kept fixed row holds its local day in the series’ zone, another meeting’s does not (#898)', () => {
    // Moved from 07:00 to 20:30 in New York, already the 9th in UTC.
    const releasedFixed = map<ReadonlySet<number>>([
      [GYM.iCalUID!, new Set([Date.parse('2027-01-09T01:30:00Z')])],
      ['other@google.com', new Set([OTHER_MEETING])],
    ])
    // The 8th at noon in New York.
    const EIGHTH = localDayKeys('America/New_York', [Date.parse('2027-01-08T17:00:00Z')])
    const [generation] = planSync(state({ items: [GYM], releasedFixed })).generations
    expect(generation!.skipLocalDays).toEqual(EIGHTH)
    expect(generationOptions(generation!, NOW).skipLocalDays).toEqual(EIGHTH)
    expect(generationOptions({ ...generation!, rebuild: true }, NOW).skipLocalDays).toEqual(EIGHTH)
  })

  it('a kept all-day row holds its span, another meeting’s does not (#898)', () => {
    const span = {
      startAt: new Date('2027-01-08T05:00:00Z'),
      endAt: new Date('2027-01-09T04:59:00Z'),
    }
    const releasedSpans = map([
      [GYM.iCalUID!, [span]],
      ['other@google.com', [{ ...span, startAt: new Date(OTHER_MEETING) }]],
    ])
    const [generation] = planSync(state({ items: [GYM], releasedSpans })).generations
    expect(generation!.keptAllDaySpans).toEqual([span])
    for (const rebuild of [false, true])
      expect(generationOptions({ ...generation!, rebuild }, NOW).keptAllDaySpans).toEqual([span])
  })

  it('an RDATE on a kept row’s instant adds no row; one elsewhere does', () => {
    const withRdates: GoogleEvent = {
      ...GYM,
      recurrence: [
        'RDATE;TZID=America/New_York:20270109T070000,20270116T070000',
        ...GYM.recurrence!,
      ],
    }
    const p = planSync(state({ items: [withRdates], releasedKept }))
    expect(p.eventInserts.map((row) => row.startAt!.getTime())).not.toContain(SATURDAY)
    expect(linkOf(p, 'gym0001_20270109T120000Z')).toBeUndefined()
    expect(linkOf(p, 'gym0001_20270116T120000Z')).toMatchObject({ etag: RDATE_ETAG })
  })
})

describe('planSync: a full list never deletes a row the person edited (#733)', () => {
  const { from } = expansionWindow(NOW)
  const soon = new Date(NOW.getTime() + 86_400_000)
  const links = map<LinkRow>([
    ['moved', link('moved', { eventId: 'e-moved' })],
    ['gone', link('gone', { eventId: 'e-gone' })],
  ])
  // The person moved this row forward into the window; Google's item may be older than it.
  const events = map([
    ['e-moved', event('e-moved', { startAt: soon, editedSinceSync: true })],
    ['e-gone', event('e-gone', { startAt: soon, editedSinceSync: false })],
  ])

  it('keeps an edited row and its live link when a full list does not hold its item', () => {
    const p = planSync(state({ firstSync: false, fullList: true, links, events }))
    expect(p.eventDeletes).toEqual(['e-gone'])
    expect(linkOf(p, 'moved')).toBeUndefined()
    expect(linkOf(p, 'gone')).toMatchObject({ state: 'suppressed' })
    expect(p.summary.removed).toBe(1)
  })

  it('never asks for a backfill list for an edited row with no iCalUID', () => {
    const stored = {
      links: map([['moved', links.get('moved')!]]),
      events,
      series: map<SeriesRow>([]),
    }
    expect(needsUidBackfill(stored, NOW)).toBe(false)
    const unedited = map([['e-moved', event('e-moved', { startAt: from })]])
    expect(needsUidBackfill({ ...stored, events: unedited }, NOW)).toBe(true)
  })

  it('still deletes an edited row when Google cancels its item', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [{ id: 'moved', status: 'cancelled', etag: '"x"' }],
        links,
        events,
      }),
    )
    expect(p.eventDeletes).toEqual(['e-moved'])
    expect(linkOf(p, 'moved')).toMatchObject({ state: 'suppressed' })
  })
})

describe('planSync: a Google edit never rewrites a past or completed event (M1)', () => {
  const PAST = new Date('2027-01-01T12:00:00Z')
  const targets: [string, Partial<TargetEvent>][] = [
    ['completed', { status: 'completed' }],
    ['past', { startAt: PAST, endAt: new Date('2027-01-01T13:00:00Z') }],
    ['starting now', { startAt: NOW }],
  ]
  const DENTIST_EDIT = INCREMENTAL[0]!
  const GYM_MOVED = INCREMENTAL.find((i) => i.id === 'gym0001_20270115T120000Z')!
  const teamInstance: GoogleEvent = {
    id: 'teamsync0001_x',
    etag: '"moved"',
    status: 'confirmed',
    summary: 'Team sync',
    recurringEventId: 'teamsync0001',
    originalStartTime: { dateTime: '2027-01-19T15:00:00Z' },
    start: { dateTime: '2027-01-19T17:00:00Z' },
    end: { dateTime: '2027-01-19T18:00:00Z' },
  }
  const cases: [string, GoogleEvent, Map<string, LinkRow>][] = [
    ['one-off', DENTIST_EDIT, map([['dentist0001', link('dentist0001', { eventId: 'e1' })]])],
    [
      'override',
      GYM_MOVED,
      map<LinkRow>([
        ['gym0001', link('gym0001', { kind: 'series', seriesId: 's1', etag: GYM.etag! })],
        [
          GYM_MOVED.id!,
          link(GYM_MOVED.id!, { kind: 'override', eventId: 'e1', recurringEventId: 'gym0001' }),
        ],
      ]),
    ],
    [
      'fallback instance',
      teamInstance,
      map<LinkRow>([
        ['teamsync0001', link('teamsync0001', { kind: 'fallback', etag: TEAM.etag! })],
        [
          teamInstance.id!,
          link(teamInstance.id!, {
            kind: 'instance',
            eventId: 'e1',
            recurringEventId: 'teamsync0001',
            originalStartAt: new Date('2027-01-19T15:00:00Z'),
          }),
        ],
      ]),
    ],
  ]

  for (const [shape, item, links] of cases) {
    for (const [why, fields] of targets) {
      it(`a ${shape} whose event is ${why}: no update, the link is detached`, () => {
        const p = planSync(
          state({
            firstSync: false,
            items: [item],
            links,
            events: map([['e1', event('e1', { seriesId: 's1', ...fields })]]),
          }),
        )
        expect(p.eventUpdates).toEqual([])
        expect(p.eventDeletes).toEqual([])
        expect(p.summary.updated).toBe(0)
        expect(linkOf(p, item.id!)).toMatchObject({
          state: 'detached',
          eventId: 'e1',
          etag: item.etag,
        })
      })
    }
    it(`a ${shape} whose event is upcoming and pending is still rewritten`, () => {
      const p = planSync(
        state({
          firstSync: false,
          items: [item],
          links,
          events: map([['e1', event('e1', { seriesId: 's1' })]]),
        }),
      )
      expect(p.eventUpdates.map((u) => u.id)).toEqual(['e1'])
      expect(linkOf(p, item.id!)).toMatchObject({ state: 'active', etag: item.etag })
    })
  }
})

describe('planSync: the iCalUID (#377 import once)', () => {
  const OVERRIDE = byId(FIRST, 'gym0001_20270113T120000Z')
  const CANCELLED = byId(FIRST, 'gym0001_20270111T120000Z')
  const { from, through } = expansionWindow(NOW)
  const teamInstance: GoogleEvent = {
    id: 'teamsync0001_20270112T150000Z',
    etag: '"i1"',
    status: 'confirmed',
    summary: 'Team sync',
    recurringEventId: 'teamsync0001',
    originalStartTime: { dateTime: '2027-01-12T10:00:00-05:00' },
    start: { dateTime: '2027-01-12T10:00:00-05:00' },
    end: { dateTime: '2027-01-12T10:30:00-05:00' },
    iCalUID: 'teamsync0001@google.com',
  }

  it('writes each new link with its item’s iCalUID, and null for an item Google sent none', () => {
    const p = planSync(
      state({
        items: FIRST,
        expansions: [
          { masterId: 'teamsync0001', from, through, full: true, instances: [teamInstance] },
        ],
      }),
    )
    expect(linkOf(p, 'dentist0001')).toMatchObject({ icalUid: 'dentist0001@google.com' })
    expect(linkOf(p, 'gym0001')).toMatchObject({ kind: 'series', icalUid: 'gym0001@google.com' })
    expect(linkOf(p, OVERRIDE.id!)).toMatchObject({
      kind: 'override',
      icalUid: 'gym0001@google.com',
    })
    expect(linkOf(p, 'teamsync0001')).toMatchObject({
      kind: 'fallback',
      icalUid: 'teamsync0001@google.com',
    })
    expect(linkOf(p, teamInstance.id!)).toMatchObject({
      kind: 'instance',
      icalUid: 'teamsync0001@google.com',
    })
    // Google's cancelled stub carries no iCalUID.
    expect(linkOf(p, CANCELLED.id!)).toMatchObject({ kind: 'cancelled', icalUid: null })
  })

  it('writes the iCalUID on a suppressed first-sync match too', () => {
    const p = planSync(
      state({ items: [DENTIST], matches: map([[matchKey('Dentist', DENTIST_START), 'mine']]) }),
    )
    expect(linkOf(p, 'dentist0001')).toMatchObject({
      state: 'suppressed',
      suppression: 'match',
      icalUid: 'dentist0001@google.com',
    })
  })

  it('fills a rewritten link’s null iCalUID, and keeps a stored one Google did not send', () => {
    const p = planSync(
      state({
        firstSync: false,
        items: [DENTIST, { ...GYM, iCalUID: undefined }],
        links: map<LinkRow>([
          ['dentist0001', link('dentist0001', { eventId: 'e1' })],
          [
            'gym0001',
            link('gym0001', { kind: 'series', seriesId: 's1', icalUid: 'gym0001@google.com' }),
          ],
        ]),
        events: map([['e1', event('e1')]]),
        series: map([['s1', seriesRow('s1')]]),
      }),
    )
    expect(linkOf(p, 'dentist0001')).toMatchObject({
      etag: DENTIST.etag,
      icalUid: 'dentist0001@google.com',
    })
    expect(linkOf(p, 'gym0001')).toMatchObject({ icalUid: 'gym0001@google.com' })
  })

  it('fills the iCalUID of a stored link the run leaves unchanged, of any state (the backfill)', () => {
    const p = planSync(
      state({
        firstSync: false,
        fullList: true,
        items: [DENTIST, GYM, CONFERENCE, OVERRIDE, CANCELLED],
        links: map<LinkRow>([
          // Unchanged etag: the plan writes nothing for it, so the fill carries its uid.
          ['dentist0001', link('dentist0001', { eventId: 'e1', etag: DENTIST.etag! })],
          [
            'gym0001',
            link('gym0001', { kind: 'series', state: 'detached', seriesId: 's1', etag: GYM.etag! }),
          ],
          // Already holds a uid: never filled again.
          [
            'conference0001',
            link('conference0001', {
              eventId: 'e2',
              etag: CONFERENCE.etag!,
              icalUid: 'conference0001@google.com',
            }),
          ],
          [
            OVERRIDE.id!,
            link(OVERRIDE.id!, {
              kind: 'override',
              state: 'suppressed',
              recurringEventId: 'gym0001',
              originalStartAt: new Date('2027-01-13T12:00:00Z'),
              etag: OVERRIDE.etag!,
            }),
          ],
          // Google sent no uid for it: nothing to fill.
          [
            CANCELLED.id!,
            link(CANCELLED.id!, {
              kind: 'cancelled',
              seriesId: 's1',
              recurringEventId: 'gym0001',
              originalStartAt: new Date('2027-01-11T12:00:00Z'),
              etag: CANCELLED.etag!,
            }),
          ],
        ]),
        events: map([
          ['e1', event('e1', { startAt: DENTIST_START })],
          ['e2', event('e2')],
        ]),
        series: map([['s1', seriesRow('s1')]]),
      }),
    )
    expect(p.links).toEqual([])
    expect(p.uidFills).toEqual([
      { googleEventId: 'dentist0001', icalUid: 'dentist0001@google.com' },
      { googleEventId: 'gym0001', icalUid: 'gym0001@google.com' },
      { googleEventId: OVERRIDE.id, icalUid: 'gym0001@google.com' },
    ])
  })

  it('fills a fallback instance’s iCalUID from its expansion', () => {
    const p = planSync(
      state({
        firstSync: false,
        links: map<LinkRow>([
          ['teamsync0001', link('teamsync0001', { kind: 'fallback', expandedThrough: from })],
          [
            teamInstance.id!,
            link(teamInstance.id!, {
              kind: 'instance',
              eventId: 'e1',
              recurringEventId: 'teamsync0001',
              originalStartAt: new Date('2027-01-12T15:00:00Z'),
              etag: teamInstance.etag!,
            }),
          ],
        ]),
        events: map([['e1', event('e1')]]),
        expansions: [
          { masterId: 'teamsync0001', from, through, full: false, instances: [teamInstance] },
        ],
      }),
    )
    expect(p.uidFills).toEqual([
      { googleEventId: teamInstance.id, icalUid: 'teamsync0001@google.com' },
    ])
  })
})

describe('uidKey (#377 import once)', () => {
  const OVERRIDE = byId(FIRST, 'gym0001_20270113T120000Z')

  it('keys a one-off or a master by its iCalUID alone', () => {
    expect(uidKey(DENTIST, TZ)).toBe(uidKey({ id: 'other', iCalUID: DENTIST.iCalUID }, TZ))
    expect(uidKey(GYM, TZ)).not.toBe(uidKey(OVERRIDE, TZ))
  })

  it('keys an instance by its iCalUID and original start, so two instances never share a key', () => {
    const later = {
      ...OVERRIDE,
      id: 'gym0001_20270115T120000Z',
      originalStartTime: { dateTime: '2027-01-15T07:00:00-05:00' },
    }
    expect(uidKey(OVERRIDE, TZ)).not.toBe(uidKey(later, TZ))
    expect(uidKey(OVERRIDE, TZ)).toBe(
      uidKey(
        { ...OVERRIDE, id: 'elsewhere', originalStartTime: { dateTime: '2027-01-13T12:00:00Z' } },
        TZ,
      ),
    )
    expect(uidKey(OVERRIDE, TZ)).toBe(
      uidKeyOf({
        icalUid: 'gym0001@google.com',
        recurringEventId: 'gym0001',
        originalStartAt: new Date('2027-01-13T12:00:00Z'),
      }),
    )
    expect(uidKey(GYM, TZ)).toBe(
      uidKeyOf({ icalUid: 'gym0001@google.com', recurringEventId: null, originalStartAt: null }),
    )
  })

  it('has no key without an iCalUID, or for an instance with no readable original start', () => {
    expect(uidKey({ ...DENTIST, iCalUID: undefined }, TZ)).toBeNull()
    expect(uidKey({ ...DENTIST, iCalUID: '' }, TZ)).toBeNull()
    expect(uidKey({ ...OVERRIDE, originalStartTime: undefined }, TZ)).toBeNull()
    // A stored child with no original start never stands for its master.
    expect(
      uidKeyOf({
        icalUid: 'gym0001@google.com',
        recurringEventId: 'gym0001',
        originalStartAt: null,
      }),
    ).toBeNull()
    expect(uidKeyOf({ icalUid: null, recurringEventId: null, originalStartAt: null })).toBeNull()
  })
})

describe('needsUidBackfill (#377): a full list fills or retires every link it asks for', () => {
  const { from } = expansionWindow(NOW)
  const inWindow = new Date(from.getTime() + 1)
  const beforeWindow = new Date(from.getTime() - 1)
  const stored = (links: [string, LinkRow][], fields: Partial<SyncState> = {}) => ({
    links: map(links),
    events: map([
      ['e1', event('e1', { startAt: inWindow })],
      ['old', event('old', { startAt: beforeWindow })],
    ]),
    series: map([
      ['open', seriesRow('open')],
      ['ended', seriesRow('ended', { until: beforeWindow })],
      ['ending', seriesRow('ending', { until: inWindow })],
    ]),
    ...fields,
  })

  it.each<[string, LinkRow]>([
    ['a one-off in the listed window', link('a', { eventId: 'e1' })],
    ['an open-ended series', link('a', { kind: 'series', seriesId: 'open' })],
    ['a series ending in the window', link('a', { kind: 'series', seriesId: 'ending' })],
  ])('asks for one for %s with no iCalUID', (_, row) => {
    expect(needsUidBackfill(stored([['a', row]]), NOW)).toBe(true)
  })

  it('asks for one for a fallback master with a live instance in the window', () => {
    const instance = link('i', {
      kind: 'instance',
      eventId: 'e1',
      recurringEventId: 'a',
      originalStartAt: inWindow,
      icalUid: 'a@google.com',
    })
    expect(
      needsUidBackfill(
        stored([
          ['a', link('a', { kind: 'fallback' })],
          ['i', instance],
        ]),
        NOW,
      ),
    ).toBe(true)
    expect(
      needsUidBackfill(
        stored([
          ['a', link('a', { kind: 'fallback' })],
          ['i', { ...instance, originalStartAt: beforeWindow }],
        ]),
        NOW,
      ),
    ).toBe(false)
  })

  it('asks for one for a series whose rule ended before the window but holds an RDATE in it (#778)', () => {
    const rdate = link('r', {
      kind: 'override',
      eventId: 'e1',
      recurringEventId: 'a',
      originalStartAt: inWindow,
      etag: RDATE_ETAG,
      icalUid: 'a@google.com',
    })
    const ended = link('a', { kind: 'series', seriesId: 'ended' })
    expect(
      needsUidBackfill(
        stored([
          ['a', ended],
          ['r', rdate],
        ]),
        NOW,
      ),
    ).toBe(true)
    // Only the series' own live RDATE link in the window says Google still holds it.
    const others: LinkRow[] = [
      { ...rdate, originalStartAt: beforeWindow },
      { ...rdate, originalStartAt: null },
      { ...rdate, state: 'detached' },
      { ...rdate, etag: '"i1"' },
      { ...rdate, recurringEventId: 'b' },
    ]
    for (const other of others) {
      expect(
        needsUidBackfill(
          stored([
            ['a', ended],
            ['r', other],
          ]),
          NOW,
        ),
      ).toBe(false)
    }
  })

  it.each<[string, LinkRow]>([
    ['a link that has its iCalUID', link('a', { eventId: 'e1', icalUid: 'a@google.com' })],
    ['a one-off before the listed window', link('a', { eventId: 'old' })],
    ['a series that ended before the window', link('a', { kind: 'series', seriesId: 'ended' })],
    ['a detached link', link('a', { eventId: 'e1', state: 'detached' })],
    ['a suppressed link', link('a', { state: 'suppressed' })],
    ['a link whose row the person deleted', link('a', { eventId: null })],
    [
      'an override (it retires with its master, never by itself)',
      link('a', {
        kind: 'override',
        eventId: 'e1',
        recurringEventId: 'm',
        originalStartAt: inWindow,
      }),
    ],
    [
      'a cancelled slot',
      link('a', {
        kind: 'cancelled',
        seriesId: 'open',
        recurringEventId: 'm',
        originalStartAt: inWindow,
      }),
    ],
    ['a link of a kind this code does not know', link('a', { kind: 'mystery', eventId: 'e1' })],
  ])('never asks for one for %s', (_, row) => {
    expect(needsUidBackfill(stored([['a', row]]), NOW)).toBe(false)
  })

  it('never asks again once a backfill list ran, though Google sent an item no iCalUID (#736)', () => {
    const row = link('a', { eventId: 'e1' })
    expect(needsUidBackfill(stored([['a', row]]), NOW, false)).toBe(true)
    expect(needsUidBackfill(stored([['a', row]]), NOW, true)).toBe(false)
  })

  it('is bounded: the full list it asks for fills a listed link and retires an unlisted one', () => {
    const state0 = stored([
      ['dentist0001', link('dentist0001', { eventId: 'e1', etag: DENTIST.etag! })],
      ['gone', link('gone', { eventId: 'e2' })],
    ])
    const events = map([
      ['e1', event('e1', { startAt: DENTIST_START })],
      ['e2', event('e2')],
    ])
    expect(needsUidBackfill({ ...state0, events }, NOW)).toBe(true)
    const p = planSync(
      state({ ...state0, events, firstSync: false, fullList: true, items: [DENTIST] }),
    )
    expect(p.uidFills).toEqual([
      { googleEventId: 'dentist0001', icalUid: 'dentist0001@google.com' },
    ])
    // Missing from the full list: Google deleted it, so it is no longer live.
    expect(linkOf(p, 'gone')).toMatchObject({ state: 'suppressed' })
  })
})

describe('planSync: a deselected calendar’s link moves here (#377 donors)', () => {
  const FROM = 'a@example.com'
  const OVERRIDE = byId(FIRST, 'gym0001_20270113T120000Z')
  const OVERRIDE_START = new Date('2027-01-13T12:00:00Z')
  const soon = new Date(NOW.getTime() + 86_400_000)
  const past = new Date(NOW.getTime() - 86_400_000)
  const teamInstance: GoogleEvent = {
    id: 'teamsync0001_20270112T150000Z',
    etag: '"i1"',
    status: 'confirmed',
    summary: 'Team sync',
    recurringEventId: 'teamsync0001',
    originalStartTime: { dateTime: '2027-01-12T10:00:00-05:00' },
    start: { dateTime: '2027-01-12T10:00:00-05:00' },
    end: { dateTime: '2027-01-12T10:30:00-05:00' },
    iCalUID: 'teamsync0001@google.com',
  }

  /** A link the deselect of calendar `FROM` released, under that calendar's Google id. */
  function donor(id: string, fields: Partial<DonorLink> = {}): DonorLink {
    return {
      ...link(`${id}-a`, { state: 'detached', etag: DESELECTED_ETAG }),
      id,
      calendarId: FROM,
      createdAt: NOW,
      ...fields,
    }
  }
  const dentistDonor = (id: string, fields: Partial<DonorLink> = {}): DonorLink =>
    donor(id, { eventId: 'e1', icalUid: DENTIST.iCalUID!, ...fields })
  const gymDonor = (fields: Partial<DonorLink> = {}): DonorLink =>
    donor('l-gym', { kind: 'series', seriesId: 's1', icalUid: GYM.iCalUID!, ...fields })
  const overrideDonor = (fields: Partial<DonorLink> = {}): DonorLink =>
    donor('l-ov', {
      kind: 'override',
      eventId: 'e-ov',
      recurringEventId: 'l-gym-a',
      originalStartAt: OVERRIDE_START,
      icalUid: GYM.iCalUID!,
      ...fields,
    })
  const later = (overrides: Partial<SyncState>): SyncState =>
    state({ firstSync: false, ...overrides })
  const moveOf = (
    linkId: string,
    googleEventId: string,
    recurringEventId: string | null = null,
  ) => ({
    linkId,
    fromCalendarId: FROM,
    googleEventId,
    recurringEventId,
  })

  it('moves a donor one-off under this calendar’s Google id and rewrites its changeable row', () => {
    const p = planSync(
      later({
        items: [DENTIST],
        donors: [dentistDonor('l1')],
        events: map([['e1', event('e1', { startAt: soon })]]),
      }),
    )
    expect(p.moves).toEqual([moveOf('l1', 'dentist0001')])
    expect(p.eventUpdates.map((u) => u.id)).toEqual(['e1'])
    expect(p.eventInserts).toEqual([])
    expect(linkOf(p, 'dentist0001')).toMatchObject({
      state: 'active',
      eventId: 'e1',
      etag: DENTIST.etag,
      icalUid: DENTIST.iCalUID,
    })
    expect(linkOf(p, 'dentist0001')).not.toHaveProperty('releasedAt')
    expect(p.summary).toMatchObject({ created: 0, updated: 1 })
  })

  it('moves a fixed, past or completed donor, then detaches it with its row untouched', () => {
    for (const held of [
      event('e1', { startAt: soon, fixed: true }),
      event('e1', { startAt: past }),
      event('e1', { startAt: soon, status: 'completed' }),
    ]) {
      const p = planSync(
        later({ items: [DENTIST], donors: [dentistDonor('l1')], events: map([['e1', held]]) }),
      )
      expect(p.moves).toEqual([moveOf('l1', 'dentist0001')])
      expect(p.eventUpdates).toEqual([])
      expect(p.eventDeletes).toEqual([])
      expect(p.eventInserts).toEqual([])
      expect(linkOf(p, 'dentist0001')).toMatchObject({ state: 'detached', eventId: 'e1' })
      expect(linkOf(p, 'dentist0001')).not.toHaveProperty('releasedAt')
    }
  })

  it('moves a donor whose row the person edited since the sync: its row untouched, its link active (#901)', () => {
    // A deselect's etag never matches Google's, so only the row's own stamp
    // says the person moved, resized or retitled it in Cybond. The row stays
    // as they left it and its link takes Google's etag, active, as this
    // calendar's own edited row's does, so a later Google edit or cancel
    // still reaches it.
    const edited = (id: string, fields: Partial<TargetEvent> = {}): TargetEvent =>
      event(id, { startAt: soon, editedSinceSync: true, ...fields })
    const oneOff = planSync(
      later({
        items: [DENTIST],
        donors: [dentistDonor('l1')],
        events: map([['e1', edited('e1')]]),
      }),
    )
    const override = planSync(
      later({
        items: [GYM, OVERRIDE],
        donors: [gymDonor(), overrideDonor()],
        series: map([['s1', seriesRow('s1')]]),
        events: map([['e-ov', edited('e-ov', { seriesId: 's1' })]]),
      }),
    )
    const { from, through } = expansionWindow(NOW)
    const instance = planSync(
      later({
        items: [TEAM],
        donors: [
          donor('l-team', { kind: 'fallback', icalUid: TEAM.iCalUID! }),
          donor('l-inst', {
            kind: 'instance',
            eventId: 'e-inst',
            recurringEventId: 'l-team-a',
            originalStartAt: new Date('2027-01-12T15:00:00Z'),
            icalUid: TEAM.iCalUID!,
          }),
        ],
        events: map([['e-inst', edited('e-inst')]]),
        expansions: [{ masterId: TEAM.id!, from, through, full: true, instances: [teamInstance] }],
      }),
    )
    for (const [p, googleEventId, eventId, linkId, etag] of [
      [oneOff, 'dentist0001', 'e1', 'l1', DENTIST.etag],
      [override, OVERRIDE.id!, 'e-ov', 'l-ov', OVERRIDE.etag],
      [instance, teamInstance.id!, 'e-inst', 'l-inst', teamInstance.etag],
    ] as const) {
      expect(p.moves.map((m) => m.linkId)).toContain(linkId)
      expect(p.eventUpdates).toEqual([])
      expect(p.eventDeletes).toEqual([])
      expect(p.eventInserts).toEqual([])
      expect(linkOf(p, googleEventId)).toMatchObject({ state: 'active', eventId, etag })
      expect(linkOf(p, googleEventId)).not.toHaveProperty('releasedAt')
      // The link says so, or a later run reads the row as untouched (#908).
      expect(linkOf(p, googleEventId)).toMatchObject({ keepsEdit: true })
    }
    expect(oneOff.summary).toMatchObject({ updated: 0 })
  })

  it('rewrites this calendar’s own edited row from a changed copy, as before (#901 is donors only)', () => {
    const p = planSync(
      later({
        items: [DENTIST],
        links: map([['dentist0001', link('dentist0001', { eventId: 'e1', etag: '"old"' })]]),
        events: map([['e1', event('e1', { startAt: soon, editedSinceSync: true })]]),
      }),
    )
    expect(p.eventUpdates.map((u) => u.id)).toEqual(['e1'])
    expect(linkOf(p, 'dentist0001')).toMatchObject({ state: 'active', eventId: 'e1' })
    expect(linkOf(p, 'dentist0001')).not.toHaveProperty('keepsEdit')
  })

  it('moves a series donor: a fixed series is detached, an unfixed one rewritten', () => {
    const fixed = planSync(
      later({
        items: [GYM],
        donors: [gymDonor()],
        series: map([['s1', seriesRow('s1', { fixed: true })]]),
      }),
    )
    expect(fixed.moves).toEqual([moveOf('l-gym', 'gym0001')])
    expect(fixed.seriesUpdates).toEqual([])
    expect(fixed.seriesInserts).toEqual([])
    expect(linkOf(fixed, 'gym0001')).toMatchObject({ state: 'detached', seriesId: 's1' })

    const free = planSync(
      later({ items: [GYM], donors: [gymDonor()], series: map([['s1', seriesRow('s1')]]) }),
    )
    expect(free.moves).toEqual([moveOf('l-gym', 'gym0001')])
    expect(free.seriesInserts).toEqual([])
    expect(free.seriesUpdates.map((u) => u.id)).toEqual(['s1'])
    expect(linkOf(free, 'gym0001')).toMatchObject({ state: 'active', seriesId: 's1' })
  })

  it('counts a one-off Google names as changed, though its row holds the same fields', () => {
    // DENTIST's own fields: Google changed something Cybond does not keep.
    const row = event('e1', {
      title: 'Dentist',
      description: 'Bring the insurance card',
      location: '12 Main St',
      startAt: DENTIST_START,
      endAt: new Date('2027-01-07T21:15:00Z'),
    })
    const p = planSync(
      later({
        items: [{ ...DENTIST, etag: '"changed"' }],
        links: map([[DENTIST.id!, link(DENTIST.id!, { eventId: 'e1' })]]),
        events: map([['e1', row]]),
      }),
    )
    expect(p.eventUpdates.map((u) => u.id)).toEqual(['e1'])
    expect(p.summary).toMatchObject({ created: 0, updated: 1 })
  })

  describe('an all-day override whose donor calendar sits in another zone (#751)', () => {
    // Google gives an all-day `originalStartTime` as a bare date: each calendar
    // stores that day's midnight in its own zone, so the instants differ.
    const DONOR_ZONE = 'Asia/Tokyo'
    const ALL_DAY: GoogleEvent = {
      id: 'gym0001_20270113',
      etag: '"ad"',
      status: 'confirmed',
      summary: 'Gym (all day)',
      recurringEventId: 'gym0001',
      originalStartTime: { date: '2027-01-13' },
      start: { date: '2027-01-13' },
      end: { date: '2027-01-14' },
      iCalUID: GYM.iCalUID,
    }
    /** The donor's stored original start: 2027-01-13 00:00 in Tokyo. */
    const IN_DONOR_ZONE = new Date('2027-01-12T15:00:00Z')
    const IN_THIS_ZONE = new Date('2027-01-13T05:00:00Z')
    const merge = (donorFields: Partial<DonorLink>) =>
      withDonors(
        [ALL_DAY],
        [],
        map<LinkRow>([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]]),
        [overrideDonor({ originalStartAt: IN_DONOR_ZONE, ...donorFields })],
        TZ,
        listedWhole({ fullList: true }),
      )

    it('matches the donor by the donor calendar’s zone, not this calendar’s', () => {
      expect(IN_THIS_ZONE.getTime()).not.toBe(IN_DONOR_ZONE.getTime())
      const merged = merge({ calendarTimeZone: DONOR_ZONE })
      expect(merged.donated.get('gym0001_20270113')).toMatchObject({ id: 'l-ov' })
      expect(merged.links.get('gym0001_20270113')).toMatchObject({
        state: 'active',
        eventId: 'e-ov',
        recurringEventId: 'gym0001',
      })
    })

    it('plans the move of such an override under this calendar’s Google id', () => {
      const p = planSync(
        later({
          items: [GYM, ALL_DAY],
          donors: [
            gymDonor(),
            overrideDonor({ originalStartAt: IN_DONOR_ZONE, calendarTimeZone: DONOR_ZONE }),
          ],
          series: map([['s1', seriesRow('s1')]]),
          events: map([['e-ov', event('e-ov', { startAt: soon })]]),
        }),
      )
      expect(p.moves.map((m) => m.linkId).sort()).toEqual(['l-gym', 'l-ov'])
      expect(linkOf(p, 'gym0001_20270113')).toMatchObject({
        kind: 'override',
        state: 'active',
        eventId: 'e-ov',
      })
    })

    it('still matches a donor stored in this calendar’s own zone', () => {
      const merged = merge({ calendarTimeZone: TZ, originalStartAt: IN_THIS_ZONE })
      expect(merged.donated.get('gym0001_20270113')).toMatchObject({ id: 'l-ov' })
    })

    it('misses the donor when its calendar’s zone is unknown: the documented limit', () => {
      const merged = merge({})
      expect(merged.donated.size).toBe(0)
      expect(merged.links.has('gym0001_20270113')).toBe(false)
    })
  })

  describe('a donor series Google still holds as the deselected calendar imported it (#909)', () => {
    // The series and its link as a first sync of GYM stored them.
    const first = planSync(state({ items: [GYM] }))
    const imported = first.seriesInserts[0]!
    const importedExdates = linkOf(first, 'gym0001')!.exdates
    const stored = (fields: Partial<SeriesRow> = {}): SeriesRow =>
      seriesRow('s1', { ...imported, id: 's1', title: 'Gym (mine)', ...fields })
    const occurrence = event('e-occ', {
      seriesId: 's1',
      startAt: new Date('2027-01-08T13:00:00Z'),
      endAt: new Date('2027-01-08T14:30:00Z'),
    })
    const moved = (series: SeriesRow, exdates: unknown = importedExdates, item = GYM) =>
      planSync(
        later({
          items: [item],
          donors: [gymDonor({ exdates })],
          series: map([['s1', series]]),
          events: map([['e-occ', occurrence]]),
        }),
      )

    it('moves it whole: no clear, no rebuild, its Cybond title and occurrences kept', () => {
      // A deselect's etag never matches Google's, but a rule, times and
      // EXDATEs equal to the stored ones say Google's series is the one this
      // series was imported from: it stays as the person left it, as this
      // calendar's own series does while its etag is unchanged.
      for (const item of [GYM, { ...GYM, id: 'gym-b', etag: '"b1"', summary: 'Gym (Google)' }]) {
        const p = moved(stored(), importedExdates, item)
        expect(p.moves).toEqual([moveOf('l-gym', item.id!)])
        expect(p.seriesClears).toEqual([])
        expect(p.seriesUpdates).toEqual([])
        expect(p.seriesInserts).toEqual([])
        expect(p.generations).toEqual([])
        expect(p.eventDeletes).toEqual([])
        expect(p.eventUpdates).toEqual([])
        expect(linkOf(p, item.id!)).toMatchObject({
          state: 'active',
          seriesId: 's1',
          etag: item.etag,
          exdates: importedExdates,
        })
        expect(linkOf(p, item.id!)).not.toHaveProperty('releasedAt')
        expect(p.summary).toMatchObject({ created: 0, updated: 0, removed: 0 })
      }
      // A daily series (no weekdays) reads the same way.
      const daily: GoogleEvent = { ...GYM, recurrence: ['RRULE:FREQ=DAILY'] }
      const dailyFirst = planSync(state({ items: [daily] }))
      const p = moved(
        seriesRow('s1', { ...dailyFirst.seriesInserts[0]!, id: 's1' }),
        linkOf(dailyFirst, 'gym0001')!.exdates,
        daily,
      )
      expect(p.seriesClears).toEqual([])
      expect(p.seriesUpdates).toEqual([])
      expect(linkOf(p, 'gym0001')).toMatchObject({ state: 'active', seriesId: 's1' })
    })

    it('rebuilds it from Google when its schedule differs, as an own series’ changed master is', () => {
      const cases: [string, SeriesRow, unknown][] = [
        ['weekdays', stored({ weekdays: [1, 3] }), importedExdates],
        ['start time', stored({ startMinutes: 480 }), importedExdates],
        ['length', stored({ durationMin: 90 }), importedExdates],
        ['zone', stored({ timeZone: 'Europe/London' }), importedExdates],
        ['first start', stored({ startsAt: new Date('2026-11-04T12:00:00Z') }), importedExdates],
        ['end', stored({ until: new Date('2027-06-01T00:00:00Z') }), importedExdates],
        ['frequency', stored({ freq: 'daily', weekdays: null }), importedExdates],
        ['a Cybond "All in series" move', stored({ importOffsetMin: 60 }), importedExdates],
        ['EXDATEs', stored(), []],
        ['legacy EXDATEs', stored(), null],
      ]
      for (const [label, series, exdates] of cases) {
        const p = moved(series, exdates)
        expect(p.seriesClears, label).toEqual(['s1'])
        expect(p.seriesUpdates, label).toEqual([
          { id: 's1', fields: expect.objectContaining({ title: 'Gym' }) },
        ])
        expect(
          p.generations.map((g) => g.series.id),
          label,
        ).toEqual(['s1'])
        expect(p.summary, label).toMatchObject({ updated: 1 })
      }
    })

    describe('a monthly or yearly rule', () => {
      // GYM starts Monday Nov 2, 2026, the first Monday of its month.
      const monthDay = { freq: 'monthly', weekdays: null, dayOfMonth: 2 } as const
      const nthDay = { freq: 'monthly', weekdays: null, nthOrdinal: 1, nthWeekday: 1 } as const
      const yearDay = { freq: 'yearly', weekdays: null, month: 11, dayOfMonth: 2 } as const
      const move = (rrule: string, rule: Partial<SeriesRow>) =>
        moved(seriesRow('s1', { title: 'Gym (mine)', ...rule }), [], {
          ...GYM,
          recurrence: [rrule],
        })

      it.each<[string, string, Partial<SeriesRow>]>([
        ['a month day', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=2', monthDay],
        ['an nth weekday', 'RRULE:FREQ=MONTHLY;BYDAY=1MO', nthDay],
        ['a year day', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=2', yearDay],
      ])('moves whole when its columns are Google’s: %s', (_, rrule, rule) => {
        const p = move(rrule, rule)
        expect(p.seriesClears).toEqual([])
        expect(p.seriesUpdates).toEqual([])
        expect(p.generations).toEqual([])
        expect(p.summary).toMatchObject({ created: 0, updated: 0, removed: 0 })
        expect(linkOf(p, 'gym0001')).toMatchObject({ state: 'active', seriesId: 's1' })
      })

      it.each<[string, string, Partial<SeriesRow>, Partial<SeriesRow>]>([
        ['dayOfMonth', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=2', monthDay, { dayOfMonth: 3 }],
        ['nthOrdinal', 'RRULE:FREQ=MONTHLY;BYDAY=1MO', nthDay, { nthOrdinal: 2 }],
        ['nthWeekday', 'RRULE:FREQ=MONTHLY;BYDAY=1MO', nthDay, { nthWeekday: 2 }],
        ['month', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=2', yearDay, { month: 10 }],
      ])('is rebuilt from Google when only %s differs', (_, rrule, rule, edited) => {
        const p = move(rrule, { ...rule, ...edited })
        expect(p.seriesClears).toEqual(['s1'])
        expect(p.seriesUpdates).toEqual([{ id: 's1', fields: expect.objectContaining(rule) }])
        expect(p.generations.map((g) => g.series.id)).toEqual(['s1'])
      })
    })

    const withOverride = (series: SeriesRow, visibility?: string) =>
      planSync(
        later({
          items: [{ ...GYM, ...(visibility ? { visibility } : {}) }, OVERRIDE],
          donors: [gymDonor({ exdates: importedExdates }), overrideDonor()],
          series: map([['s1', series]]),
          events: map([
            ['e-ov', event('e-ov', { seriesId: 's1', startAt: soon, visibility: 'public' })],
          ]),
        }),
      )

    it("moves it whole and makes its override rows private when Google's master is private", () => {
      const p = withOverride(stored(), 'private')
      expect(p.seriesUpdates).toEqual([])
      expect(p.seriesClears).toEqual([])
      expect(linkOf(p, OVERRIDE.id!)).toMatchObject({ kind: 'override', eventId: 'e-ov' })
      expect(p.eventUpdates.map((u) => [u.id, u.fields.visibility])).toEqual([['e-ov', 'private']])
    })

    it("leaves its override rows' levels when Google's master is not private", () => {
      const p = withOverride(stored())
      expect(p.seriesUpdates).toEqual([])
      expect(p.eventUpdates.map((u) => [u.id, u.fields.visibility])).toEqual([['e-ov', undefined]])
    })

    it("rebuilds it private when Google's master is private and the series is looser", () => {
      const p = withOverride(stored({ visibility: 'friends' }), 'confidential')
      expect(p.seriesClears).toEqual(['s1'])
      expect(p.seriesUpdates).toEqual([
        { id: 's1', fields: expect.objectContaining({ visibility: 'private' }) },
      ])
      expect(p.generations.map((g) => [g.series.id, g.series.visibility])).toEqual([
        ['s1', 'private'],
      ])
      expect(p.eventUpdates.map((u) => [u.id, u.fields.visibility])).toEqual([['e-ov', 'private']])
    })

    it('rebuilds this calendar’s own series from a changed master whatever its schedule (#909 is donors only)', () => {
      const p = planSync(
        later({
          items: [GYM],
          links: map([
            [
              'gym0001',
              link('gym0001', { kind: 'series', seriesId: 's1', exdates: importedExdates }),
            ],
          ]),
          series: map([['s1', stored()]]),
          events: map([['e-occ', occurrence]]),
        }),
      )
      expect(p.seriesClears).toEqual(['s1'])
      expect(p.seriesUpdates.map((u) => u.id)).toEqual(['s1'])
    })
  })

  it('moves a child with its master, matched by iCalUID and original start', () => {
    const base = {
      items: [GYM, OVERRIDE],
      series: map([['s1', seriesRow('s1')]]),
      events: map([['e-ov', event('e-ov', { seriesId: 's1', startAt: soon })]]),
    }
    const p = planSync(later({ ...base, donors: [gymDonor(), overrideDonor()] }))
    expect(p.moves).toEqual([moveOf('l-gym', 'gym0001'), moveOf('l-ov', OVERRIDE.id!, 'gym0001')])
    expect(linkOf(p, OVERRIDE.id!)).toMatchObject({
      kind: 'override',
      eventId: 'e-ov',
      recurringEventId: 'gym0001',
    })
    expect(p.eventUpdates.map((u) => u.id)).toEqual(['e-ov'])

    // Another original start is another instance: no donor for it.
    const elsewhere = planSync(
      later({
        ...base,
        donors: [gymDonor(), overrideDonor({ originalStartAt: soon })],
      }),
    )
    expect(elsewhere.moves).toEqual([moveOf('l-gym', 'gym0001')])
  })

  it('never moves a child alone: its master must be this calendar’s own link or move with it', () => {
    const events = map([['e-ov', event('e-ov', { seriesId: 's1', startAt: soon })]])
    const series = map([['s1', seriesRow('s1')]])
    // No master here at all.
    const orphan = planSync(later({ items: [OVERRIDE], donors: [overrideDonor()], events, series }))
    expect(orphan.moves).toEqual([])
    expect(orphan.links).toEqual([])
    // The master moves from one calendar, the child's only donor is another's.
    const split = planSync(
      later({
        items: [GYM, OVERRIDE],
        donors: [gymDonor(), overrideDonor({ calendarId: 'c@example.com' })],
        events,
        series,
      }),
    )
    expect(split.moves).toEqual([moveOf('l-gym', 'gym0001')])
    // The master is this calendar's own link: the child moves alone.
    const own = planSync(
      later({
        items: [OVERRIDE],
        links: map([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]]),
        donors: [overrideDonor()],
        events,
        series,
      }),
    )
    expect(own.moves).toEqual([moveOf('l-ov', OVERRIDE.id!, 'gym0001')])
  })

  it('moves a fallback master’s expanded instances with it', () => {
    const { from, through } = expansionWindow(NOW)
    const p = planSync(
      later({
        items: [TEAM],
        donors: [
          donor('l-team', { kind: 'fallback', icalUid: TEAM.iCalUID! }),
          donor('l-inst', {
            kind: 'instance',
            eventId: 'e-inst',
            recurringEventId: 'l-team-a',
            originalStartAt: new Date('2027-01-12T15:00:00Z'),
            icalUid: TEAM.iCalUID!,
          }),
        ],
        events: map([['e-inst', event('e-inst', { startAt: soon })]]),
        expansions: [{ masterId: TEAM.id!, from, through, full: true, instances: [teamInstance] }],
      }),
    )
    expect(p.moves).toEqual([
      moveOf('l-team', TEAM.id!),
      moveOf('l-inst', teamInstance.id!, TEAM.id!),
    ])
    expect(p.eventInserts).toEqual([])
    expect(p.eventUpdates.map((u) => u.id)).toEqual(['e-inst'])
    expect(linkOf(p, teamInstance.id!)).toMatchObject({ kind: 'instance', eventId: 'e-inst' })
  })

  it('lets this calendar’s own link win over a donor, a suppressed one included', () => {
    for (const own of [
      link('dentist0001', { eventId: 'e-own' }),
      link('dentist0001', { state: 'suppressed' }),
    ]) {
      const p = planSync(
        later({
          items: [DENTIST],
          links: map([['dentist0001', own]]),
          donors: [dentistDonor('l1')],
          events: map([
            ['e-own', event('e-own', { startAt: soon })],
            ['e1', event('e1', { startAt: soon })],
          ]),
        }),
      )
      expect(p.moves).toEqual([])
      expect(p.eventUpdates.map((u) => u.id)).not.toContain('e1')
    }
  })

  it('takes the earliest donor for one meeting (created_at, then id), and each donor once', () => {
    const at = (ms: number): Date => new Date(NOW.getTime() + ms)
    const p = planSync(
      later({
        items: [DENTIST, { ...DENTIST, id: 'dentist-copy' }],
        donors: [
          dentistDonor('l-late', { createdAt: at(2) }),
          dentistDonor('l-b', { createdAt: at(1) }),
          dentistDonor('l-a', { createdAt: at(1) }),
        ],
        events: map([['e1', event('e1', { startAt: soon })]]),
      }),
    )
    expect(p.moves).toEqual([moveOf('l-a', 'dentist0001'), moveOf('l-b', 'dentist-copy')])
  })

  it('takes no donor that is not a deselect’s release: an ended series’ quoted etag, an active link', () => {
    for (const notDonor of [
      gymDonor({ etag: '"3410000000000001"' }),
      gymDonor({ state: 'active' }),
      gymDonor({ kind: 'mystery' }),
      // A child with no original start has no uid key: it never stands for its master.
      gymDonor({ recurringEventId: 'l-gym-a', originalStartAt: null }),
    ]) {
      const p = planSync(
        later({ items: [GYM], donors: [notDonor], series: map([['s1', seriesRow('s1')]]) }),
      )
      expect(p.moves).toEqual([])
      expect(p.seriesInserts).toHaveLength(1)
    }
  })

  it('moves nothing for a cancelled top-level item, nor for a link the plan does not write', () => {
    const cancelled = planSync(
      later({
        items: [{ ...DENTIST, status: 'cancelled' }],
        donors: [dentistDonor('l1')],
        events: map([['e1', event('e1', { startAt: soon })]]),
      }),
    )
    expect(cancelled.moves).toEqual([])
    expect(cancelled.links).toEqual([])
    // No readable start: the plan writes nothing for it, so nothing moves.
    const startless = planSync(
      later({
        items: [{ ...DENTIST, start: {} }],
        donors: [dentistDonor('l1')],
        events: map([['e1', event('e1', { startAt: soon })]]),
      }),
    )
    expect(startless.moves).toEqual([])
    expect(startless.links).toEqual([])
  })

  it('plans no move without donors', () => {
    expect(planSync(later({ items: [DENTIST] })).moves).toEqual([])
  })
})

describe('planSync: RDATE occurrences (#756)', () => {
  // The owner's pair: a weekend series that also runs the mornings of Nov 2-6
  // (the week after New York leaves DST on Nov 1), and the weekday evening
  // series whose evenings that week Google excludes.
  const RDATE_NOW = new Date('2026-10-25T12:00:00Z')
  const nov = (day: number, hourUtc: number): Date =>
    new Date(Date.UTC(2026, 10, day, hourUtc, 0, 0))
  const MORNINGS = [2, 3, 4, 5, 6].map((day) => nov(day, 14))
  const EVENINGS = [2, 3, 4, 5, 6].map((day) => nov(day, 23))
  const HALF_HOUR_MS = 30 * 60_000
  const WEEKEND: GoogleEvent = {
    id: 'weekend0001',
    etag: '"w1"',
    status: 'confirmed',
    summary: 'Stretch',
    description: 'Mat by the window',
    location: 'Living room',
    iCalUID: 'weekend0001@google.com',
    start: { dateTime: '2026-10-24T09:00:00-04:00', timeZone: TZ },
    end: { dateTime: '2026-10-24T09:30:00-04:00', timeZone: TZ },
    recurrence: [
      'RDATE;TZID=America/New_York:20261102T090000,20261103T090000,20261104T090000,20261105T090000,20261106T090000',
      'RRULE:FREQ=WEEKLY;BYDAY=SA,SU',
    ],
  }
  const WEEKDAY: GoogleEvent = {
    id: 'weekday0001',
    etag: '"d1"',
    status: 'confirmed',
    summary: 'Walk',
    iCalUID: 'weekday0001@google.com',
    start: { dateTime: '2026-10-23T18:00:00-04:00', timeZone: TZ },
    end: { dateTime: '2026-10-23T18:30:00-04:00', timeZone: TZ },
    recurrence: [
      'EXDATE;TZID=America/New_York:20261102T180000,20261103T180000,20261104T180000,20261105T180000,20261106T180000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
    ],
  }
  /** Google's instance id for a timed occurrence of the weekend master. */
  const instanceId = (at: Date): string =>
    `weekend0001_${at.toISOString().replaceAll(/[-:]|\.\d{3}/g, '')}`
  const sentinel = (at: Date, eventId: string | null, fields: Partial<LinkRow> = {}): LinkRow =>
    link(instanceId(at), {
      kind: 'override',
      eventId,
      recurringEventId: 'weekend0001',
      originalStartAt: at,
      etag: RDATE_ETAG,
      ...fields,
    })
  /** A weekend series already imported, its five mornings linked to rows m2..m6. */
  function imported(
    overrides: { links?: [string, LinkRow][]; events?: [string, TargetEvent][] } = {},
  ): Pick<SyncState, 'links' | 'events' | 'series'> {
    return {
      links: map<LinkRow>([
        ['weekend0001', link('weekend0001', { kind: 'series', seriesId: 'sw', etag: '"w0"' })],
        ...MORNINGS.map((at, i): [string, LinkRow] => [instanceId(at), sentinel(at, `m${i + 2}`)]),
        ...(overrides.links ?? []),
      ]),
      events: map<TargetEvent>([
        ...MORNINGS.map((at, i): [string, TargetEvent] => [
          `m${i + 2}`,
          event(`m${i + 2}`, {
            seriesId: 'sw',
            startAt: at,
            endAt: new Date(at.getTime() + HALF_HOUR_MS),
          }),
        ]),
        ...(overrides.events ?? []),
      ]),
      series: map([
        [
          'sw',
          seriesRow('sw', {
            title: 'Stretch',
            weekdays: [0, 6],
            startMinutes: 540,
            durationMin: 30,
            startsAt: new Date('2026-10-24T13:00:00Z'),
          }),
        ],
      ]),
    }
  }
  const child = (at: Date, fields: Partial<GoogleEvent> = {}): GoogleEvent => ({
    id: instanceId(at),
    etag: '"c1"',
    status: 'confirmed',
    summary: 'Stretch (long)',
    iCalUID: 'weekend0001@google.com',
    recurringEventId: 'weekend0001',
    originalStartTime: { dateTime: at.toISOString(), timeZone: TZ },
    start: { dateTime: at.toISOString(), timeZone: TZ },
    end: { dateTime: new Date(at.getTime() + 2 * HALF_HOUR_MS).toISOString(), timeZone: TZ },
    ...fields,
  })
  const startsOf = (p: ReturnType<typeof planSync>): number[] =>
    p.eventInserts.map((row) => row.startAt!.getTime()).sort((a, b) => a - b)

  it('imports both masters as series: the five mornings join the weekend one, no duplicates', () => {
    const p = planSync(state({ now: RDATE_NOW, items: [WEEKEND, WEEKDAY] }))
    expect(p.seriesInserts).toHaveLength(2)
    const weekendId = linkOf(p, 'weekend0001')!.seriesId
    const weekdayId = linkOf(p, 'weekday0001')!.seriesId
    expect(p.seriesInserts.map((row) => row.id)).toEqual([weekendId, weekdayId])
    expect(p.eventInserts).toHaveLength(MORNINGS.length)
    MORNINGS.forEach((at, i) => {
      const row = p.eventInserts[i]!
      expect(row).toMatchObject({
        userId: 'u1',
        seriesId: weekendId,
        title: 'Stretch',
        description: 'Mat by the window',
        location: 'Living room',
        startAt: at,
        endAt: new Date(at.getTime() + HALF_HOUR_MS),
        allDay: false,
        status: 'pending',
        fixed: false,
      })
      expect(linkOf(p, instanceId(at))).toEqual({
        googleEventId: instanceId(at),
        kind: 'override',
        state: 'active',
        eventId: row.id,
        seriesId: null,
        recurringEventId: 'weekend0001',
        originalStartAt: at,
        etag: RDATE_ETAG,
        exdates: [],
        expandedThrough: null,
        icalUid: 'weekend0001@google.com',
      })
    })
    expect(instanceId(MORNINGS[0]!)).toBe('weekend0001_20261102T140000Z')
    expect(p.summary.created).toBe(2 + MORNINGS.length)
    expect(p.linkDeletes).toEqual([])

    // What generation then adds, read through the options sync.ts passes:
    // Nov 2-6 hold exactly the five mornings, and no weekday evening.
    const generated = p.generations.flatMap((g) =>
      generateSeriesSeeds({
        series: g.series,
        window: g.window,
        existingStartAtMs: generationOptions(g, RDATE_NOW).skipStartAtMs,
      }).map((seed) => seed.startAt.getTime()),
    )
    const all = [...generated, ...startsOf(p)]
    const week = all.filter((t) => t >= nov(2, 5).getTime() && t < nov(7, 5).getTime())
    expect(week.sort((a, b) => a - b)).toEqual(MORNINGS.map((d) => d.getTime()))
    expect(new Set(all).size).toBe(all.length)
    for (const evening of EVENINGS) expect(all).not.toContain(evening.getTime())
    // The weekend rule still runs: Saturday Oct 31 and Sunday Nov 8, 09:00.
    expect(all).toContain(new Date('2026-10-31T13:00:00Z').getTime())
    expect(all).toContain(nov(8, 14).getTime())
  })

  it('imports a date-only RDATE at the master’s local start time, past the DST change', () => {
    // 09:00 EDT on 24 October; 2 and 3 November are on EST, so 09:00 is 14:00 UTC.
    const dated = {
      ...WEEKEND,
      recurrence: ['RDATE;VALUE=DATE:20261102,20261103', 'RRULE:FREQ=WEEKLY;BYDAY=SA,SU'],
    }
    const p = planSync(state({ now: RDATE_NOW, items: [dated] }))
    expect(startsOf(p)).toEqual([nov(2, 14).getTime(), nov(3, 14).getTime()])
    expect(linkOf(p, instanceId(nov(2, 14)))).toMatchObject({
      kind: 'override',
      etag: RDATE_ETAG,
      originalStartAt: nov(2, 14),
    })
  })

  it('imports only the RDATEs strictly after now', () => {
    const p = planSync(state({ now: nov(4, 14), items: [WEEKEND] }))
    expect(startsOf(p)).toEqual([nov(5, 14).getTime(), nov(6, 14).getTime()])
    expect(linkOf(p, instanceId(nov(4, 14)))).toBeUndefined()
  })

  it.each<[string, Partial<GoogleEvent>]>([
    ['under the id Cybond expects', {}],
    ['under another id', { id: 'weekend0001_other' }],
  ])('leaves an RDATE Google lists an exception for in the same run to it, %s', (_n, fields) => {
    const moved = new Date(nov(3, 14).getTime() + 2 * HALF_HOUR_MS)
    const p = planSync(
      state({
        now: RDATE_NOW,
        items: [
          WEEKEND,
          child(nov(3, 14), {
            ...fields,
            start: { dateTime: moved.toISOString() },
            end: { dateTime: new Date(moved.getTime() + HALF_HOUR_MS).toISOString() },
          }),
        ],
      }),
    )
    expect(startsOf(p)).toEqual(
      [nov(2, 14), moved, nov(4, 14), nov(5, 14), nov(6, 14)].map((d) => d.getTime()),
    )
    const own = linkOf(p, fields.id ?? instanceId(nov(3, 14)))!
    expect(own).toMatchObject({ kind: 'override', etag: '"c1"', originalStartAt: nov(3, 14) })
    expect(p.links.filter((l) => l.kind === 'override')).toHaveLength(MORNINGS.length)
  })

  it('gives an RDATE new to a stored series that series’ tracked value (#798)', () => {
    const stored = imported()
    const sw = stored.series.get('sw')!
    const added = instanceId(nov(4, 14))
    const p = planSync(
      state({
        now: RDATE_NOW,
        firstSync: false,
        items: [WEEKEND],
        links: new Map([...stored.links].filter(([id]) => id !== added)),
        events: new Map([...stored.events].filter(([id]) => id !== 'm4')),
        series: map([['sw', { ...sw, tracked: true }]]),
      }),
    )
    expect(p.eventInserts).toEqual([
      expect.objectContaining({ seriesId: 'sw', startAt: nov(4, 14), tracked: true }),
    ])
  })

  it('leaves out an RDATE Google cancelled in the same run', () => {
    const p = planSync(
      state({ now: RDATE_NOW, items: [WEEKEND, child(nov(3, 14), { status: 'cancelled' })] }),
    )
    expect(startsOf(p)).not.toContain(nov(3, 14).getTime())
    expect(p.eventInserts).toHaveLength(MORNINGS.length - 1)
    expect(linkOf(p, instanceId(nov(3, 14)))).toMatchObject({ kind: 'cancelled', etag: '"c1"' })
  })

  it('leaves an RDATE a stored Google exception of the master already holds', () => {
    const p = planSync(
      state({
        now: RDATE_NOW,
        firstSync: false,
        items: [WEEKEND],
        links: map<LinkRow>([
          [
            'weekend0001_x',
            link('weekend0001_x', {
              kind: 'cancelled',
              recurringEventId: 'weekend0001',
              originalStartAt: nov(4, 14),
            }),
          ],
        ]),
      }),
    )
    expect(startsOf(p)).not.toContain(nov(4, 14).getTime())
    expect(p.eventInserts).toHaveLength(MORNINGS.length - 1)
  })

  it('a later Google exception under the expected id rewrites the RDATE row as an override', () => {
    const p = planSync(
      state({ now: RDATE_NOW, firstSync: false, items: [child(nov(3, 14))], ...imported() }),
    )
    expect(p.eventInserts).toEqual([])
    expect(p.eventUpdates).toEqual([
      {
        id: 'm3',
        fields: expect.objectContaining({ title: 'Stretch (long)', startAt: nov(3, 14) }),
      },
    ])
    expect(linkOf(p, instanceId(nov(3, 14)))).toMatchObject({ eventId: 'm3', etag: '"c1"' })
    expect(p.linkDeletes).toEqual([])
  })

  describe('a Google exception under another id takes the RDATE link over', () => {
    const other = (fields: Partial<GoogleEvent> = {}): GoogleEvent =>
      child(nov(3, 14), { id: 'weekend0001_other', ...fields })

    it('rewrites the row under its own id and drops the RDATE link', () => {
      const p = planSync(
        state({ now: RDATE_NOW, firstSync: false, items: [other()], ...imported() }),
      )
      expect(p.eventInserts).toEqual([])
      expect(p.eventUpdates).toEqual([
        { id: 'm3', fields: expect.objectContaining({ title: 'Stretch (long)' }) },
      ])
      expect(linkOf(p, 'weekend0001_other')).toMatchObject({
        kind: 'override',
        state: 'active',
        eventId: 'm3',
        recurringEventId: 'weekend0001',
        originalStartAt: nov(3, 14),
        etag: '"c1"',
      })
      expect(linkOf(p, instanceId(nov(3, 14)))).toBeUndefined()
      expect(p.linkDeletes).toEqual([instanceId(nov(3, 14))])
    })

    it('deletes the row of a cancelled one and keeps the slot cancelled', () => {
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [other({ status: 'cancelled' })],
          ...imported(),
        }),
      )
      expect(p.eventDeletes).toEqual(['m3'])
      expect(linkOf(p, 'weekend0001_other')).toMatchObject({
        kind: 'cancelled',
        seriesId: 'sw',
        originalStartAt: nov(3, 14),
      })
      expect(p.linkDeletes).toEqual([instanceId(nov(3, 14))])
    })

    it('keeps a fixed row and detaches the link it moves under the new id', () => {
      const fixed = event('m3', { seriesId: 'sw', startAt: nov(3, 14), fixed: true })
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [other()],
          ...imported({ events: [['m3', fixed]] }),
        }),
      )
      expect(p.eventUpdates).toEqual([])
      expect(p.eventInserts).toEqual([])
      expect(linkOf(p, 'weekend0001_other')).toMatchObject({ state: 'detached', eventId: 'm3' })
      expect(p.linkDeletes).toEqual([instanceId(nov(3, 14))])
    })

    it('never brings back a row the person deleted', () => {
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [other()],
          ...imported({ links: [[instanceId(nov(3, 14)), sentinel(nov(3, 14), null)]] }),
        }),
      )
      expect(p.eventInserts).toEqual([])
      expect(linkOf(p, 'weekend0001_other')).toMatchObject({
        state: 'suppressed',
        suppression: 'deleted',
        eventId: null,
      })
      expect(p.linkDeletes).toEqual([instanceId(nov(3, 14))])
    })

    it('leaves a detached RDATE link and its row alone', () => {
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [other()],
          ...imported({
            links: [[instanceId(nov(3, 14)), sentinel(nov(3, 14), 'm3', { state: 'detached' })]],
          }),
        }),
      )
      expect(p.eventInserts).toEqual([])
      expect(p.eventUpdates).toEqual([])
      expect(linkOf(p, 'weekend0001_other')).toMatchObject({
        state: 'suppressed',
        suppression: 'match',
        eventId: null,
      })
      expect(p.linkDeletes).toEqual([])
    })
  })

  describe('a weekend master Google changed', () => {
    const edited = (recurrence: string[] = [...WEEKEND.recurrence!]): GoogleEvent => ({
      ...WEEKEND,
      etag: '"w2"',
      summary: 'Stretch more',
      recurrence,
    })

    it('rewrites each upcoming RDATE row and keeps it out of the rebuild', () => {
      const p = planSync(
        state({ now: RDATE_NOW, firstSync: false, items: [edited()], ...imported() }),
      )
      expect(p.eventInserts).toEqual([])
      expect(p.eventUpdates.map((u) => u.id)).toEqual(['m2', 'm3', 'm4', 'm5', 'm6'])
      expect(p.eventUpdates[0]!.fields).toEqual({
        title: 'Stretch more',
        description: 'Mat by the window',
        location: 'Living room',
        startAt: nov(2, 14),
        endAt: new Date(nov(2, 14).getTime() + HALF_HOUR_MS),
        allDay: false,
      })
      for (const at of MORNINGS)
        expect(linkOf(p, instanceId(at))).toMatchObject({ etag: RDATE_ETAG })
      const kept = p.generations[0]!.keptStartAtMs
      for (const at of MORNINGS) expect(kept.has(at.getTime())).toBe(true)
    })

    it.each(['private', 'confidential'])(
      'makes each rewritten RDATE row private when Google marks the master %s',
      (visibility) => {
        const p = planSync(
          state({
            now: RDATE_NOW,
            firstSync: false,
            items: [{ ...edited(), visibility }],
            ...imported(),
          }),
        )
        expect(p.eventUpdates.map((u) => u.id)).toEqual(['m2', 'm3', 'm4', 'm5', 'm6'])
        for (const u of p.eventUpdates) expect(u.fields).toMatchObject({ visibility: 'private' })
      },
    )

    it('drops a removed RDATE: its row and link go, a held row stays with its link detached', () => {
      const fixed = event('m4', { seriesId: 'sw', startAt: nov(4, 14), fixed: true })
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [edited(['RRULE:FREQ=WEEKLY;BYDAY=SA,SU', 'RDATE:20261102T140000Z'])],
          ...imported({ events: [['m4', fixed]] }),
        }),
      )
      expect([...p.eventDeletes].sort()).toEqual(['m3', 'm5', 'm6'])
      expect([...p.linkDeletes].sort()).toEqual(
        [nov(3, 14), nov(5, 14), nov(6, 14)].map(instanceId).sort(),
      )
      expect(linkOf(p, instanceId(nov(4, 14)))).toMatchObject({ state: 'detached', eventId: 'm4' })
      expect(p.eventUpdates.map((u) => u.id)).toEqual(['m2'])
    })

    it('leaves the slot of a dropped RDATE to the rule, and holds one that stays (#1116)', () => {
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [edited(['RRULE:FREQ=WEEKLY;BYDAY=SA,SU,MO,TU,WE,TH', 'RDATE:20261106T140000Z'])],
          ...imported({
            // Tuesday's row the person fixed; Wednesday's they deleted.
            events: [['m3', event('m3', { seriesId: 'sw', startAt: nov(3, 14), fixed: true })]],
            links: [[instanceId(nov(4, 14)), sentinel(nov(4, 14), null)]],
          }),
        }),
      )
      expect([...p.linkDeletes].sort()).toEqual([nov(2, 14), nov(5, 14)].map(instanceId).sort())
      expect(linkOf(p, instanceId(nov(4, 14)))).toMatchObject({
        state: 'suppressed',
        suppression: 'deleted',
      })
      const skipped = p.generations[0]!.skipStartAtMs
      expect(MORNINGS.filter((at) => skipped.has(at.getTime()))).toEqual(
        [3, 4, 6].map((day) => nov(day, 14)),
      )
    })

    it.each([
      ['the expected id', instanceId(nov(3, 14))],
      ['another id', 'weekend0001_other'],
    ])('a dropped RDATE a listed child holds goes on as that child, under %s (#1116)', (_n, id) => {
      const recurrence = ['RRULE:FREQ=WEEKLY;BYDAY=SA,SU,MO,TU,WE,TH,FR']
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [edited(recurrence), child(nov(3, 14), { id })],
          ...imported(),
        }),
      )
      expect([...p.eventDeletes].sort()).toEqual(['m2', 'm4', 'm5', 'm6'])
      expect(p.eventUpdates.map((u) => u.id)).toEqual(['m3'])
      expect(linkOf(p, id)).toMatchObject({ state: 'active', eventId: 'm3', etag: '"c1"' })
      expect(p.generations[0]!.skipStartAtMs.has(nov(3, 14).getTime())).toBe(true)
    })

    it('adds no RDATE on the instant of a checked-in row the clear keeps (#771)', () => {
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [edited([...WEEKEND.recurrence!, 'RDATE:20261110T150000Z,20261111T150000Z'])],
          ...imported({
            events: [
              ['k1', event('k1', { seriesId: 'sw', startAt: nov(10, 15), checkedIn: true })],
              ['k2', event('k2', { seriesId: 'sw', startAt: nov(11, 15), checkedIn: false })],
            ],
          }),
        }),
      )
      // k1 keeps its instant; k2, named by no check-in, goes with the clear and the RDATE fills it.
      expect(startsOf(p)).toEqual([nov(11, 15).getTime()])
      expect(linkOf(p, instanceId(nov(10, 15)))).toBeUndefined()
      expect(p.seriesClears).toEqual(['sw'])
      const kept = p.generations[0]!.keptStartAtMs
      expect(kept.has(nov(10, 15).getTime())).toBe(true)
    })

    it('a checked-in row of another series holds no RDATE instant of this one', () => {
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [edited([...WEEKEND.recurrence!, 'RDATE:20261110T160000Z'])],
          ...imported({
            events: [
              ['k1', event('k1', { seriesId: 'other', startAt: nov(10, 16), checkedIn: true })],
            ],
          }),
        }),
      )
      expect(startsOf(p)).toEqual([nov(10, 16).getTime()])
    })

    describe('the rows the rebuild keeps hold their instant (#771)', () => {
      const RDATES = [...WEEKEND.recurrence!, 'RDATE:20261110T150000Z']
      const rebuild = (
        events: [string, TargetEvent][],
        extra: { now?: Date; items?: GoogleEvent[]; links?: [string, LinkRow][] } = {},
      ): ReturnType<typeof planSync> =>
        planSync(
          state({
            now: extra.now ?? RDATE_NOW,
            firstSync: false,
            items: extra.items ?? [edited(RDATES)],
            ...imported({ events, links: extra.links }),
          }),
        )
      const heldAt = (p: ReturnType<typeof planSync>, at: Date): boolean =>
        p.generations[0]!.keptStartAtMs.has(at.getTime())

      it.each<[string, Partial<TargetEvent>]>([
        ['a fixed row', { fixed: true }],
        ['a fixed, checked-in row', { fixed: true, checkedIn: true }],
      ])('adds no RDATE beside %s the clear keeps', (_n, fields) => {
        const kept = event('k1', { seriesId: 'sw', startAt: nov(10, 15), ...fields })
        const p = rebuild([['k1', kept]])
        expect(p.seriesClears).toEqual(['sw'])
        expect(startsOf(p)).toEqual([])
        expect(linkOf(p, instanceId(nov(10, 15)))).toBeUndefined()
        expect(heldAt(p, nov(10, 15))).toBe(true)
      })

      it('holds no instant of a past checked-in row, which the rebuild never reads', () => {
        const past = event('k1', { seriesId: 'sw', startAt: nov(9, 15), checkedIn: true })
        const p = rebuild([['k1', past]], { now: nov(10, 0) })
        expect(p.seriesClears).toEqual(['sw'])
        expect(heldAt(p, nov(9, 15))).toBe(false)
      })

      it.each<[string, Partial<TargetEvent>]>([
        ['an upcoming completed row', {}],
        ['an upcoming completed, checked-in row', { checkedIn: true }],
      ])('adds no RDATE beside %s the clear keeps (#880)', (_n, fields) => {
        const done = event('k1', {
          seriesId: 'sw',
          startAt: nov(10, 15),
          status: 'completed',
          ...fields,
        })
        const p = rebuild([['k1', done]])
        expect(p.seriesClears).toEqual(['sw'])
        expect(startsOf(p)).toEqual([])
        expect(linkOf(p, instanceId(nov(10, 15)))).toBeUndefined()
        expect(heldAt(p, nov(10, 15))).toBe(true)
      })

      it('holds no instant of a past completed row, which no RDATE reaches', () => {
        const done = event('k1', { seriesId: 'sw', startAt: nov(9, 15), status: 'completed' })
        const p = rebuild([['k1', done]], { now: nov(10, 0) })
        expect(heldAt(p, nov(9, 15))).toBe(false)
      })

      it('leaves a checked-in row another link names to that link, not to the clear', () => {
        const named = event('k1', { seriesId: 'sw', startAt: nov(10, 15), checkedIn: true })
        const p = rebuild([['k1', named]], {
          links: [['other0001', link('other0001', { kind: 'instance', eventId: 'k1' })]],
        })
        expect(startsOf(p)).toEqual([nov(10, 15).getTime()])
      })

      it('keeps a checked-in row a cancellation names, and its instant (#813)', () => {
        const kept = event('k1', { seriesId: 'sw', startAt: nov(10, 15), checkedIn: true })
        const cancelled = child(nov(10, 15), { status: 'cancelled' })
        const p = rebuild([['k1', kept]], { items: [edited(RDATES), cancelled] })
        expect(p.eventDeletes).toEqual([])
        expect(heldAt(p, nov(10, 15))).toBe(true)
      })

      it('drops the instant of an unchecked row this run deletes', () => {
        const gone = event('k1', { seriesId: 'sw', startAt: nov(10, 15) })
        const cancelled = child(nov(10, 15), { status: 'cancelled' })
        const p = rebuild([['k1', gone]], { items: [edited(RDATES), cancelled] })
        expect(p.eventDeletes).toEqual(['k1'])
        expect(heldAt(p, nov(10, 15))).toBe(false)
      })
    })

    it('adds a new RDATE and leaves a past one, a suppressed one and a Google one as they are', () => {
      // Sunday Nov 1, 10:00: off the 09:00 rule, and already past.
      const past = nov(1, 15)
      const p = planSync(
        state({
          now: new Date('2026-11-02T00:00:00Z'),
          firstSync: false,
          items: [
            edited([
              ...WEEKEND.recurrence!,
              'RDATE:20261101T150000Z,20261110T150000Z,20261111T150000Z,20261112T150000Z',
            ]),
          ],
          ...imported({
            links: [
              [instanceId(past), sentinel(past, 'p1')],
              [instanceId(nov(11, 15)), sentinel(nov(11, 15), null, { state: 'suppressed' })],
              [instanceId(nov(12, 15)), sentinel(nov(12, 15), 'g1', { etag: '"google"' })],
            ],
            events: [
              ['p1', event('p1', { seriesId: 'sw', startAt: past })],
              ['g1', event('g1', { seriesId: 'sw', startAt: nov(12, 16) })],
            ],
          }),
        }),
      )
      expect(startsOf(p)).toEqual([nov(10, 15).getTime()])
      expect(linkOf(p, instanceId(nov(10, 15)))).toMatchObject({ etag: RDATE_ETAG })
      const touched = p.eventUpdates.map((u) => u.id)
      expect(touched).not.toContain('p1')
      expect(touched).not.toContain('g1')
      expect(linkOf(p, instanceId(past))).toBeUndefined()
      expect(linkOf(p, instanceId(nov(11, 15)))).toBeUndefined()
      expect(linkOf(p, instanceId(nov(12, 15)))).toBeUndefined()
      expect(p.eventDeletes).toEqual([])
    })

    it('marks a target-less RDATE link suppressed and never recreates its row', () => {
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [edited()],
          ...imported({ links: [[instanceId(nov(3, 14)), sentinel(nov(3, 14), null)]] }),
        }),
      )
      expect(p.eventInserts).toEqual([])
      expect(linkOf(p, instanceId(nov(3, 14)))).toMatchObject({
        state: 'suppressed',
        suppression: 'deleted',
      })
    })

    it('leaves the RDATEs of a fixed series alone', () => {
      const base = imported()
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [edited()],
          ...base,
          series: map([['sw', { ...base.series.get('sw')!, fixed: true }]]),
        }),
      )
      expect(p.eventInserts).toEqual([])
      expect(p.eventUpdates).toEqual([])
      expect(p.linkDeletes).toEqual([])
    })
  })

  /** The imported weekend series' links as a deselected calendar's donors (#377). */
  function donorsOf(base: Pick<SyncState, 'links'>): DonorLink[] {
    return [...base.links.values()].map((l, i) => ({
      ...l,
      googleEventId: `a-${l.googleEventId}`,
      recurringEventId: l.recurringEventId === null ? null : 'a-weekend0001',
      state: 'detached',
      etag: DESELECTED_ETAG,
      icalUid: 'weekend0001@google.com',
      id: `l${i}`,
      calendarId: 'a@example.com',
      createdAt: RDATE_NOW,
    }))
  }

  it.each([
    ['a full list', { fullList: true }],
    ['its iCalUID listed whole', { wholeUids: new Set(['weekend0001@google.com']) }],
  ])(
    'moves a deselected calendar’s RDATE links with their master, %s: no second row (#377)',
    (_, listing) => {
      const base = imported()
      const donors = donorsOf(base)
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [WEEKEND],
          donors,
          events: base.events,
          series: base.series,
          ...listing,
        }),
      )
      expect(p.eventInserts).toEqual([])
      expect(p.seriesInserts).toEqual([])
      expect(p.moves).toEqual(
        donors.map((d, i) => ({
          linkId: d.id,
          fromCalendarId: 'a@example.com',
          googleEventId: i === 0 ? 'weekend0001' : instanceId(MORNINGS[i - 1]!),
          recurringEventId: i === 0 ? null : 'weekend0001',
        })),
      )
      MORNINGS.forEach((at, i) => {
        expect(linkOf(p, instanceId(at))).toMatchObject({
          state: 'active',
          eventId: `m${i + 2}`,
          etag: RDATE_ETAG,
        })
      })
      expect(p.eventUpdates.map((u) => u.id)).toEqual(['m2', 'm3', 'm4', 'm5', 'm6'])
    },
  )

  it('moves a donated RDATE row the person edited without rewriting it, its link active (#901)', () => {
    const second = MORNINGS[1]!
    const base = imported({
      events: [
        [
          'm3',
          event('m3', {
            seriesId: 'sw',
            startAt: second,
            endAt: new Date(second.getTime() + 2 * HALF_HOUR_MS),
            editedSinceSync: true,
          }),
        ],
      ],
    })
    const donors = donorsOf(base)
    const p = planSync(
      state({
        now: RDATE_NOW,
        firstSync: false,
        fullList: true,
        items: [WEEKEND],
        donors,
        events: base.events,
        series: base.series,
      }),
    )
    expect(p.moves.map((m) => m.googleEventId)).toContain(instanceId(second))
    expect(p.eventUpdates.map((u) => u.id)).toEqual(['m2', 'm4', 'm5', 'm6'])
    expect(p.eventDeletes).toEqual([])
    expect(p.eventInserts).toEqual([])
    expect(linkOf(p, instanceId(second))).toMatchObject({
      kind: 'override',
      state: 'active',
      eventId: 'm3',
      etag: RDATE_ETAG,
    })
  })

  describe('a donated RDATE series Google left on its schedule (#909)', () => {
    /** The move of the imported series, renamed in Cybond, each RDATE row read with `text`. */
    const move = (text: Partial<TargetEvent> = {}, item: GoogleEvent = WEEKEND) => {
      const base = imported({
        events: MORNINGS.map((at, i) => [
          `m${i + 2}`,
          event(`m${i + 2}`, {
            seriesId: 'sw',
            startAt: at,
            endAt: new Date(at.getTime() + HALF_HOUR_MS),
            ...text,
          }),
        ]),
      })
      return planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          fullList: true,
          items: [item],
          donors: donorsOf(base),
          events: base.events,
          series: map([['sw', { ...base.series.get('sw')!, title: 'Stretch (mine)' }]]),
        }),
      )
    }
    const GOOGLE_TEXT = {
      title: 'Stretch',
      description: 'Mat by the window',
      location: 'Living room',
    }

    it('moves whole, a new RDATE joining it: no clear, no rebuild', () => {
      const added = nov(10, 14)
      const recurrence = [...WEEKEND.recurrence!, 'RDATE;TZID=America/New_York:20261110T090000']
      const p = move(GOOGLE_TEXT, { ...WEEKEND, recurrence })
      expect(p.seriesClears).toEqual([])
      expect(p.seriesUpdates).toEqual([])
      expect(p.generations).toEqual([])
      expect(p.eventDeletes).toEqual([])
      expect(p.linkDeletes).toEqual([])
      expect(linkOf(p, 'weekend0001')).toMatchObject({ state: 'active', seriesId: 'sw' })
      MORNINGS.forEach((at, i) => {
        expect(linkOf(p, instanceId(at))).toMatchObject({ state: 'active', eventId: `m${i + 2}` })
      })
      expect(p.eventInserts).toEqual([expect.objectContaining({ seriesId: 'sw', startAt: added })])
      expect(linkOf(p, instanceId(added))).toMatchObject({
        kind: 'override',
        eventId: p.eventInserts[0]!.id,
        etag: RDATE_ETAG,
      })
    })

    it('counts no RDATE row the rewrite leaves as it was', () => {
      expect(move(GOOGLE_TEXT).summary).toMatchObject({ created: 0, updated: 0, removed: 0 })
    })

    it.each<[string, Partial<TargetEvent>]>([
      ['title', { title: 'Stretch, old' }],
      ['description', { description: null }],
      ['location', { location: 'Garage' }],
      ['start', { startAt: nov(9, 14) }],
      ['end', { endAt: nov(9, 15) }],
      ['all-day flag', { allDay: true }],
    ])('counts each RDATE row whose %s it changes', (_, differs) => {
      const p = move({ ...GOOGLE_TEXT, ...differs })
      expect(p.summary).toMatchObject({ updated: MORNINGS.length })
    })
  })

  it('a delta takes no donated RDATE-instant row as the master’s: it may be an exception', () => {
    // A delta lists what changed: an unlisted donor at an RDATE instant may be
    // Google's exception of it, so its row is left and its slot held; a later
    // full list moves it.
    const base = imported()
    const donors = donorsOf(base)
    const p = planSync(
      state({
        now: RDATE_NOW,
        firstSync: false,
        items: [WEEKEND],
        donors,
        events: base.events,
        series: base.series,
      }),
    )
    expect(p.moves.map((m) => m.googleEventId)).toEqual(['weekend0001'])
    expect(p.eventUpdates).toEqual([])
    expect(p.eventInserts).toEqual([])
    for (const at of MORNINGS) expect(linkOf(p, instanceId(at))).toBeUndefined()
  })

  it('a listed Google exception of a donated RDATE instant keeps its own etag and text', () => {
    const base = imported()
    const donors = donorsOf(base)
    const first = MORNINGS[0]!
    const later = new Date(first.getTime() + HALF_HOUR_MS * 2)
    const exception: GoogleEvent = {
      id: instanceId(first),
      etag: '"c1"',
      status: 'confirmed',
      summary: 'Stretch, later',
      iCalUID: 'weekend0001@google.com',
      recurringEventId: 'weekend0001',
      originalStartTime: { dateTime: first.toISOString(), timeZone: TZ },
      start: { dateTime: later.toISOString(), timeZone: TZ },
      end: { dateTime: new Date(later.getTime() + HALF_HOUR_MS).toISOString(), timeZone: TZ },
    }
    const p = planSync(
      state({
        now: RDATE_NOW,
        firstSync: false,
        fullList: true,
        items: [WEEKEND, exception],
        donors,
        events: base.events,
        series: base.series,
      }),
    )
    expect(linkOf(p, instanceId(first))).toMatchObject({ eventId: 'm2', etag: '"c1"' })
    expect(p.eventUpdates.filter((u) => u.id === 'm2')).toEqual([
      { id: 'm2', fields: expect.objectContaining({ title: 'Stretch, later', startAt: later }) },
    ])
  })

  describe('a fallback weekend master that maps once RDATE is read', () => {
    const instance = (at: Date, eventId: string): LinkRow =>
      link(instanceId(at), {
        kind: 'instance',
        eventId,
        recurringEventId: 'weekend0001',
        originalStartAt: at,
      })

    const row = (
      id: string,
      at: Date,
      fields: Partial<TargetEvent> = {},
    ): [string, TargetEvent] => [
      id,
      event(id, { startAt: at, endAt: new Date(at.getTime() + HALF_HOUR_MS), ...fields }),
    ]

    it('adopts its expanded RDATE instances as RDATE rows, a held one included (#756)', () => {
      const movedTo = nov(4, 15)
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          fullList: true,
          items: [{ ...WEEKEND, etag: '"w2"' }],
          links: map<LinkRow>([
            ['weekend0001', link('weekend0001', { kind: 'fallback' })],
            [instanceId(nov(2, 14)), instance(nov(2, 14), 'i2')],
            [instanceId(nov(3, 14)), instance(nov(3, 14), 'i3')],
            [instanceId(nov(4, 14)), instance(nov(4, 14), 'i4')],
            ['weekend0001_x5', { ...instance(nov(5, 14), 'i5'), googleEventId: 'weekend0001_x5' }],
          ]),
          events: map([
            row('i2', nov(2, 14)),
            row('i3', nov(3, 14), { fixed: true }),
            row('i4', movedTo),
            row('i5', nov(5, 14)),
          ]),
        }),
      )
      const seriesId = linkOf(p, 'weekend0001')!.seriesId!
      expect(p.eventDeletes).toEqual([])
      // The master changed since it was stored: the plain rows take its text,
      // the fixed one keeps its own, as any Google edit leaves it.
      // Marked as the adoption's, so the sync leaves their links as written (#419).
      expect(p.eventUpdates).toEqual(
        ['i2', 'i5'].map((id) => ({
          id,
          fields: {
            title: WEEKEND.summary,
            description: WEEKEND.description,
            location: WEEKEND.location,
          },
          adoption: true,
        })),
      )
      // Only Nov 6 is new; Nov 4's original slot is held by its moved row.
      expect(startsOf(p)).toEqual([nov(6, 14).getTime()])
      expect(p.adoptions).toEqual(
        ['i2', 'i3', 'i4', 'i5'].map((eventId) => ({ eventId, seriesId })),
      )
      for (const [at, eventId] of [
        [nov(2, 14), 'i2'],
        [nov(3, 14), 'i3'],
        [nov(5, 14), 'i5'],
      ] as const) {
        expect(linkOf(p, instanceId(at))).toMatchObject({
          kind: 'override',
          state: 'active',
          eventId,
          originalStartAt: at,
          etag: RDATE_ETAG,
        })
      }
      expect(linkOf(p, instanceId(nov(4, 14)))).toMatchObject({
        kind: 'override',
        state: 'active',
        eventId: 'i4',
        originalStartAt: nov(4, 14),
        etag: '"old"',
      })
      // The stored link under another id gives its row to Google's instance id.
      expect(p.linkDeletes).toEqual(['weekend0001_x5'])
      const options = generationOptions(p.generations[0]!, RDATE_NOW)
      expect(options.skipStartAtMs?.has(movedTo.getTime())).toBe(true)
    })

    it('makes an adopted row private when Google marks the master so', () => {
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          fullList: true,
          items: [{ ...WEEKEND, etag: '"w2"', visibility: 'confidential' }],
          links: map<LinkRow>([
            ['weekend0001', link('weekend0001', { kind: 'fallback' })],
            [instanceId(nov(2, 14)), instance(nov(2, 14), 'i2')],
          ]),
          events: map([row('i2', nov(2, 14), { visibility: 'public' })]),
        }),
      )
      expect(p.eventUpdates).toEqual([
        {
          id: 'i2',
          fields: expect.objectContaining({ title: WEEKEND.summary, visibility: 'private' }),
          adoption: true,
        },
      ])
    })

    it('marks an adopted row’s own Google edit as no adoption’s (#419)', () => {
      // A listed child of the converting master edits the moved, so not exact, row:
      // that rewrite is the child's, and the sync judges its link as any other.
      const movedTo = nov(4, 15)
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          fullList: true,
          items: [
            { ...WEEKEND, etag: '"w2"' },
            child(nov(4, 14), {
              start: { dateTime: movedTo.toISOString(), timeZone: TZ },
              end: {
                dateTime: new Date(movedTo.getTime() + HALF_HOUR_MS).toISOString(),
                timeZone: TZ,
              },
            }),
          ],
          links: map<LinkRow>([
            ['weekend0001', link('weekend0001', { kind: 'fallback' })],
            [instanceId(nov(2, 14)), instance(nov(2, 14), 'i2')],
            [instanceId(nov(4, 14)), instance(nov(4, 14), 'i4')],
          ]),
          events: map([row('i2', nov(2, 14)), row('i4', movedTo)]),
        }),
      )
      expect(p.adoptions.map((a) => a.eventId)).toEqual(['i2', 'i4'])
      expect(p.eventUpdates).toEqual([
        expect.objectContaining({ id: 'i2', adoption: true }),
        { id: 'i4', fields: expect.objectContaining({ title: 'Stretch (long)' }) },
      ])
    })

    it('puts no RDATE row on the start of an off-rule row it keeps (#904)', () => {
      // A Monday instance, off the new rule: the person moved it onto the Nov 4 RDATE.
      const monday = new Date('2026-10-26T13:00:00Z')
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          fullList: true,
          items: [WEEKEND],
          links: map<LinkRow>([
            ['weekend0001', link('weekend0001', { kind: 'fallback', etag: '"w1"' })],
            [instanceId(monday), instance(monday, 'kept')],
          ]),
          events: map([row('kept', nov(4, 14), { editedSinceSync: true })]),
        }),
      )
      expect(p.eventDeletes).toEqual([])
      expect(linkOf(p, instanceId(monday))).toMatchObject({ state: 'detached', eventId: 'kept' })
      expect(linkOf(p, instanceId(nov(4, 14)))).toBeUndefined()
      expect(startsOf(p)).toEqual([2, 3, 5, 6].map((day) => nov(day, 14).getTime()))
    })

    it('holds no RDATE for a kept row with no start (#904)', () => {
      const monday = new Date('2026-10-26T13:00:00Z')
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          fullList: true,
          items: [WEEKEND],
          links: map<LinkRow>([
            ['weekend0001', link('weekend0001', { kind: 'fallback', etag: '"w1"' })],
            [instanceId(monday), instance(monday, 'kept')],
          ]),
          events: map([row('kept', monday, { startAt: null, editedSinceSync: true })]),
        }),
      )
      expect(p.eventDeletes).toEqual([])
      expect(startsOf(p)).toEqual([2, 3, 4, 5, 6].map((day) => nov(day, 14).getTime()))
    })

    it('in a delta, keeps each unlisted instance as an override with its link (#756)', () => {
      // A delta lists only what changed, so a row's text (a text-only Google
      // exception it was imported from) is unknown: no row turns plain.
      const saturday = nov(7, 14)
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          items: [{ ...WEEKEND, etag: '"w2"' }],
          links: map<LinkRow>([
            ['weekend0001', link('weekend0001', { kind: 'fallback', etag: '"w1"' })],
            [instanceId(saturday), instance(saturday, 'ex')],
            [instanceId(nov(2, 14)), instance(nov(2, 14), 'i2')],
          ]),
          events: map([row('ex', saturday), row('i2', nov(2, 14))]),
        }),
      )
      const seriesId = linkOf(p, 'weekend0001')!.seriesId!
      expect(p.eventDeletes).toEqual([])
      expect(p.eventUpdates).toEqual([])
      expect(p.adoptions).toEqual(['ex', 'i2'].map((eventId) => ({ eventId, seriesId })))
      expect(p.linkDeletes).toEqual([])
      for (const [at, eventId] of [
        [saturday, 'ex'],
        [nov(2, 14), 'i2'],
      ] as const) {
        expect(linkOf(p, instanceId(at))).toMatchObject({
          kind: 'override',
          state: 'active',
          eventId,
          originalStartAt: at,
          etag: '"old"',
        })
      }
      expect(startsOf(p)).not.toContain(nov(2, 14).getTime())
      const skip = p.generations[0]!.skipStartAtMs
      expect(skip.has(saturday.getTime())).toBe(true)
    })

    it("turns the owner's pair, both stored as fallbacks, into two series with no duplicate", () => {
      const stamp = (at: Date): string => at.toISOString().replaceAll(/[-:]|\.\d{3}/g, '')
      const fallbackLinks: [string, LinkRow][] = [
        ['weekend0001', link('weekend0001', { kind: 'fallback', etag: '"w1"' })],
        ['weekday0001', link('weekday0001', { kind: 'fallback', etag: '"d1"' })],
      ]
      const rows: [string, TargetEvent][] = []
      const expand = (masterId: string, at: Date): void => {
        const id = `${masterId}_${stamp(at)}`
        const eventId = `row-${id}`
        fallbackLinks.push([
          id,
          link(id, { kind: 'instance', eventId, recurringEventId: masterId, originalStartAt: at }),
        ])
        rows.push(row(eventId, at))
      }
      // Google's expansion over [now - 30 days, now + 8 weeks): Oct 23 - Dec 19.
      for (let day = Date.UTC(2026, 9, 23); day < Date.UTC(2026, 11, 20); day += 86_400_000) {
        const offset = day < Date.UTC(2026, 10, 1) ? 4 : 5
        const weekday = new Date(day).getUTCDay()
        const morning = new Date(day + (9 + offset) * 3_600_000)
        const evening = new Date(day + (18 + offset) * 3_600_000)
        const rdate = MORNINGS.some((m) => m.getTime() === morning.getTime())
        const weekend = weekday === 0 || weekday === 6
        if (day >= Date.UTC(2026, 9, 24) && (weekend || rdate)) expand('weekend0001', morning)
        if (
          weekday >= 1 &&
          weekday <= 5 &&
          !EVENINGS.some((e) => e.getTime() === evening.getTime())
        )
          expand('weekday0001', evening)
      }
      const p = planSync(
        state({
          now: RDATE_NOW,
          firstSync: false,
          fullList: true,
          items: [WEEKEND, WEEKDAY],
          links: map<LinkRow>(fallbackLinks),
          events: map<TargetEvent>(rows),
        }),
      )
      expect(p.seriesInserts).toHaveLength(2)
      expect(p.eventInserts).toEqual([])
      expect(p.eventDeletes).toEqual([])
      expect(p.adoptions).toHaveLength(rows.length)
      MORNINGS.forEach((at) => {
        expect(linkOf(p, instanceId(at))).toMatchObject({
          kind: 'override',
          state: 'active',
          eventId: `row-${instanceId(at)}`,
          etag: RDATE_ETAG,
        })
      })
      expect(p.linkDeletes).toHaveLength(rows.length - MORNINGS.length)
      const generated = p.generations.flatMap((g) =>
        generateSeriesSeeds({
          series: g.series,
          window: g.window,
          existingStartAtMs: generationOptions(g, RDATE_NOW).skipStartAtMs,
        }).map((seed) => seed.startAt.getTime()),
      )
      const all = [...generated, ...rows.map(([, r]) => r.startAt!.getTime())]
      expect(new Set(all).size).toBe(all.length)
      const week = all.filter((t) => t >= nov(2, 5).getTime() && t < nov(7, 5).getTime())
      expect(week.sort((a, b) => a - b)).toEqual(MORNINGS.map((d) => d.getTime()))
      for (const evening of EVENINGS) expect(all).not.toContain(evening.getTime())
    })
  })
})

describe('planSync: a stored fallback master that now maps adopts its rows (#756)', () => {
  // Swim, Tuesdays and Thursdays 10:00-10:30 New York, stored as a fallback
  // before the mapper read it; Google excludes Jan 19 and Feb 4.
  const TWICE: GoogleEvent = {
    id: 'twice0001',
    etag: '"t1"',
    status: 'confirmed',
    summary: 'Swim',
    iCalUID: 'twice0001@google.com',
    start: { dateTime: '2026-12-01T10:00:00-05:00', timeZone: TZ },
    end: { dateTime: '2026-12-01T10:30:00-05:00', timeZone: TZ },
    recurrence: [
      'EXDATE;TZID=America/New_York:20270119T100000,20270204T100000',
      'RRULE:FREQ=WEEKLY;BYDAY=TU,TH',
    ],
  }
  const HALF = 30 * 60_000
  const dec = (day: number): Date => new Date(Date.UTC(2026, 11, day, 15))
  const jan = (day: number, hour = 15): Date => new Date(Date.UTC(2027, 0, day, hour))
  const feb = (day: number): Date => new Date(Date.UTC(2027, 1, day, 15))
  const inst = (
    id: string,
    at: Date | null,
    eventId: string | null,
    fields: Partial<LinkRow> = {},
  ) =>
    link(id, {
      kind: 'instance',
      eventId,
      recurringEventId: 'twice0001',
      originalStartAt: at,
      etag: '"i"',
      icalUid: 'twice0001@google.com',
      ...fields,
    })
  const row = (id: string, at: Date, fields: Partial<TargetEvent> = {}): [string, TargetEvent] => [
    id,
    event(id, { startAt: at, endAt: new Date(at.getTime() + HALF), ...fields }),
  ]
  const links = map<LinkRow>([
    ['twice0001', link('twice0001', { kind: 'fallback', etag: '"t1"' })],
    ['tw_plain', inst('tw_plain', jan(7), 'e_plain')],
    ['tw_past', inst('tw_past', dec(29), 'e_past')],
    ['tw_done', inst('tw_done', dec(31), 'e_done')],
    ['tw_fixed', inst('tw_fixed', jan(12), 'e_fixed')],
    ['tw_moved', inst('tw_moved', jan(14), 'e_moved')],
    ['tw_edit', inst('tw_edit', jan(21), 'e_edit')],
    ['tw_ex', inst('tw_ex', jan(19), 'e_ex')],
    ['tw_exheld', inst('tw_exheld', feb(4), 'e_exheld')],
    ['tw_nostart', inst('tw_nostart', null, 'e_nostart')],
    ['tw_gone', inst('tw_gone', jan(26), null, { state: 'suppressed' })],
    ['tw_missing', inst('tw_missing', jan(28), 'e_missing')],
    ['tw_lost', inst('tw_lost', null, null, { state: 'detached' })],
  ])
  const events = map<TargetEvent>([
    row('e_plain', jan(7)),
    row('e_past', dec(29)),
    row('e_done', dec(31), { status: 'completed' }),
    row('e_fixed', jan(12), { fixed: true }),
    row('e_moved', jan(14, 17)),
    row('e_edit', jan(21), { editedSinceSync: true }),
    row('e_ex', jan(19)),
    row('e_exheld', feb(4), { editedSinceSync: true }),
    row('e_nostart', feb(1)),
  ])
  const remap = (items: GoogleEvent[]) =>
    planSync(state({ firstSync: false, fullList: true, items, links, events }))
  const child = (of: string, at: Date, fields: Partial<GoogleEvent> = {}): GoogleEvent => ({
    id: of,
    etag: '"c2"',
    status: 'confirmed',
    summary: 'Swim',
    iCalUID: 'twice0001@google.com',
    recurringEventId: 'twice0001',
    originalStartTime: { dateTime: at.toISOString(), timeZone: TZ },
    start: { dateTime: at.toISOString(), timeZone: TZ },
    end: { dateTime: new Date(at.getTime() + HALF).toISOString(), timeZone: TZ },
    ...fields,
  })

  it('converts under an unchanged etag and adopts every row with user data, deleting none', () => {
    const p = remap([TWICE])
    const seriesId = p.seriesInserts[0]!.id
    expect(p.seriesInserts).toHaveLength(1)
    expect(linkOf(p, 'twice0001')).toMatchObject({ kind: 'series', seriesId })
    expect(p.adoptions).toEqual(
      ['e_plain', 'e_past', 'e_done', 'e_fixed', 'e_moved', 'e_edit'].map((eventId) => ({
        eventId,
        seriesId,
      })),
    )
    expect(p.eventInserts).toEqual([])
    expect(p.eventUpdates).toEqual([])
    expect([...p.eventDeletes].sort()).toEqual(['e_ex', 'e_nostart'])
    expect(p.linkDeletes).toEqual(['tw_plain', 'tw_past', 'tw_done', 'tw_fixed'])
    expect(linkOf(p, 'tw_moved')).toEqual({
      googleEventId: 'tw_moved',
      kind: 'override',
      state: 'active',
      eventId: 'e_moved',
      seriesId: null,
      recurringEventId: 'twice0001',
      originalStartAt: jan(14),
      etag: '"i"',
      exdates: [],
      expandedThrough: null,
      icalUid: 'twice0001@google.com',
    })
    // The edited row's override carries the edit on, for a later move (#908).
    expect(linkOf(p, 'tw_edit')).toMatchObject({
      kind: 'override',
      eventId: 'e_edit',
      keepsEdit: true,
    })
    expect(linkOf(p, 'tw_ex')).toMatchObject({
      state: 'suppressed',
      eventId: null,
      releasedAt: NOW,
    })
    expect(linkOf(p, 'tw_nostart')).toMatchObject({
      state: 'suppressed',
      suppression: 'deleted',
      eventId: null,
    })
    expect(linkOf(p, 'tw_exheld')).toMatchObject({ state: 'detached', eventId: 'e_exheld' })
    // A row the person deleted keeps its slot as a suppressed override, through
    // the retag UPDATE (#765); a link whose row is only unread is left as it is.
    expect(linkOf(p, 'tw_gone')).toBeUndefined()
    expect(p.instanceRetags).toEqual(['tw_gone'])
    expect(linkOf(p, 'tw_missing')).toBeUndefined()
    expect(linkOf(p, 'tw_lost')).toBeUndefined()

    const g = p.generations[0]!
    expect(g.keptStartAtMs.has(jan(7).getTime())).toBe(true)
    expect(g.keptStartAtMs.has(jan(14, 17).getTime())).toBe(true)
    const seeds = generateSeriesSeeds({
      series: g.series,
      window: g.window,
      existingStartAtMs: generationOptions(g, NOW).skipStartAtMs,
    }).map((seed) => seed.startAt.getTime())
    for (const held of [jan(7), jan(12), jan(14), jan(14, 17), jan(19), jan(21), jan(26), jan(28)])
      expect(seeds).not.toContain(held.getTime())
    expect(seeds).not.toContain(feb(4).getTime())
    expect(seeds).toContain(feb(2).getTime())
    expect(seeds).toContain(feb(9).getTime())
  })

  it('holds the start of an off-rule row it keeps, so no twin is generated beside it (#904)', () => {
    // Both rows sit at an EXDATE; the person moved each onto a rule slot in
    // Cybond: the edited one to Tuesday Feb 9, the fixed one to Thursday Feb 11.
    const p = planSync(
      state({
        firstSync: false,
        fullList: true,
        items: [TWICE],
        links,
        events: new Map([
          ...events,
          row('e_exheld', feb(9), { editedSinceSync: true }),
          row('e_ex', feb(11), { fixed: true }),
        ]),
      }),
    )
    expect(p.eventDeletes).not.toContain('e_ex')
    expect(p.adoptions.map((a) => a.eventId)).not.toContain('e_exheld')
    expect(p.adoptions.map((a) => a.eventId)).not.toContain('e_ex')
    expect(linkOf(p, 'tw_exheld')).toMatchObject({ state: 'detached', eventId: 'e_exheld' })
    expect(linkOf(p, 'tw_ex')).toMatchObject({ state: 'detached', eventId: 'e_ex' })
    const g = p.generations[0]!
    const seeds = generateSeriesSeeds({
      series: g.series,
      window: g.window,
      existingStartAtMs: generationOptions(g, NOW).skipStartAtMs,
    }).map((seed) => seed.startAt.getTime())
    expect(seeds).not.toContain(feb(9).getTime())
    expect(seeds).not.toContain(feb(11).getTime())
    expect(seeds).toContain(feb(2).getTime())
  })

  describe('a kept off-rule row on a later run (#904 review)', () => {
    // The two kept rows of the case above: the edited one moved to Tuesday
    // Feb 9, the fixed one to Thursday Feb 11.
    const keptEvents = new Map([
      ...events,
      row('e_exheld', feb(9), { editedSinceSync: true }),
      row('e_ex', feb(11), { fixed: true }),
    ])
    /** Every slot a planned series' generation takes as filled. */
    const seedsOf = (g: SyncPlan['generations'][number]): number[] =>
      generateSeriesSeeds({
        series: g.series,
        window: g.window,
        existingStartAtMs: new Set([...g.skipStartAtMs, ...g.keptStartAtMs]),
      }).map((seed) => seed.startAt.getTime())
    /** The state a later run reads once the adoption run's batch has run. */
    const afterAdoption = (): Pick<SyncState, 'links' | 'events' | 'series'> => {
      const first = planSync(
        state({ firstSync: false, fullList: true, items: [TWICE], links, events: keptEvents }),
      )
      const series = first.seriesInserts[0]!
      const stored = new Map([...links].filter(([id]) => !first.linkDeletes.includes(id)))
      for (const write of first.links) stored.set(write.googleEventId, write)
      const adopted = new Set(first.adoptions.map((a) => a.eventId))
      const rows = new Map<string, TargetEvent>()
      for (const [id, row] of keptEvents) {
        if (first.eventDeletes.includes(id)) continue
        const seriesId = adopted.has(id) ? series.id : null
        rows.set(id, { ...row, seriesId, editedSinceSync: false })
      }
      return {
        links: stored,
        events: rows,
        series: new Map([[series.id, { ...series, createdAt: NOW, updatedAt: NOW } as SeriesRow]]),
      }
    }

    it('holds its start when Google later changes the rule, so the rebuild makes no twin', () => {
      // Google adds Fridays (etag t2): the series is rebuilt from the new rule.
      const fridays: GoogleEvent = {
        ...TWICE,
        etag: '"t2"',
        recurrence: [TWICE.recurrence![0]!, 'RRULE:FREQ=WEEKLY;BYDAY=TU,TH,FR'],
      }
      const p = planSync(state({ firstSync: false, items: [fridays], ...afterAdoption() }))
      const g = p.generations[0]!
      expect(g.rebuild).toBe(true)
      const seeds = seedsOf(g)
      expect(seeds).not.toContain(feb(9).getTime())
      expect(seeds).not.toContain(feb(11).getTime())
      expect(seeds).toContain(feb(12).getTime())
    })

    it('holds the original slot of a detached instance row, and of no active one (#898)', () => {
      const stored = afterAdoption()
      const later = new Map([
        ...stored.links,
        ['tw_moved', inst('tw_moved', feb(18), 'e_ex', { state: 'detached' })],
        ['tw_active', inst('tw_active', feb(23), 'e_exheld')],
      ])
      const changed = { ...TWICE, etag: '"t2"', summary: 'Renamed' }
      const p = planSync(state({ firstSync: false, items: [changed], ...stored, links: later }))
      const held = p.generations[0]!.skipStartAtMs
      expect(held.has(feb(18).getTime())).toBe(true)
      expect(held.has(feb(23).getTime())).toBe(false)
    })
  })

  describe('a slot whose row the person deleted (#765)', () => {
    // Beside `tw_gone` (suppressed): a kept row the person deleted later (its
    // detached link lost its target), a row deleted since the last run, whose
    // link no run has marked yet, and an instance Google dropped: the sync
    // deleted its row and released its link, so it is not the person's delete.
    const withKeptGone = new Map([
      ...links,
      ['tw_kept_gone', inst('tw_kept_gone', feb(16), null, { state: 'detached' })],
      ['tw_unmarked', inst('tw_unmarked', feb(25), null)],
      ['tw_dropped', inst('tw_dropped', feb(23), null, { state: 'suppressed', releasedAt: NOW })],
    ])
    const convert = (items: GoogleEvent[]) =>
      planSync(state({ firstSync: false, fullList: true, items, links: withKeptGone, events }))

    it('retags each link whose row the person deleted as a suppressed override, holding its slot', () => {
      const p = convert([TWICE])
      // `tw_lost` has no original start: nothing to hold, so it is left as it is;
      // `tw_dropped` was released by a Google delete: it follows Google.
      expect(p.instanceRetags).toEqual(['tw_gone', 'tw_kept_gone'])
      expect(linkOf(p, 'tw_dropped')).toBeUndefined()
      expect(linkOf(p, 'tw_unmarked')).toMatchObject({
        kind: 'override',
        state: 'suppressed',
        suppression: 'deleted',
        eventId: null,
        recurringEventId: 'twice0001',
        originalStartAt: feb(25),
      })
      const g = p.generations[0]!
      const seeds = generateSeriesSeeds({
        series: g.series,
        window: g.window,
        existingStartAtMs: generationOptions(g, NOW).skipStartAtMs,
      }).map((seed) => seed.startAt.getTime())
      expect(seeds).not.toContain(feb(16).getTime())
      expect(seeds).toContain(feb(18).getTime())
    })

    it('lets a same-run child of a target-less link read the suppressed override', () => {
      const p = convert([TWICE, child('tw_unmarked', feb(25), { etag: '"c3"' })])
      expect(linkOf(p, 'tw_unmarked')).toMatchObject({
        kind: 'override',
        state: 'suppressed',
        suppression: 'deleted',
      })
      expect(p.eventInserts).toEqual([])
    })

    it('leaves every such slot empty when Google later changes the rule', () => {
      const first = convert([TWICE])
      const series = first.seriesInserts[0]!
      // The batch as sync.ts runs it: deletes, the retag UPDATE, then the upsert.
      const stored = new Map([...withKeptGone].filter(([id]) => !first.linkDeletes.includes(id)))
      for (const id of first.instanceRetags) {
        stored.set(id, { ...stored.get(id)!, kind: 'override', state: 'suppressed' })
      }
      for (const write of first.links) stored.set(write.googleEventId, write)
      const adopted = new Set(first.adoptions.map((a) => a.eventId))
      const rows = new Map<string, TargetEvent>()
      for (const [id, row] of events) {
        if (first.eventDeletes.includes(id)) continue
        rows.set(id, { ...row, seriesId: adopted.has(id) ? series.id : null })
      }
      // Google adds Fridays (etag t2): the series is rebuilt from the new rule.
      const fridays: GoogleEvent = {
        ...TWICE,
        etag: '"t2"',
        recurrence: [TWICE.recurrence![0]!, 'RRULE:FREQ=WEEKLY;BYDAY=TU,TH,FR'],
      }
      const p = planSync(
        state({
          firstSync: false,
          items: [fridays],
          links: stored,
          events: rows,
          series: new Map([
            [series.id, { ...series, createdAt: NOW, updatedAt: NOW } as SeriesRow],
          ]),
        }),
      )
      const g = p.generations[0]!
      expect(g.rebuild).toBe(true)
      const seeds = generateSeriesSeeds({
        series: g.series,
        window: g.window,
        existingStartAtMs: new Set([...g.skipStartAtMs, ...g.keptStartAtMs]),
      }).map((seed) => seed.startAt.getTime())
      for (const deleted of [jan(26), feb(16), feb(25)]) {
        expect(seeds).not.toContain(deleted.getTime())
      }
      // The rebuild did run: a new Friday is generated, and the Tuesday Google
      // dropped then brought back, which the person never deleted.
      expect(seeds).toContain(feb(12).getTime())
      expect(seeds).toContain(feb(23).getTime())
      // A later run writes none of those links: suppressed, they stay as they are.
      for (const id of ['tw_gone', 'tw_kept_gone', 'tw_unmarked'])
        expect(linkOf(p, id)).toBeUndefined()
      expect(p.instanceRetags).toEqual([])
    })
  })

  it('holds no start of an off-rule row the adoption deletes', () => {
    // An untouched row off the rule, stood on Thursday Feb 11: it goes, so its slot fills.
    const p = planSync(
      state({
        firstSync: false,
        fullList: true,
        items: [TWICE],
        links,
        events: new Map([...events, row('e_ex', feb(11))]),
      }),
    )
    expect(p.eventDeletes).toContain('e_ex')
    const g = p.generations[0]!
    const seeds = generateSeriesSeeds({
      series: g.series,
      window: g.window,
      existingStartAtMs: generationOptions(g, NOW).skipStartAtMs,
    }).map((seed) => seed.startAt.getTime())
    expect(seeds).toContain(feb(11).getTime())
  })

  it('holds no start of a kept off-rule row a cancelled child then deletes in the same run', () => {
    const p = planSync(
      state({
        firstSync: false,
        fullList: true,
        items: [TWICE, child('tw_exheld', feb(4), { status: 'cancelled' })],
        links,
        events: new Map([...events, row('e_exheld', feb(9), { editedSinceSync: true })]),
      }),
    )
    expect(p.eventDeletes).toContain('e_exheld')
    const g = p.generations[0]!
    const seeds = generateSeriesSeeds({
      series: g.series,
      window: g.window,
      existingStartAtMs: generationOptions(g, NOW).skipStartAtMs,
    }).map((seed) => seed.startAt.getTime())
    expect(seeds).toContain(feb(9).getTime())
  })

  it('keeps the iCalUID on the series and override links, so #377 still dedupes them', () => {
    const p = remap([TWICE])
    const master = linkOf(p, 'twice0001')!
    expect(uidKeyOf({ ...master, originalStartAt: null })).toBe(uidKey(TWICE, TZ))
    const moved = linkOf(p, 'tw_moved')!
    expect(uidKeyOf(moved)).toBe(uidKey(child('x', jan(14)), TZ))
  })

  it("lets the same run's children read the adopted link", () => {
    const p = remap([
      TWICE,
      child('tw_moved', jan(14), { start: { dateTime: jan(14, 18).toISOString() } }),
      child('tw_plain', jan(7), { status: 'cancelled' }),
      child('tw_fixed', jan(12), { etag: '"i"' }),
    ])
    expect(p.eventInserts).toEqual([])
    expect(p.eventUpdates).toEqual([
      { id: 'e_moved', fields: expect.objectContaining({ startAt: jan(14, 18) }) },
    ])
    expect(p.eventDeletes).toContain('e_plain')
    expect(p.adoptions.map((a) => a.eventId)).not.toContain('e_plain')
    expect(linkOf(p, 'tw_moved')).toMatchObject({
      kind: 'override',
      etag: '"c2"',
      eventId: 'e_moved',
    })
    expect(linkOf(p, 'tw_plain')).toMatchObject({
      kind: 'cancelled',
      seriesId: p.seriesInserts[0]!.id,
    })
    expect(linkOf(p, 'tw_fixed')).toMatchObject({
      kind: 'override',
      eventId: 'e_fixed',
      etag: '"i"',
    })
    expect(p.linkDeletes).not.toContain('tw_plain')
    expect(p.linkDeletes).not.toContain('tw_fixed')
  })

  describe('moved in from a deselected calendar (#773)', () => {
    // The same fallback master and instance links, released by a deselect of
    // calendar FROM under its own Google ids; this calendar lists the master.
    const FROM = 'a@example.com'
    const here = (stamp: string): string => `twice0001_${stamp}`
    const donors: DonorLink[] = [...links.values()]
      .filter((l) => l.state === 'active')
      .map((l) => ({
        ...l,
        googleEventId: `a-${l.googleEventId}`,
        recurringEventId: l.recurringEventId === null ? null : 'a-twice0001',
        state: 'detached',
        etag: DESELECTED_ETAG,
        icalUid: 'twice0001@google.com',
        id: `d-${l.googleEventId}`,
        calendarId: FROM,
        createdAt: NOW,
      }))
    const donorOf = (id: string): DonorLink => donors.find((d) => d.id === `d-${id}`)!
    // `readDonors` marks each donor's row the person changed since the sync
    // last wrote its link (#901), as `readState` marks this calendar's.
    const moveIn = (extra: Partial<SyncState> = {}) =>
      planSync(
        state({ firstSync: false, fullList: true, items: [TWICE], donors, events, ...extra }),
      )
    const byLink = (a: { linkId: string }, b: { linkId: string }): number =>
      a.linkId < b.linkId ? -1 : 1

    it('adopts its instance rows into the new series, moving each link it keeps or drops', () => {
      const p = moveIn()
      const seriesId = p.seriesInserts[0]!.id
      expect(linkOf(p, 'twice0001')).toMatchObject({ kind: 'series', seriesId })
      expect(p.adoptions).toHaveLength(6)
      expect(p.adoptions).toEqual(
        expect.arrayContaining(
          ['e_plain', 'e_past', 'e_done', 'e_fixed', 'e_moved', 'e_edit'].map((eventId) => ({
            eventId,
            seriesId,
          })),
        ),
      )
      expect(p.eventInserts).toEqual([])
      // An unedited off-rule row goes as this calendar's own would (#901).
      expect(p.eventDeletes).toEqual(['e_ex'])
      // A deselect's etag is never the master's: the move counts as a master
      // edit, so the untouched row takes its text. The edited one keeps its own.
      expect(p.eventUpdates.map((u) => u.id)).toEqual(['e_plain'])
      expect([...p.linkDeletes].sort()).toEqual([
        here('20261229T150000Z'),
        here('20261231T150000Z'),
        here('20270107T150000Z'),
        here('20270112T150000Z'),
      ])
      // Every donor link the plan writes or drops moves here first, so the
      // batch adopts its row and then drops or rewrites it as this calendar's.
      const move = (id: string, googleEventId: string, recurringEventId: string | null) => ({
        linkId: `d-${id}`,
        fromCalendarId: FROM,
        googleEventId,
        recurringEventId,
      })
      expect([...p.moves].sort(byLink)).toEqual(
        [
          move('twice0001', 'twice0001', null),
          move('tw_done', here('20261231T150000Z'), 'twice0001'),
          move('tw_edit', here('20270121T150000Z'), 'twice0001'),
          move('tw_ex', here('20270119T150000Z'), 'twice0001'),
          move('tw_exheld', here('20270204T150000Z'), 'twice0001'),
          move('tw_fixed', here('20270112T150000Z'), 'twice0001'),
          move('tw_moved', here('20270114T150000Z'), 'twice0001'),
          move('tw_past', here('20261229T150000Z'), 'twice0001'),
          move('tw_plain', here('20270107T150000Z'), 'twice0001'),
        ].sort(byLink),
      )
      expect(linkOf(p, here('20270114T150000Z'))).toMatchObject({
        kind: 'override',
        state: 'active',
        eventId: 'e_moved',
        recurringEventId: 'twice0001',
        originalStartAt: jan(14),
        icalUid: 'twice0001@google.com',
      })
      expect(linkOf(p, here('20270121T150000Z'))).toMatchObject({
        kind: 'override',
        state: 'active',
        eventId: 'e_edit',
      })
      expect(linkOf(p, here('20270119T150000Z'))).toMatchObject({
        state: 'suppressed',
        eventId: null,
        releasedAt: NOW,
      })
      expect(linkOf(p, here('20270204T150000Z'))).toMatchObject({
        state: 'detached',
        eventId: 'e_exheld',
      })

      const g = p.generations[0]!
      const seeds = generateSeriesSeeds({
        series: g.series,
        window: g.window,
        existingStartAtMs: generationOptions(g, NOW).skipStartAtMs,
      }).map((seed) => seed.startAt.getTime())
      for (const held of [jan(7), jan(12), jan(14), jan(14, 17), jan(19), jan(21)])
        expect(seeds).not.toContain(held.getTime())
      expect(seeds).toContain(feb(2).getTime())
    })

    it('keeps an off-rule donor row the person moved, its link detached', () => {
      // Google excludes Jan 19; the person moved that row to 12:00 in Cybond.
      const moved = event('e_ex', {
        startAt: jan(19, 17),
        endAt: new Date(jan(19, 17).getTime() + HALF),
        editedSinceSync: true,
      })
      const p = moveIn({ events: new Map([...events, ['e_ex', moved]]) })
      expect(p.eventDeletes).not.toContain('e_ex')
      expect(p.eventUpdates.map((u) => u.id)).not.toContain('e_ex')
      expect(p.adoptions.map((a) => a.eventId)).not.toContain('e_ex')
      expect(linkOf(p, here('20270119T150000Z'))).toMatchObject({
        kind: 'instance',
        state: 'detached',
        eventId: 'e_ex',
      })
      expect(p.moves.map((m) => m.linkId)).toContain('d-tw_ex')
    })

    it('holds the start of an off-rule donor row moved onto a rule slot: no twin (#904)', () => {
      // Google excludes Jan 19; the person moved that row to Thursday Feb 11,
      // an edit `readDonors` reads (#901), so it stays.
      const moved = event('e_ex', {
        startAt: feb(11),
        endAt: new Date(feb(11).getTime() + HALF),
        editedSinceSync: true,
      })
      const p = moveIn({ events: new Map([...events, ['e_ex', moved]]) })
      expect(p.eventDeletes).not.toContain('e_ex')
      expect(linkOf(p, here('20270119T150000Z'))).toMatchObject({
        state: 'detached',
        eventId: 'e_ex',
      })
      const g = p.generations[0]!
      const seeds = generateSeriesSeeds({
        series: g.series,
        window: g.window,
        existingStartAtMs: generationOptions(g, NOW).skipStartAtMs,
      }).map((seed) => seed.startAt.getTime())
      expect(seeds).not.toContain(feb(11).getTime())
      expect(seeds).toContain(feb(9).getTime())
    })

    it('keeps a donor row on its slot whose end the person changed as an override (#901)', () => {
      // The person made the Jan 7 swim an hour long in Cybond.
      const longer = (fields: Partial<TargetEvent> = {}): TargetEvent =>
        event('e_plain', {
          startAt: jan(7),
          endAt: new Date(jan(7).getTime() + 2 * HALF),
          ...fields,
        })
      const p = moveIn({
        events: new Map([...events, ['e_plain', longer({ editedSinceSync: true })]]),
      })
      expect(p.adoptions.map((a) => a.eventId)).toContain('e_plain')
      expect(p.eventUpdates).toEqual([])
      expect(p.linkDeletes).not.toContain(here('20270107T150000Z'))
      expect(linkOf(p, here('20270107T150000Z'))).toMatchObject({
        kind: 'override',
        state: 'active',
        eventId: 'e_plain',
        originalStartAt: jan(7),
      })
      expect(p.moves.map((m) => m.linkId)).toContain('d-tw_plain')

      // Untouched since the sync, the same end is Google's: the changed master's.
      const synced = moveIn({ events: new Map([...events, ['e_plain', longer()]]) })
      expect(synced.eventUpdates).toEqual([
        {
          id: 'e_plain',
          fields: expect.objectContaining({
            title: 'Swim',
            startAt: jan(7),
            endAt: new Date(jan(7).getTime() + HALF),
          }),
          adoption: true,
        },
      ])
      expect(synced.linkDeletes).toContain(here('20270107T150000Z'))
    })

    it('makes a delta listing the moved-in master list in full first', () => {
      const merged = withDonors(
        [TWICE],
        [],
        new Map(),
        donors,
        TZ,
        listedWhole({ fullList: false }),
      )
      expect(needsAdoptionList([TWICE], merged.links, TZ, NOW)).toBe(true)
      expect(merged.links.get(here('20270107T150000Z'))).toMatchObject({
        kind: 'instance',
        state: 'active',
        recurringEventId: 'twice0001',
        eventId: 'e_plain',
      })
    })

    it('takes only its master’s instance links from its calendar, never over a link held here', () => {
      const plain = donorOf('tw_plain')
      const p = moveIn({
        donors: [
          ...donors,
          { ...plain, id: 'd-other-calendar', calendarId: 'b@example.com', eventId: 'e_x1' },
          { ...plain, id: 'd-other-master', recurringEventId: 'a-other', eventId: 'e_x2' },
          { ...plain, id: 'd-not-instance', kind: 'override', eventId: 'e_x3' },
        ],
        links: map<LinkRow>([
          [
            here('20270107T150000Z'),
            link(here('20270107T150000Z'), {
              kind: 'instance',
              state: 'suppressed',
              recurringEventId: 'twice0001',
              originalStartAt: jan(7),
            }),
          ],
        ]),
      })
      const moved = p.moves.map((m) => m.linkId)
      for (const id of ['d-tw_plain', 'd-other-calendar', 'd-other-master', 'd-not-instance'])
        expect(moved).not.toContain(id)
      // No original start, or no row read: nothing to adopt, the donor stays.
      expect(moved).not.toContain('d-tw_nostart')
      expect(moved).not.toContain('d-tw_missing')
      expect(p.adoptions.map((a) => a.eventId)).not.toContain('e_plain')
      expect(moved).toContain('d-tw_done')
    })
  })
})

describe('a fallback master a delta brings back as a series (#756 review 2)', () => {
  // Gym was stored as a fallback (an INTERVAL=2 rule, say) and its instances
  // expanded; the person then edits it in Google into a rule Cybond repeats.
  const AT = new Date('2027-02-01T12:00:00Z')
  const INSTANCE = 'gym0001_20270201T120000Z'
  const RENAMED: GoogleEvent = { ...GYM, etag: '"new2"', summary: 'Gym (renamed)' }
  const links = (fields: Partial<LinkRow> = {}, instance: Partial<LinkRow> = {}) =>
    map<LinkRow>([
      ['gym0001', link('gym0001', { kind: 'fallback', ...fields })],
      [
        INSTANCE,
        link(INSTANCE, {
          kind: 'instance',
          eventId: 'i1',
          recurringEventId: 'gym0001',
          originalStartAt: AT,
          ...instance,
        }),
      ],
    ])
  const asks = (items: GoogleEvent[], stored: Map<string, LinkRow>): boolean =>
    needsAdoptionList(items, stored, TZ, NOW)

  it('asks for a full list when a listed fallback master now maps', () => {
    expect(asks([RENAMED], links())).toBe(true)
  })

  it('asks for none for a master still a fallback, a series, a dead or unknown link', () => {
    const still: GoogleEvent = { ...RENAMED, recurrence: ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO'] }
    expect(asks([still], links())).toBe(false)
    expect(asks([RENAMED], links({ kind: 'series' }))).toBe(false)
    expect(asks([RENAMED], links({ state: 'suppressed' }))).toBe(false)
    expect(asks([RENAMED], new Map())).toBe(false)
    expect(asks([{ ...RENAMED, id: undefined }], links())).toBe(false)
    const child: GoogleEvent = { ...RENAMED, id: INSTANCE, recurringEventId: 'gym0001' }
    expect(asks([child], links())).toBe(false)
  })

  it('asks only while a live instance link is one a full list adopts (#756 review 3)', () => {
    // A full list (timeMin = now - 30 days) leaves out a master whose instances
    // all ended before it, so relisting for one would repeat every run.
    const { from } = expansionWindow(NOW)
    expect(asks([RENAMED], links({}, { originalStartAt: from }))).toBe(true)
    const before = new Date(from.getTime() - 1)
    expect(asks([RENAMED], links({}, { originalStartAt: before }))).toBe(false)
    expect(asks([RENAMED], links({}, { state: 'detached' }))).toBe(false)
    expect(asks([RENAMED], links({}, { recurringEventId: 'other' }))).toBe(false)
    expect(asks([RENAMED], links({}, { kind: 'override' }))).toBe(false)
  })

  it('in that full list, the adopted row follows the master’s new text', () => {
    const p = planSync(
      state({
        firstSync: false,
        fullList: true,
        items: [RENAMED],
        links: links(),
        events: map<TargetEvent>([['i1', event('i1', { startAt: AT })]]),
      }),
    )
    const seriesId = p.seriesInserts[0]!.id
    expect(p.seriesInserts[0]).toMatchObject({ title: 'Gym (renamed)' })
    expect(p.adoptions).toEqual([{ eventId: 'i1', seriesId }])
    expect(p.linkDeletes).toEqual([INSTANCE])
    expect(p.eventUpdates).toEqual([
      {
        id: 'i1',
        fields: { title: 'Gym (renamed)', description: null, location: null },
        adoption: true,
      },
    ])
    // The adopted row is the new series' own occurrence, not an updated event.
    expect(p.summary).toMatchObject({ created: 1, updated: 0, removed: 0 })
  })

  it('leaves a past adopted row’s text, as every Google edit does', () => {
    const past = new Date('2027-01-04T12:00:00Z')
    const p = planSync(
      state({
        firstSync: false,
        fullList: true,
        items: [RENAMED],
        links: map<LinkRow>([
          ['gym0001', link('gym0001', { kind: 'fallback' })],
          [
            'gym_past',
            link('gym_past', {
              kind: 'instance',
              eventId: 'i1',
              recurringEventId: 'gym0001',
              originalStartAt: past,
            }),
          ],
        ]),
        events: map<TargetEvent>([
          ['i1', event('i1', { startAt: past, endAt: new Date('2027-01-04T13:00:00Z') })],
        ]),
      }),
    )
    expect(p.adoptions.map((a) => a.eventId)).toEqual(['i1'])
    expect(p.eventUpdates).toEqual([])
  })
})

describe('a fallback master that now maps, after review 3 (#756)', () => {
  const fallback = (id: string, etag: string): LinkRow =>
    link(id, { kind: 'fallback', etag, icalUid: `${id}@google.com` })
  const instance = (id: string, master: string, at: Date, eventId: string): LinkRow =>
    link(id, {
      kind: 'instance',
      eventId,
      recurringEventId: master,
      originalStartAt: at,
      etag: '"i1"',
      icalUid: `${master}@google.com`,
    })
  const HOUR = 3_600_000

  describe('one whose every instance ended before the listed window', () => {
    // Mondays 09:00 New York until June 2026: a full list (timeMin = now - 30
    // days) never holds it, so only its delta can remap it.
    const ENDED: GoogleEvent = {
      id: 'ended1',
      iCalUID: 'ended1@google.com',
      etag: '"e2"',
      status: 'confirmed',
      summary: 'Old class',
      start: { dateTime: '2026-01-05T09:00:00-05:00', timeZone: TZ },
      end: { dateTime: '2026-01-05T10:00:00-05:00', timeZone: TZ },
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20260601T000000Z'],
    }
    const AT = new Date('2026-05-25T13:00:00Z')
    const INSTANCE = 'ended1_20260525T130000Z'
    const links = map<LinkRow>([
      ['ended1', fallback('ended1', '"e1"')],
      [INSTANCE, instance(INSTANCE, 'ended1', AT, 'e-old')],
    ])
    const events = map<TargetEvent>([
      ['e-old', event('e-old', { startAt: AT, endAt: new Date(AT.getTime() + HOUR) })],
    ])

    it('asks for no full list, which would leave it out and ask again every run', () => {
      expect(needsAdoptionList([ENDED], links, TZ, NOW)).toBe(false)
      const full = planSync(state({ firstSync: false, fullList: true, links, events }))
      expect(full.links).toEqual([])
      expect(full.linkDeletes).toEqual([])
      expect(full.seriesInserts).toEqual([])
    })

    it('is remapped by the delta itself, so no later delta lists it as a fallback', () => {
      const p = planSync(state({ firstSync: false, items: [ENDED], links, events }))
      const seriesId = p.seriesInserts[0]!.id
      expect(linkOf(p, 'ended1')).toMatchObject({ kind: 'series', seriesId })
      expect(p.adoptions).toEqual([{ eventId: 'e-old', seriesId }])
      expect(linkOf(p, INSTANCE)).toMatchObject({ kind: 'override', eventId: 'e-old' })
      expect(p.eventDeletes).toEqual([])
    })

    it('asks for no full list when a Google edit ended its rule before the window, though an instance link is in it (#778)', () => {
      // Stored while the rule still ran: an instance link inside the window. The
      // edit ends the rule before it, so a full list would leave the master out
      // and retire it, detaching the rows its delta adopts. Off the ended rule,
      // the in-window row goes as a gone master's instance does.
      const UPCOMING = new Date('2027-01-11T14:00:00Z')
      const IN_WINDOW = 'ended1_20270111T140000Z'
      const stored = new Map([
        ...links,
        [IN_WINDOW, instance(IN_WINDOW, 'ended1', UPCOMING, 'e-new')],
      ])
      const withUpcoming = new Map([
        ...events,
        [
          'e-new',
          event('e-new', { startAt: UPCOMING, endAt: new Date(UPCOMING.getTime() + HOUR) }),
        ],
      ])

      expect(needsAdoptionList([ENDED], stored, TZ, NOW)).toBe(false)
      const p = planSync(
        state({ firstSync: false, items: [ENDED], links: stored, events: withUpcoming }),
      )
      const seriesId = p.seriesInserts[0]!.id
      expect(p.adoptions).toEqual([{ eventId: 'e-old', seriesId }])
      expect(linkOf(p, INSTANCE)).toMatchObject({ kind: 'override', eventId: 'e-old' })
      expect(p.eventDeletes).toEqual(['e-new'])
      expect(linkOf(p, IN_WINDOW)).toMatchObject({ state: 'suppressed', eventId: null })
    })

    it('still asks for a full list when an RDATE past its ended rule is in the window (#778)', () => {
      // Google's full list holds a master with any occurrence after its timeMin,
      // an RDATE past the UNTIL included, so only that list adopts the row as a
      // plain occurrence.
      const RDATE_AT = new Date('2027-01-11T14:00:00Z')
      const RDATE_ID = 'ended1_20270111T140000Z'
      const withRdate: GoogleEvent = {
        ...ENDED,
        recurrence: ['RDATE:20270111T140000Z', ...ENDED.recurrence!],
      }
      const stored = new Map([
        ...links,
        [RDATE_ID, instance(RDATE_ID, 'ended1', RDATE_AT, 'e-rdate')],
      ])

      expect(needsAdoptionList([withRdate], stored, TZ, NOW)).toBe(true)
      const { from } = expansionWindow(NOW)
      const beforeWindow = new Date(from.getTime() - HOUR)
      const early: GoogleEvent = {
        ...ENDED,
        recurrence: [
          `RDATE:${beforeWindow.toISOString().replaceAll(/[-:]|\.\d{3}/g, '')}`,
          ...ENDED.recurrence!,
        ],
      }
      expect(needsAdoptionList([early], stored, TZ, NOW)).toBe(false)
    })
  })

  describe('one whose Google edit also changed its length (review 3)', () => {
    // Every 2 weeks for 60 minutes, stored as a fallback; the person makes it
    // weekly for 90 minutes, which Cybond repeats.
    const TEAM90: GoogleEvent = {
      id: 'tm',
      iCalUID: 'tm@google.com',
      etag: '"m2"',
      status: 'confirmed',
      summary: 'Team',
      start: { dateTime: '2027-01-04T09:00:00-05:00', timeZone: TZ },
      end: { dateTime: '2027-01-04T10:30:00-05:00', timeZone: TZ },
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
    }
    const AT = new Date('2027-01-11T14:00:00Z')
    const EDITED_AT = new Date('2027-01-18T14:00:00Z')
    const links = map<LinkRow>([
      ['tm', fallback('tm', '"m1"')],
      ['tm_20270111T140000Z', instance('tm_20270111T140000Z', 'tm', AT, 'e1')],
      ['tm_20270118T140000Z', instance('tm_20270118T140000Z', 'tm', EDITED_AT, 'e2')],
    ])
    const events = map<TargetEvent>([
      ['e1', event('e1', { startAt: AT, endAt: new Date(AT.getTime() + HOUR) })],
      [
        'e2',
        event('e2', {
          startAt: EDITED_AT,
          endAt: new Date(EDITED_AT.getTime() + HOUR),
          editedSinceSync: true,
        }),
      ],
    ])
    const remap = (master: GoogleEvent) =>
      planSync(state({ firstSync: false, fullList: true, items: [master], links, events }))

    it('makes an unlisted, unedited row on the rule a plain occurrence with the new end', () => {
      const p = remap(TEAM90)
      expect(p.adoptions.map((a) => a.eventId)).toEqual(['e1', 'e2'])
      expect(p.linkDeletes).toEqual(['tm_20270111T140000Z'])
      expect(p.eventUpdates).toEqual([
        {
          id: 'e1',
          fields: {
            title: 'Team',
            description: null,
            location: null,
            startAt: AT,
            endAt: new Date(AT.getTime() + 1.5 * HOUR),
          },
          adoption: true,
        },
      ])
      // The person's own edit stays theirs: an override, untouched.
      expect(linkOf(p, 'tm_20270118T140000Z')).toMatchObject({ kind: 'override', eventId: 'e2' })
    })

    it('keeps a row whose end differs under an unchanged master an override', () => {
      const p = remap({ ...TEAM90, etag: '"m1"' })
      expect(p.linkDeletes).toEqual([])
      expect(p.eventUpdates).toEqual([])
      expect(linkOf(p, 'tm_20270111T140000Z')).toMatchObject({ kind: 'override', eventId: 'e1' })
    })
  })
})

describe('listedWhole (#756)', () => {
  it('reads a full list, or a delta’s looked-up iCalUID, as every live item of the meeting', () => {
    expect(listedWhole({ fullList: true })(GYM)).toBe(true)
    expect(listedWhole({ fullList: false })(GYM)).toBe(false)
    const looked = listedWhole({ fullList: false, wholeUids: new Set(['gym0001@google.com']) })
    expect(looked(GYM)).toBe(true)
    expect(looked(DENTIST)).toBe(false)
    expect(looked({ ...GYM, iCalUID: undefined })).toBe(false)
  })
})

describe('planSync: a provider read in full on every run (cybond-specs#62)', () => {
  const FULL = { firstSync: false, fullList: true, fullReads: { revived: new Set<string>() } }
  const WEEKLY = {
    id: 'weekly',
    etag: '"m1"',
    status: 'confirmed',
    summary: 'Gym',
    start: { dateTime: '2026-11-02T07:00:00-05:00', timeZone: TZ },
    end: { dateTime: '2026-11-02T08:00:00-05:00', timeZone: TZ },
    recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR'],
  } as GoogleEvent
  /** `WEEKLY` on another day of the week, from a first start on it. */
  const onDay = (byDay: string, first: string): GoogleEvent => ({
    ...WEEKLY,
    start: { dateTime: `${first}T07:00:00-05:00`, timeZone: TZ },
    end: { dateTime: `${first}T08:00:00-05:00`, timeZone: TZ },
    recurrence: [`RRULE:FREQ=WEEKLY;BYDAY=${byDay}`],
  })
  /** A rule Cybond cannot repeat, so the series imports as its instances. */
  const ODD = {
    ...WEEKLY,
    id: 'odd',
    recurrence: ['RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=MO'],
  } as GoogleEvent
  /** Friday 8 January 2027, 07:00 in New York: a slot of the series after `NOW`. */
  const SLOT = new Date('2027-01-08T12:00:00Z')
  const MOVED = new Date('2027-01-09T15:00:00Z')
  const AFTER_MOVED = new Date('2027-01-09T16:00:00Z')
  const THROUGH = new Date('2027-03-01T00:00:00Z')
  /** Before the window (6 December 2026), on a slot of the series. */
  const OLD_SLOT = new Date('2026-12-02T12:00:00Z')
  const master = (fields: Partial<LinkRow> = {}): LinkRow =>
    link('weekly', { kind: 'series', seriesId: 's1', etag: '"m1"', ...fields })
  const child = (kind: 'override' | 'cancelled', fields: Partial<LinkRow> = {}): LinkRow =>
    link('weekly_x', {
      kind,
      recurringEventId: 'weekly',
      originalStartAt: SLOT,
      ...(kind === 'override' ? { eventId: 'e1' } : { seriesId: 's1' }),
      ...fields,
    })
  const linksOf = (...rows: LinkRow[]): Map<string, LinkRow> =>
    map(rows.map((row): [string, LinkRow] => [row.googleEventId, row]))
  const movedRow = (fields: Partial<TargetEvent> = {}): TargetEvent =>
    event('e1', { seriesId: 's1', startAt: MOVED, endAt: AFTER_MOVED, ...fields })
  const run = (
    links: LinkRow[],
    rows: TargetEvent[] = [],
    overrides: Partial<SyncState> = {},
    series: Partial<SeriesRow> = {},
  ): ReturnType<typeof planSync> =>
    planSync(
      state({
        ...FULL,
        items: [WEEKLY],
        links: linksOf(...links),
        events: map(rows.map((row): [string, TargetEvent] => [row.id, row])),
        series: map([['s1', seriesRow('s1', { generatedThrough: THROUGH, ...series })]]),
        ...overrides,
      }),
    )

  it('retires nothing its list leaves out, as the list may have missed it', () => {
    const plan = run([link('gone', { eventId: 'e9' })], [event('e9')], { items: [] })
    expect(plan.links).toEqual([])
    expect(plan.eventDeletes).toEqual([])
  })

  it('retires an item the caller found gone and lists as cancelled', () => {
    const plan = run([link('gone', { eventId: 'e9' })], [event('e9')], {
      items: [{ id: 'gone', status: 'cancelled' } as GoogleEvent],
    })
    expect(plan.eventDeletes).toEqual(['e9'])
    expect(linkOf(plan, 'gone')).toMatchObject({ state: 'suppressed', releasedAt: NOW })
  })

  it('leaves an unlisted exception alone for a provider that sends its changes', () => {
    const plan = run([master(), child('override')], [movedRow()], { fullReads: undefined })
    expect(plan.eventDeletes).toEqual([])
    expect(plan.linkDrops).toEqual([])
    expect(plan.refills).toEqual([])
  })

  it('puts an occurrence back in its place once its move is undone', () => {
    const plan = run([master(), child('override')], [movedRow()])
    expect(plan.eventDeletes).toEqual(['e1'])
    expect(plan.linkDrops).toEqual(['weekly_x'])
    expect(plan.links).toEqual([])
    expect(plan.seriesClears).toEqual([])
    expect(plan.refills).toHaveLength(1)
    expect(plan.refills[0]!.series.id).toBe('s1')
    expect(plan.refills[0]!.starts).toEqual([SLOT])
  })

  describe('the sharing of an occurrence put back (cybond-specs#62)', () => {
    const FAR = new Date(SLOT.getTime() + 7 * 86_400_000)
    const SHARED = {
      visibility: 'busy',
      locationVisible: true,
      descriptionVisible: false,
      details: [
        { id: 'a', shared: true },
        { id: 'b', shared: false },
      ],
    } as const
    const FLOOR = {
      visibility: 'busy',
      locationVisible: true,
      descriptionVisible: false,
      sharedBlockIds: new Set(['a']),
    }
    const HIDDEN = {
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
      sharedBlockIds: new Set(),
    }
    const read = (...rows: TargetEvent[]): Partial<SyncState> => ({
      occurrences: map(rows.map((row): [string, TargetEvent] => [row.id, row])),
    })

    it('is held to that of the row it replaces', () => {
      const plan = run([master(), child('override')], [movedRow()], read(movedRow(SHARED)))
      expect(plan.refills[0]!.floor).toEqual(FLOOR)
    })

    it('is private when that row was not read, or without its sharing', () => {
      for (const occurrences of [read(), read(movedRow())]) {
        const plan = run([master(), child('override')], [movedRow()], occurrences)
        expect(plan.refills[0]!.floor).toEqual(HIDDEN)
      }
    })

    it.each(['"cancelled"', 'held'])('is private for a deleted occurrence (%s)', (etag) => {
      const plan = run([master(), child('cancelled', { etag })])
      expect(plan.refills[0]!.floor).toEqual(HIDDEN)
    })

    it('holds the row a rebuild writes there, and no other', () => {
      const plan = run(
        [master({ etag: '"m0"' }), child('override')],
        [movedRow()],
        read(movedRow(SHARED)),
      )
      expect(plan.generations[0]!.freedFloors).toEqual(new Map([[SLOT.getTime(), FLOOR]]))
      expect(plan.generations[0]!.floors).toEqual(new Map())
      const open = {
        userId: 'u1',
        title: 'Gym',
        type: 'work',
        visibility: 'public',
      } as const
      const rows = [SLOT, FAR].map((startAt) => ({ ...open, startAt, seriesId: 's1' }))
      const out = withGenerations(plan, new Map([['s1', { rows, generatedThrough: FAR }]]))
      expect(out.eventInserts.map(({ visibility }) => visibility)).toEqual(['busy', 'public'])
    })

    it('is that of both rows two exceptions of one occurrence left', () => {
      const other = child('override', { googleEventId: 'weekly_y', eventId: 'e2' })
      const second = { ...SHARED, visibility: 'public', locationVisible: false } as const
      const rows = [movedRow(), movedRow({ id: 'e2' })]
      const occurrences = read(movedRow(SHARED), movedRow({ ...second, id: 'e2' }))
      const both = { ...FLOOR, locationVisible: false }
      const kept = run([master(), child('override'), other], rows, occurrences)
      expect(kept.refills).toMatchObject([{ starts: [SLOT], floor: both }])
      const rebuilt = run([master({ etag: '"m0"' }), child('override'), other], rows, occurrences)
      expect(rebuilt.generations[0]!.freedFloors).toEqual(new Map([[SLOT.getTime(), both]]))
    })

    it.each([
      ['the deleted one first', ['weekly_x', 'weekly_y']],
      ['the moved one first', ['weekly_y', 'weekly_x']],
    ])('is private where a deleted one held it beside a moved one, %s', (_name, order) => {
      const links = [child('override'), child('cancelled', { googleEventId: 'weekly_y' })]
      const sorted = order.map((id) => links.find((one) => one.googleEventId === id)!)
      const plan = run([master(), ...sorted], [movedRow()], read(movedRow(SHARED)))
      expect(plan.refills).toMatchObject([
        { starts: [SLOT], floor: { ...HIDDEN, sharedBlockIds: new Set() } },
      ])
    })

    it('is private where a rebuild frees a deleted occurrence', () => {
      const plan = run([master({ etag: '"m0"' }), child('cancelled')])
      expect(plan.linkDrops).toEqual(['weekly_x'])
      expect(plan.generations[0]!.freedFloors).toEqual(new Map([[SLOT.getTime(), HIDDEN]]))
    })

    // An exception and its deletion have one id, that of the occurrence.
    describe('of a moved one that is deleted now', () => {
      const deleted = {
        id: 'weekly_x',
        etag: '"cancelled"',
        status: 'cancelled',
        recurringEventId: 'weekly',
        originalStartTime: { dateTime: SLOT.toISOString() },
      } as GoogleEvent
      const items = [WEEKLY, deleted]

      it('is private once a later run finds it restored', () => {
        const plan = run([master(), child('override')], [movedRow()], { items })
        expect(plan.eventDeletes).toEqual(['e1'])
        expect(plan.linkDrops).toEqual([])
        expect(plan.refills).toEqual([])
        const written = linkOf(plan, 'weekly_x')!
        expect(written).toMatchObject({ kind: 'cancelled', state: 'active', eventId: null })
        const stored = child('cancelled', written)
        expect(run([master(), stored], [], { items }).links).toEqual([])
        const back = run([master(), stored])
        expect(back.linkDrops).toEqual(['weekly_x'])
        expect(back.refills).toMatchObject([{ starts: [SLOT], floor: { visibility: 'private' } }])
      })

      it('is its deletion’s to hold where its series’ time changes in the same run', () => {
        const at = new Date(SLOT.getTime() + 3 * 3_600_000)
        const later = {
          ...WEEKLY,
          start: { dateTime: '2026-11-02T10:00:00-05:00', timeZone: TZ },
          end: { dateTime: '2026-11-02T11:00:00-05:00', timeZone: TZ },
        } as GoogleEvent
        const id = 'weekly_later'
        const moved = { ...deleted, id, originalStartTime: { dateTime: at.toISOString() } }
        const plan = run([master({ etag: '"m0"' }), child('override')], [movedRow()], {
          items: [later, moved],
        })
        expect(plan.linkDrops).toEqual(['weekly_x'])
        expect(linkOf(plan, id)).toMatchObject({ kind: 'cancelled', originalStartAt: at })
      })
    })

    it('sets no floor for a rebuild that frees another series’ slot', () => {
      const other = child('override', { recurringEventId: 'other' })
      const plan = run(
        [
          master({ etag: '"m0"' }),
          link('other', { ...master(), googleEventId: 'other', seriesId: 's2' }),
          other,
        ],
        [movedRow()],
        { ...read(movedRow(SHARED)), items: [WEEKLY, { ...WEEKLY, id: 'other' }] },
      )
      expect(plan.linkDrops).toEqual(['weekly_x'])
      expect(plan.generations[0]!.freedFloors).toBeUndefined()
    })
  })

  it('puts an occurrence back once only its text was undone, its row on its own slot', () => {
    const plan = run([master(), child('override')], [movedRow({ startAt: SLOT })])
    expect(plan.eventDeletes).toEqual(['e1'])
    expect(plan.refills).toHaveLength(1)
  })

  it('puts a deleted occurrence back once it is restored', () => {
    const plan = run([master(), child('cancelled')])
    expect(plan.linkDrops).toEqual(['weekly_x'])
    expect(plan.refills).toHaveLength(1)
  })

  it('keeps an exception the list still holds', () => {
    const item = { id: 'weekly_x', etag: '"old"', recurringEventId: 'weekly' } as GoogleEvent
    const plan = run([master(), child('override')], [movedRow()], { items: [WEEKLY, item] })
    expect(plan.linkDrops).toEqual([])
    expect(plan.eventDeletes).toEqual([])
  })

  it.each([
    ['completed', { status: 'completed' }],
    ['fixed', { fixed: true }],
    ['checked in', { checkedIn: true }],
    ['begun', { startAt: new Date('2027-01-05T11:30:00Z') }],
  ] as const)('keeps a %s row, which stands for its occurrence', (_name, fields) => {
    const plan = run([master(), child('override')], [movedRow(fields)])
    expect(plan.eventDeletes).toEqual([])
    expect(plan.linkDrops).toEqual([])
    expect(plan.refills).toEqual([])
    expect(linkOf(plan, 'weekly_x')).toMatchObject({ state: 'detached', eventId: 'e1' })
  })

  it('leaves an occurrence the person deleted deleted', () => {
    const deleted = child('override', { eventId: null })
    const suppressed = child('override', { eventId: null, state: 'suppressed' })
    for (const stored of [deleted, suppressed]) {
      const plan = run([master(), stored])
      expect(plan.linkDrops).toEqual([])
      expect(plan.refills).toEqual([])
    }
  })

  it('leaves the exceptions of a master the list missed', () => {
    const plan = run([master(), child('override')], [movedRow()], { items: [] })
    expect(plan.eventDeletes).toEqual([])
    expect(plan.linkDrops).toEqual([])
  })

  it('leaves the exceptions of a master that is not live', () => {
    for (const stored of [[], [master({ state: 'detached' })]]) {
      const plan = run([...stored, child('override')], [movedRow()])
      expect(plan.linkDrops).toEqual([])
      expect(plan.eventDeletes).toEqual([])
    }
  })

  it('lets a rewritten series fill the freed slot itself', () => {
    const plan = run([master({ etag: '"m0"' }), child('override')], [movedRow()])
    expect(plan.linkDrops).toEqual(['weekly_x'])
    expect(plan.refills).toEqual([])
    expect(plan.generations).toHaveLength(1)
    expect(plan.generations[0]!.skipStartAtMs.has(SLOT.getTime())).toBe(false)
  })

  it('leaves a fixed series whole when its master changed', () => {
    const plan = run(
      [master({ etag: '"m0"' }), child('override')],
      [movedRow()],
      {},
      { fixed: true },
    )
    expect(linkOf(plan, 'weekly')).toMatchObject({ state: 'detached' })
    expect(plan.eventDeletes).toEqual([])
    expect(plan.linkDrops).toEqual([])
  })

  describe('an occurrence put back past the generated part (cybond-specs#62)', () => {
    const WEEK_MS = 7 * 86_400_000
    const FAR = new Date(SLOT.getTime() + (HORIZON_WEEKS + 1) * WEEK_MS)
    /** A mark just before `SLOT`, which a rebuild would still reach. */
    const LOW_MARK = { generatedThrough: new Date(SLOT.getTime() - 1) }
    const changed = master({ etag: '"m0"' })
    const far = (kind: 'override' | 'cancelled', fields: Partial<LinkRow> = {}): LinkRow =>
      child(kind, { originalStartAt: FAR, ...fields })
    /** The id a link has for the slot at `at`. */
    const idAt = (at: Date): string => `weekly_${at.toISOString().replaceAll(/[-:]|\.\d{3}/g, '')}`
    const HELD = {
      kind: 'cancelled',
      state: 'active',
      eventId: null,
      seriesId: 's1',
      recurringEventId: 'weekly',
      etag: 'held',
    }

    const held = (fields: Partial<LinkRow> = {}): LinkRow =>
      child('cancelled', { etag: 'held', originalStartAt: FAR, ...fields })

    it.each([
      ['the mark is before it', FAR, {}],
      ['nothing is generated yet', SLOT, { generatedThrough: null }],
      ['the mark is just before it', SLOT, LOW_MARK],
    ])('when %s, holds the slot of a deleted one, and writes that once', (...expected) => {
      const [, originalStartAt, series] = expected
      const deleted = run([master(), child('cancelled', { originalStartAt })], [], {}, series)
      expect(deleted.links).toMatchObject([{ ...HELD, originalStartAt }])
      const later = run([master(), held({ originalStartAt })], [], {}, series)
      expect(later.links).toEqual([])
      for (const plan of [deleted, later]) {
        expect(plan.linkDrops).toEqual([])
        expect(plan.refills).toEqual([])
      }
    })

    it('removes a moved one’s row and holds its slot', () => {
      const plan = run([master(), far('override')], [movedRow()])
      expect(plan.eventDeletes).toEqual(['e1'])
      expect(plan.linkDrops).toEqual([])
      expect(plan.refills).toEqual([])
      expect(linkOf(plan, 'weekly_x')).toMatchObject({ ...HELD, originalStartAt: FAR })
    })

    it('fills the slot at the strictest once the series is generated that far', () => {
      const plan = run([master(), held()], [], {}, { generatedThrough: FAR })
      expect(plan.linkDrops).toEqual(['weekly_x'])
      expect(plan.refills).toMatchObject([{ starts: [FAR], floor: { visibility: 'private' } }])
    })

    it.each([
      ['held', held(), []],
      ['moved', far('override'), [movedRow()]],
    ] as const)('holds the slot of a %s one through a rebuild', (_name, stored, rows) => {
      const plan = run([changed, stored], [...rows])
      expect(plan.linkDrops).toEqual([])
      expect(plan.refills).toEqual([])
      expect(linkOf(plan, 'weekly_x') ?? stored).toMatchObject({ ...HELD, originalStartAt: FAR })
      expect(plan.generations[0]!.window.to.getTime()).toBeLessThanOrEqual(FAR.getTime())
    })

    it('holds a slot the mark covered once a rebuild ends before it', () => {
      const plan = run([changed, held()], [], {}, { generatedThrough: FAR })
      expect(plan.linkDrops).toEqual([])
      expect(plan.generations[0]!.window.to.getTime()).toBeLessThanOrEqual(FAR.getTime())
    })

    it('lets a rebuild that reaches the slot fill it, wherever the mark was', () => {
      const plan = run([changed, held({ originalStartAt: SLOT })], [], {}, LOW_MARK)
      expect(plan.linkDrops).toEqual(['weekly_x'])
      expect(plan.generations[0]!.skipStartAtMs.has(SLOT.getTime())).toBe(false)
    })

    it('holds the time a changed rule has that day', () => {
      const item = {
        ...WEEKLY,
        start: { dateTime: '2026-11-02T10:00:00-05:00', timeZone: TZ },
        end: { dateTime: '2026-11-02T11:00:00-05:00', timeZone: TZ },
      } as GoogleEvent
      const plan = run([changed, held()], [], { items: [item] })
      const at = new Date(FAR.getTime() + 3 * 3_600_000)
      expect(plan.linkDrops).toEqual(['weekly_x'])
      expect(linkOf(plan, 'weekly_x')).toBeUndefined()
      expect(linkOf(plan, idAt(at))).toMatchObject({ ...HELD, originalStartAt: at })
    })

    it('lets go of a slot past the end of its series once its time has passed', () => {
      const ended = { until: new Date('2027-01-03T12:00:00Z') }
      const passed = held({ originalStartAt: new Date('2027-01-05T11:00:00Z') })
      const plan = run([master(), passed], [], {}, ended)
      expect(plan).toMatchObject({ linkDrops: ['weekly_x'], links: [], refills: [] })
    })

    it('holds one slot where the rule moves two to one session', () => {
      const later = new Date(FAR.getTime() + 86_400_000)
      const both = [FAR, later].map((at) => held({ googleEventId: idAt(at), originalStartAt: at }))
      const items = [onDay('FR', '2026-11-06')]
      const plan = run([changed, ...both], [], { items }, { weekdays: [5, 6] })
      expect(plan.linkDrops).toEqual([idAt(later)])
      expect(linkOf(plan, idAt(FAR))).toMatchObject({ ...HELD, originalStartAt: FAR })
      expect(plan.links).toHaveLength(2)
    })

    it('holds a slot past the end a changed rule has', () => {
      const until = { ...WEEKLY, recurrence: [`${WEEKLY.recurrence![0]};UNTIL=20270104T120000Z`] }
      const plan = run([changed, held({ originalStartAt: SLOT })], [], { items: [until] })
      expect(plan.linkDrops).toEqual([])
      expect(plan.links.map((one) => one.googleEventId)).toEqual(['weekly'])
      expect(plan.refills).toEqual([])
      const deleted = run([changed, child('cancelled')], [], { items: [until] })
      expect(deleted.linkDrops).toEqual([])
      expect(linkOf(deleted, 'weekly_x')).toMatchObject({ ...HELD, originalStartAt: SLOT })
      const ended = { until: new Date('2027-01-04T12:00:00Z') }
      const next = run([master(), held({ originalStartAt: SLOT })], [], {}, ended)
      expect(next).toMatchObject({ linkDrops: [], links: [], refills: [] })
    })

    it('goes to the nearest session once the rule leaves its day out', () => {
      const item = onDay('TH', '2026-11-05')
      const day = 86_400_000
      const plan = run([changed, held({ originalStartAt: SLOT })], [], { items: [item] })
      expect(plan.linkDrops).toEqual(['weekly_x'])
      expect([...plan.generations[0]!.freedFloors!.keys()]).toEqual([SLOT.getTime() - day])
      const past = run([changed, held()], [], { items: [item] })
      const at = new Date(FAR.getTime() - day)
      expect(past.linkDrops).toEqual(['weekly_x'])
      expect(linkOf(past, idAt(at))).toMatchObject({ ...HELD, originalStartAt: at })
    })

    it('lets a rebuild that reaches the new time fill it, though the old one was past it', () => {
      const slot = new Date('2027-03-03T12:00:00Z')
      const item = {
        ...WEEKLY,
        start: { dateTime: '2026-11-02T23:30:00+09:00', timeZone: 'Asia/Tokyo' },
        end: { dateTime: '2026-11-03T00:30:00+09:00', timeZone: 'Asia/Tokyo' },
      } as GoogleEvent
      const at = (now: string) =>
        run([changed, held({ originalStartAt: slot })], [], { items: [item], now: new Date(now) })
      // Wednesday 3 March in New York is that date in Tokyo: 14:30 UTC, not 12:00.
      const reached = at('2027-01-06T15:00:00Z')
      const filled = new Date('2027-03-03T14:30:00Z')
      expect(reached.linkDrops).toEqual(['weekly_x'])
      expect([...reached.generations[0]!.freedFloors!.keys()]).toEqual([filled.getTime()])
      const past = at('2027-01-06T14:00:00Z')
      expect(linkOf(past, idAt(filled))).toMatchObject({ ...HELD, originalStartAt: filled })
    })

    describe('a row a rebuild removes and writes none for', () => {
      const HOUR_MS = 3_600_000
      const laterThatDay = (): GoogleEvent =>
        ({
          ...WEEKLY,
          start: { dateTime: '2026-11-02T10:00:00-05:00', timeZone: TZ },
          end: { dateTime: '2026-11-02T11:00:00-05:00', timeZone: TZ },
        }) as GoogleEvent
      const AT = new Date(FAR.getTime() + 3 * HOUR_MS)
      const SHARED = {
        visibility: 'public',
        locationVisible: true,
        descriptionVisible: true,
        details: [{ id: 'a', kind: 'note', text: 'Shoes', shared: true }],
      } satisfies Partial<SeriesRow>
      const row = (fields: Partial<TargetEvent> = {}): TargetEvent =>
        event('e2', { seriesId: 's1', startAt: FAR, endAt: AT, ...SHARED, ...fields })
      const PRIVATE = { visibility: 'private' } as const
      const written = (
        rows: readonly TargetEvent[],
        {
          links = [],
          sharing,
          ...overrides
        }: Partial<Omit<SyncState, 'links'>> & {
          readonly links?: readonly LinkRow[]
          readonly sharing?: SeriesSharing
        } = {},
      ): LinkWrite[] => {
        const plan = run(
          [changed, ...links],
          [...rows],
          {
            items: [laterThatDay()],
            fullReads: { revived: new Set(), since: NOW },
            ...overrides,
          },
          SHARED,
        )
        const out = withGenerations(plan, new Map(), sharing && new Map([['s1', sharing]]))
        return out.links.filter(({ googleEventId }) => googleEventId !== 'weekly')
      }

      it.each([
        ['level', PRIVATE],
        ['location', { locationVisible: false }],
        ['description', { descriptionVisible: false }],
        ['blocks', { details: [] }],
      ] as const)('has its slot held where its %s showed less than its series', (_name, fields) => {
        expect(written([row(fields)])).toMatchObject([
          { ...HELD, googleEventId: idAt(AT), originalStartAt: AT },
        ])
      })

      it('has one link where two rows have one place', () => {
        const twin = { ...row(PRIVATE), id: 'e3', startAt: new Date(FAR.getTime() + HOUR_MS) }
        expect(written([row(PRIVATE), twin])).toHaveLength(1)
      })

      it('is left to the sweep at its series’ sharing', () => {
        expect(written([row()])).toEqual([])
      })

      it('is left to the sweep where a choice holds it as strictly, and held where none does', () => {
        const choice = (visibility: 'friends' | 'private'): SeriesSharing => ({
          choices: [
            {
              id: 'c1',
              seriesId: 's1',
              version: 1,
              visibility,
              locationHidden: true,
              descriptionHidden: true,
              hiddenBlockIds: ['a'],
              originalStartAt: FAR,
              timeZone: TZ,
              seriesSlot: 0,
              onRule: true,
              heldDates: [],
            } as unknown as SeriesSharing['choices'][number],
          ],
          rows: [],
          chosen: new Set(['e2']),
        })
        expect(written([row(PRIVATE)], { sharing: choice('private') })).toEqual([])
        expect(written([row(PRIVATE)], { sharing: choice('friends') })).toHaveLength(1)
      })

      it('needs no link where the row stays', () => {
        expect(written([row({ ...PRIVATE, checkedIn: true })])).toEqual([])
      })

      it('needs none where the run lists or stores a child at its place', () => {
        const child = {
          id: 'weekly_other',
          etag: '"c"',
          status: 'cancelled',
          recurringEventId: 'weekly',
          originalStartTime: { dateTime: AT.toISOString() },
        } as GoogleEvent
        const listed = written([row(PRIVATE)], { items: [laterThatDay(), child] })
        expect(listed.map(({ googleEventId }) => googleEventId)).toEqual(['weekly_other'])
        const stored = link(idAt(AT), {
          kind: 'cancelled',
          recurringEventId: 'weekly',
          seriesId: 's1',
          originalStartAt: AT,
          etag: 'held',
        })
        expect(written([row(PRIVATE)], { links: [stored] })).toEqual([])
      })

      it('has the time it stood at held where its series ends before it', () => {
        const until = { ...WEEKLY, recurrence: [`${WEEKLY.recurrence![0]};UNTIL=20270104T120000Z`] }
        expect(written([row(PRIVATE)], { items: [until] })).toMatchObject([
          { ...HELD, originalStartAt: FAR },
        ])
      })
    })

    it('reads the day of a series stored with no zone in UTC', () => {
      // 02:00 UTC on Friday 12 March, still Thursday in New York.
      const slot = new Date('2027-03-12T02:00:00Z')
      const stored = held({ originalStartAt: slot })
      const plan = run([changed, stored], [], {}, { timeZone: null, startMinutes: 120 })
      const at = new Date('2027-03-12T12:00:00Z')
      expect(linkOf(plan, idAt(at))).toMatchObject({ ...HELD, originalStartAt: at })
    })

    it('leaves the new time that day to another exception listed for it', () => {
      const at = new Date(FAR.getTime() + 3 * 3_600_000)
      const item = {
        ...WEEKLY,
        start: { dateTime: '2026-11-02T10:00:00-05:00', timeZone: TZ },
        end: { dateTime: '2026-11-02T11:00:00-05:00', timeZone: TZ },
      } as GoogleEvent
      const exception = {
        id: 'weekly_y',
        etag: '"y"',
        status: 'confirmed',
        recurringEventId: 'weekly',
        originalStartTime: { dateTime: at.toISOString() },
        start: { dateTime: MOVED.toISOString() },
        end: { dateTime: AFTER_MOVED.toISOString() },
      } as GoogleEvent
      const plan = run([changed, held()], [], { items: [item, exception] })
      expect(plan.linkDrops).toEqual(['weekly_x'])
      expect(linkOf(plan, 'weekly_y')).toMatchObject({ kind: 'override', etag: '"y"' })
    })

    it.each([
      ['holds', LOW_MARK.generatedThrough, [], 0],
      ['fills', THROUGH, ['weekly_x'], 1],
    ])('%s the slot by the stored mark when its series moves in unchanged', (...expected) => {
      const [, generatedThrough, drops, refills] = expected
      const item = { ...WEEKLY, iCalUID: 'uid-weekly' } as GoogleEvent
      const first = planSync(state({ items: [item] }))
      const donors: DonorLink[] = [
        {
          ...master({ exdates: linkOf(first, 'weekly')!.exdates, icalUid: 'uid-weekly' }),
          googleEventId: 'a-weekly',
          state: 'detached',
          etag: DESELECTED_ETAG,
          id: 'l-weekly',
          calendarId: 'a@example.com',
          createdAt: NOW,
        },
      ]
      const stored = { ...first.seriesInserts[0]!, id: 's1', generatedThrough }
      const one = held({ originalStartAt: SLOT })
      const plan = run([one], [], { items: [item], donors }, stored)
      expect(plan.generations).toEqual([])
      expect(plan.linkDrops).toEqual(drops)
      expect(plan.refills).toHaveLength(refills)
    })

    it('holds nothing under a rule Cybond cannot repeat, whose instances are listed', () => {
      const odd = { ...ODD, id: 'weekly' } as GoogleEvent
      const plan = run([changed, held()], [], { items: [odd] })
      expect(plan.linkDrops).toEqual(['weekly_x'])
      expect(plan.refills).toEqual([])
    })

    it('applies the next exception listed there to the held link', () => {
      const item = {
        id: 'weekly_x',
        etag: '"x2"',
        status: 'confirmed',
        recurringEventId: 'weekly',
        originalStartTime: { dateTime: FAR.toISOString() },
        start: { dateTime: MOVED.toISOString() },
        end: { dateTime: AFTER_MOVED.toISOString() },
      } as GoogleEvent
      const plan = run([master(), held()], [], { items: [WEEKLY, item] })
      expect(plan.eventInserts).toMatchObject([{ startAt: MOVED, visibility: 'private' }])
      expect(linkOf(plan, 'weekly_x')).toMatchObject({ kind: 'override', etag: '"x2"' })
    })

    it.each([
      ['past the generated part', far('cancelled')],
      ['in it', child('cancelled')],
    ])('leaves the slot to another exception listed for it, %s', (_name, stored) => {
      const item = {
        id: 'weekly_y',
        etag: '"y"',
        status: 'confirmed',
        recurringEventId: 'weekly',
        originalStartTime: { dateTime: stored.originalStartAt!.toISOString() },
        start: { dateTime: MOVED.toISOString() },
        end: { dateTime: AFTER_MOVED.toISOString() },
      } as GoogleEvent
      const plan = run([master(), stored], [], { items: [WEEKLY, item] })
      expect(plan.linkDrops).toEqual(['weekly_x'])
      expect(plan.refills).toEqual([])
      expect(plan.eventInserts).toHaveLength(1)
    })
  })

  it('fills no slot that has passed, or is taken', () => {
    const past = child('cancelled', { originalStartAt: new Date('2027-01-04T12:00:00Z') })
    const cases = [
      run([master(), past]),
      run([master(), child('cancelled')], [event('e2', { seriesId: 's1', startAt: SLOT })]),
      run([master(), child('cancelled')], [], {
        items: [
          WEEKLY,
          {
            id: 'weekly_y',
            etag: '"y"',
            status: 'confirmed',
            recurringEventId: 'weekly',
            originalStartTime: { dateTime: '2027-01-11T12:00:00Z' },
            start: { dateTime: SLOT.toISOString() },
            end: { dateTime: MOVED.toISOString() },
          } as GoogleEvent,
        ],
      }),
    ]
    for (const plan of cases) {
      expect(plan.linkDrops).toEqual(['weekly_x'])
      expect(plan.refills).toEqual([])
    }
  })

  it('fills a slot whose row this run moves away', () => {
    const other = child('override', {
      googleEventId: 'weekly_y',
      eventId: 'e2',
      originalStartAt: new Date('2027-01-11T12:00:00Z'),
    })
    const item = {
      id: 'weekly_y',
      etag: '"y"',
      status: 'confirmed',
      recurringEventId: 'weekly',
      originalStartTime: { dateTime: '2027-01-11T12:00:00Z' },
      start: { dateTime: MOVED.toISOString() },
      end: { dateTime: AFTER_MOVED.toISOString() },
    } as GoogleEvent
    const onSlot = event('e2', { seriesId: 's1', startAt: SLOT })
    const plan = run([master(), child('cancelled'), other], [onSlot], { items: [WEEKLY, item] })
    expect(plan.refills).toHaveLength(1)
  })

  describe('an exception from before the window', () => {
    it('drops its stale row and fills nothing', () => {
      const plan = run([master(), child('override', { originalStartAt: OLD_SLOT })], [movedRow()])
      expect(plan.eventDeletes).toEqual(['e1'])
      expect(plan.linkDrops).toEqual(['weekly_x'])
      expect(plan.refills).toEqual([])
    })

    it.each([
      ['edited here', movedRow({ editedSinceSync: true })],
      ['before the window too', movedRow({ startAt: OLD_SLOT, endAt: OLD_SLOT })],
      ['with no end', movedRow({ endAt: null })],
    ])('leaves a row %s', (_name, row) => {
      const plan = run([master(), child('override', { originalStartAt: OLD_SLOT })], [row])
      expect(plan.eventDeletes).toEqual([])
      expect(plan.linkDrops).toEqual([])
      expect(plan.links).toEqual([])
    })

    it('leaves a deleted one', () => {
      const plan = run([master(), child('cancelled', { originalStartAt: OLD_SLOT })])
      expect(plan.linkDrops).toEqual([])
    })
  })

  describe('a series Cybond cannot repeat', () => {
    const FROM = new Date('2026-12-06T12:00:00Z')
    const HORIZON = new Date('2027-03-02T12:00:00Z')
    const fallback = link('odd', { kind: 'fallback', etag: '"m1"', expandedThrough: HORIZON })
    const instance = (at: Date, etag: string): GoogleEvent =>
      ({
        id: 'odd_x',
        etag,
        status: 'confirmed',
        summary: 'Gym',
        recurringEventId: 'odd',
        originalStartTime: { dateTime: SLOT.toISOString() },
        start: { dateTime: at.toISOString() },
        end: { dateTime: new Date(at.getTime() + 3_600_000).toISOString() },
      }) as GoogleEvent
    const expand = (stored: LinkRow[], instances: GoogleEvent[], rows: TargetEvent[] = []) =>
      run([fallback, ...stored], rows, {
        items: [ODD],
        expansions: [{ masterId: 'odd', from: FROM, through: HORIZON, full: true, instances }],
      })

    it('is read again in full on every run, its master unchanged', () => {
      const links = linksOf(fallback)
      expect(fallbackExpansions([ODD], links, TZ, NOW, true)).toEqual([])
      expect(fallbackExpansions([ODD], links, TZ, NOW, true, true)).toMatchObject([
        { masterId: 'odd', full: true },
      ])
    })

    it('stays unread once its link is no longer live', () => {
      const links = linksOf({ ...fallback, state: 'detached' })
      expect(fallbackExpansions([ODD], links, TZ, NOW, true, true)).toEqual([])
    })

    it('moves a moved occurrence back on its own row', () => {
      const stored = child('override', { googleEventId: 'odd_x', recurringEventId: 'odd' })
      const plan = expand([stored], [instance(SLOT, '"i2"')], [movedRow({ seriesId: null })])
      expect(plan.eventDeletes).toEqual([])
      expect(plan.linkDrops).toEqual([])
      expect(plan.eventUpdates).toMatchObject([{ id: 'e1', fields: { startAt: SLOT } }])
    })

    it.each(['instance', 'override'] as const)('drops an %s its instances lack', (kind) => {
      const stored = child('override', { googleEventId: 'odd_x', recurringEventId: 'odd', kind })
      const plan = expand([stored], [], [movedRow({ seriesId: null })])
      expect(plan.eventDeletes).toEqual(['e1'])
      expect(linkOf(plan, 'odd_x')).toMatchObject({ state: 'suppressed', releasedAt: NOW })
    })

    it('imports a restored occurrence again', () => {
      const cancelled = child('cancelled', { googleEventId: 'odd_x', recurringEventId: 'odd' })
      const released = child('override', {
        googleEventId: 'odd_x',
        recurringEventId: 'odd',
        kind: 'instance',
        eventId: null,
        state: 'suppressed',
        releasedAt: NOW,
      })
      for (const stored of [cancelled, released]) {
        const plan = expand([stored], [instance(SLOT, '"i2"')])
        expect(plan.linkDrops).toEqual(['odd_x'])
        expect(plan.eventInserts).toMatchObject([{ startAt: SLOT }])
        expect(linkOf(plan, 'odd_x')).toMatchObject({ kind: 'instance', state: 'active' })
      }
    })

    it('leaves an occurrence the person deleted deleted', () => {
      const stored = child('override', {
        googleEventId: 'odd_x',
        recurringEventId: 'odd',
        kind: 'instance',
        eventId: null,
        state: 'suppressed',
      })
      const plan = expand([stored], [instance(SLOT, '"i2"')])
      expect(plan.linkDrops).toEqual([])
      expect(plan.eventInserts).toEqual([])
    })
  })

  describe('absentLinks', () => {
    const FUTURE = new Date('2027-01-20T12:00:00Z')
    const PAST = new Date('2026-11-01T12:00:00Z')
    const absent = (
      links: LinkRow[],
      rows: TargetEvent[] = [],
      items: GoogleEvent[] = [],
      series: Partial<SeriesRow> = {},
    ): string[] =>
      absentLinks(
        items,
        {
          links: linksOf(...links),
          events: map(rows.map((row): [string, TargetEvent] => [row.id, row])),
          series: map([['s1', seriesRow('s1', series)]]),
        },
        NOW,
      ).map(({ googleEventId }) => googleEventId)

    it('names a one-off and a series the list left out', () => {
      const links = [link('one', { eventId: 'e1' }), master()]
      expect(absent(links, [event('e1', { startAt: FUTURE })])).toEqual(['one', 'weekly'])
    })

    it('leaves out what the list holds, and children, which go with their master', () => {
      const links = [link('one', { eventId: 'e1' }), master(), child('cancelled')]
      const items = [WEEKLY, { id: 'one', status: 'cancelled' } as GoogleEvent]
      expect(absent(links, [event('e1', { startAt: FUTURE })], items)).toEqual([])
    })

    it('leaves out what is over before the window, or no longer followed', () => {
      const rows = [event('e1', { startAt: PAST }), event('e2', { startAt: FUTURE })]
      const links = [
        link('old', { eventId: 'e1' }),
        link('kept', { eventId: 'e2', state: 'detached' }),
        master(),
      ]
      expect(absent(links, rows, [], { until: PAST })).toEqual([])
    })

    it('asks about a row the person edited: the answer, unlike an absence, is proof', () => {
      const row = event('e1', { startAt: FUTURE, editedSinceSync: true })
      expect(absent([link('one', { eventId: 'e1' })], [row])).toEqual(['one'])
    })
  })

  describe('revivedLinks', () => {
    const released = { state: 'suppressed', eventId: null, releasedAt: NOW } as const
    const ended = master({ state: 'detached', releasedAt: NOW })

    it('names a released link whose item is listed again', () => {
      const links = linksOf(link('weekly', released))
      expect(revivedLinks([WEEKLY], links)).toEqual(new Set(['weekly']))
    })

    it('names a series’ released children with it, and leaves the kept ones', () => {
      const links = linksOf(
        ended,
        child('override', released),
        child('override', { googleEventId: 'kept', state: 'detached' }),
        child('override', { googleEventId: 'deleted', eventId: null, state: 'suppressed' }),
      )
      expect(revivedLinks([WEEKLY], links)).toEqual(new Set(['weekly', 'weekly_x']))
    })

    it.each([
      ['listed as cancelled', { ...WEEKLY, status: 'cancelled' } as GoogleEvent, ended],
      ['still live', WEEKLY, master({ releasedAt: NOW })],
      ['the person deleted', WEEKLY, link('weekly', { state: 'suppressed' })],
      ['a deselect released', WEEKLY, { ...ended, etag: DESELECTED_ETAG }],
      ['of another item', WEEKLY, { ...ended, googleEventId: 'other' }],
    ])('leaves a link %s', (_name, item, stored) => {
      expect(revivedLinks([item], linksOf(stored))).toEqual(new Set())
    })

    it('are dropped by the plan, their items imported as new', () => {
      const plan = run([], [], { fullReads: { revived: new Set(['weekly']) } })
      expect(plan.linkDrops).toEqual(['weekly'])
      expect(plan.seriesInserts).toHaveLength(1)
      expect(linkOf(plan, 'weekly')).toMatchObject({ kind: 'series', state: 'active' })
    })
  })
})

describe('a rebuild and the sharing chosen for its sessions (cybond-specs#64)', () => {
  const OPEN: SharingLevel = {
    visibility: 'public',
    locationVisible: true,
    descriptionVisible: true,
    sharedBlockIds: [],
  }
  const PRIVATE: SharingLevel = { ...OPEN, visibility: 'private' }
  const MONDAY = '2027-01-11T12:00:00.000Z'
  const WEDNESDAY = '2027-01-13T12:00:00.000Z'
  const NEXT_WEDNESDAY = '2027-01-20T12:00:00.000Z'
  const FAR_MONDAY = '2027-02-01T12:00:00.000Z'
  const mark = { generatedThrough: new Date('2027-03-02T00:00:00Z') }

  const stored = (id: string, iso: string, level: SharingLevel): [string, TargetEvent] => {
    const { sharedBlockIds, ...sharing } = level
    expect(sharedBlockIds).toEqual([])
    return [
      id,
      event(id, {
        seriesId: 's1',
        startAt: new Date(iso),
        endAt: new Date(iso),
        details: [],
        ...sharing,
      }),
    ]
  }
  const planned = (...rows: [string, TargetEvent][]): SyncPlan =>
    planSync(
      state({
        firstSync: false,
        items: [{ ...GYM, etag: '"new"' }],
        links: map<LinkRow>([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]]),
        series: map([['s1', seriesRow('s1')]]),
        events: new Map(rows),
      }),
    )
  const generated = (iso: string) => ({
    userId: 'u1',
    seriesId: 's1',
    seriesSlot: 0,
    title: 'Gym',
    startAt: new Date(iso),
    endAt: new Date(iso),
    visibility: 'public' as const,
    locationVisible: true,
    descriptionVisible: true,
    details: [],
  })
  const choice = (rest: Partial<ReadSharingChoice> = {}): ReadSharingChoice => ({
    id: 'c1',
    seriesId: 's1',
    version: '7',
    originalStartAt: new Date(FAR_MONDAY),
    timeZone: TZ,
    seriesSlot: 0,
    onRule: true,
    visibility: 'private',
    locationHidden: false,
    descriptionHidden: false,
    hiddenBlockIds: [],
    heldDates: [],
    ...rest,
  })
  const counted = (
    eventId: string,
    iso: string,
    level: SharingLevel,
    heldBy: readonly string[] = [],
  ): SeriesSharing['rows'][number] => ({
    eventId,
    originalStartAt: new Date(iso),
    seriesSlot: 0,
    level,
    heldBy,
  })
  const run = (plan: SyncPlan, starts: readonly string[], sharing?: SeriesSharing): SyncPlan =>
    withGenerations(
      plan,
      new Map([['s1', { rows: starts.map(generated), ...mark }]]),
      sharing && new Map([['s1', sharing]]),
    )
  const levels = (plan: SyncPlan) => plan.eventInserts.map((row) => row.visibility)

  it('leaves a session held beside its own out of the strictest level of the series', () => {
    const plan = planned(stored('held', MONDAY, PRIVATE), stored('open', WEDNESDAY, OPEN))
    const starts = [MONDAY, WEDNESDAY, NEXT_WEDNESDAY]
    // Without a choice the private row counts for a day no row stood on.
    expect(levels(run(plan, starts))).toEqual(['private', 'public', 'private'])

    const out = run(plan, starts, {
      choices: [choice()],
      rows: [counted('held', MONDAY, OPEN, ['c1']), counted('open', WEDNESDAY, OPEN)],
      chosen: new Set(['held']),
    })

    expect(levels(out)).toEqual(['private', 'public', 'public'])
    // No choice maps to Monday, so the one that held its row holds the new one by its date.
    expect(out.settledChoices).toEqual([
      {
        id: 'c1',
        seriesId: 's1',
        version: '7',
        heldDates: [{ startAt: MONDAY, timeZone: TZ, base: OPEN }],
      },
    ])
    expect(out.summary.heldNearby).toBe(1)
  })

  it('adds the date to those a choice settled in the same run', () => {
    // Tuesday the 19th is off the rule: every session within six days either side holds it.
    const plan = planned(stored('held', MONDAY, PRIVATE), stored('open', WEDNESDAY, OPEN))
    const nextMonday = '2027-01-18T12:00:00.000Z'
    const out = run(plan, [MONDAY, nextMonday, NEXT_WEDNESDAY], {
      choices: [
        choice({ originalStartAt: new Date('2027-01-19T12:00:00Z') }),
        choice({ id: 'c2', version: '8' }),
      ],
      rows: [counted('held', MONDAY, OPEN, ['c1']), counted('open', WEDNESDAY, OPEN)],
      chosen: new Set(['held']),
    })

    expect(levels(out)).toEqual(['private', 'private', 'private'])
    expect(out.settledChoices).toHaveLength(1)
    expect(out.settledChoices![0]).toMatchObject({ id: 'c1', version: '7' })
    const dates = new Map(
      out.settledChoices![0]!.heldDates.map(({ startAt, base }) => [startAt, base]),
    )
    expect([...dates.keys()].sort()).toEqual([
      MONDAY,
      WEDNESDAY,
      '2027-01-15T12:00:00.000Z',
      nextMonday,
      NEXT_WEDNESDAY,
      '2027-01-22T12:00:00.000Z',
      '2027-01-25T12:00:00.000Z',
    ])
    for (const written of [MONDAY, nextMonday, NEXT_WEDNESDAY]) {
      expect(dates.get(written)).toEqual(OPEN)
    }
    // Only the ones with a session this run writes.
    expect(out.summary.heldNearby).toBe(3)
  })

  it('holds a new session to a choice where no upcoming row of the series is left', () => {
    const out = run(planned(), [MONDAY, WEDNESDAY], {
      choices: [choice({ originalStartAt: new Date(MONDAY), locationHidden: true })],
      rows: [],
      chosen: new Set(),
    })

    expect(out.eventInserts.map((row) => [row.visibility, row.locationVisible])).toEqual([
      ['private', false],
      ['public', true],
    ])
    // Its own session: no date to settle, and nothing nearby.
    expect(out.settledChoices).toEqual([])
    expect(out.summary).not.toHaveProperty('heldNearby')
  })

  it('counts a row the read of the stored levels no longer has as it stands', () => {
    const plan = planned(stored('gone', MONDAY, PRIVATE), stored('open', WEDNESDAY, OPEN))
    const out = run(plan, [MONDAY, NEXT_WEDNESDAY], {
      choices: [choice()],
      rows: [counted('open', WEDNESDAY, OPEN)],
      chosen: new Set(),
    })

    expect(levels(out)).toEqual(['private', 'private'])
    expect(out.settledChoices).toEqual([])
  })

  it('holds a session on a day two zones read apart by the choice that held the row there', () => {
    // 21:00 in New York on Monday is Tuesday in UTC, the series' new zone.
    const plan = planSync(
      state({
        firstSync: false,
        items: [
          {
            ...GYM,
            etag: '"new"',
            start: { dateTime: '2026-11-03T02:00:00Z', timeZone: 'UTC' },
            end: { dateTime: '2026-11-03T03:00:00Z', timeZone: 'UTC' },
            recurrence: ['RRULE:FREQ=DAILY'],
          },
        ],
        links: map<LinkRow>([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]]),
        series: map([['s1', seriesRow('s1')]]),
        events: new Map([
          stored('held', '2027-01-12T02:00:00Z', PRIVATE),
          stored('open', WEDNESDAY, OPEN),
        ]),
      }),
    )
    const starts = ['2027-01-11T14:00:00.000Z', '2027-01-12T10:00:00.000Z']
    const out = run(plan, starts, {
      choices: [choice()],
      rows: [
        counted('held', '2027-01-12T02:00:00Z', OPEN, ['c1']),
        counted('open', WEDNESDAY, OPEN),
      ],
      chosen: new Set(['held']),
    })

    expect(levels(out)).toEqual(['private', 'private'])
    expect(out.settledChoices![0]!.heldDates.map(({ startAt }) => startAt)).toEqual(starts)
  })

  it('leaves a series with no choice as it is', () => {
    const plan = planned(stored('held', MONDAY, PRIVATE), stored('open', WEDNESDAY, OPEN))
    const rows = [MONDAY, WEDNESDAY, NEXT_WEDNESDAY].map(generated)
    const results = new Map([['s1', { rows, ...mark }]])

    const out = withGenerations(plan, results, new Map())

    expect(out).toEqual(withGenerations(plan, results))
    expect(out.settledChoices).toEqual([])
    expect(out.summary).toEqual(plan.summary)
  })

  describe('where every choice made in the series is stored', () => {
    const SUNDAY = '2027-01-10T12:00:00.000Z'
    const FRIDAY = '2027-01-15T12:00:00.000Z'
    const whole = (
      since: Date,
      rows: readonly [string, TargetEvent][],
      byDay = 'MO,WE,FR',
      first = '2027-01-04',
    ): SyncPlan =>
      planSync(
        state({
          firstSync: false,
          fullList: true,
          fullReads: { revived: new Set(), since },
          items: [
            {
              ...GYM,
              etag: '"new"',
              start: { dateTime: `${first}T07:00:00-05:00`, timeZone: 'America/New_York' },
              end: { dateTime: `${first}T08:00:00-05:00`, timeZone: 'America/New_York' },
              recurrence: [`RRULE:FREQ=WEEKLY;BYDAY=${byDay}`],
            },
          ],
          links: map<LinkRow>([['gym0001', link('gym0001', { kind: 'series', seriesId: 's1' })]]),
          series: map([['s1', { ...seriesRow('s1'), createdAt: NOW }]]),
          events: new Map(rows),
        }),
      )
    const hidden = stored('held', MONDAY, PRIVATE)
    const open = stored('open', WEDNESDAY, OPEN)

    it('counts a row no choice holds for its own session alone', () => {
      const out = run(whole(NOW, [hidden, open]), [MONDAY, WEDNESDAY, NEXT_WEDNESDAY])
      expect(levels(out)).toEqual(['private', 'public', 'public'])
    })

    it('counts it for the nearest one when its own is gone', () => {
      const out = run(whole(NOW, [hidden, open], 'SU,WE,FR', '2027-01-03'), [
        WEDNESDAY,
        SUNDAY,
        FRIDAY,
        NEXT_WEDNESDAY,
      ])
      expect(levels(out)).toEqual(['public', 'private', 'public', 'public'])
    })

    it('counts the strictest of those whose nearest is the same', () => {
      const busy = stored('busy', '2027-01-08T12:00:00.000Z', { ...OPEN, visibility: 'busy' })
      for (const rows of [
        [hidden, busy],
        [busy, hidden],
      ]) {
        const out = run(whole(NOW, [...rows, open], 'SU,WE', '2027-01-03'), [
          SUNDAY,
          WEDNESDAY,
          NEXT_WEDNESDAY,
        ])
        expect(levels(out)).toEqual(['private', 'public', 'public'])
      }
    })

    it('counts it for none when the new rule makes no session', () => {
      expect(run(whole(NOW, [hidden, open]), []).eventInserts).toEqual([])
    })

    it('still counts one a choice holds for a day no row stood on', () => {
      const out = run(whole(NOW, [hidden, open]), [MONDAY, WEDNESDAY, NEXT_WEDNESDAY], {
        choices: [choice({ originalStartAt: new Date(MONDAY) })],
        rows: [counted('held', MONDAY, PRIVATE), counted('open', WEDNESDAY, OPEN)],
        chosen: new Set(['held']),
      })
      expect(levels(out)).toEqual(['private', 'public', 'private'])
    })

    it('counts every row for them in a series older than its calendar', () => {
      const later = new Date(NOW.getTime() + 1)
      const out = run(whole(later, [hidden, open]), [MONDAY, WEDNESDAY, NEXT_WEDNESDAY])
      expect(levels(out)).toEqual(['private', 'public', 'private'])
    })
  })
})
