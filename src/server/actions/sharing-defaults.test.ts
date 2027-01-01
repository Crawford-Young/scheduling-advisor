import type * as SharingChoices from '@/server/core/sharing-choices'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// cybond-specs#8: create paths resolve omitted visibility from
// calendarPrefs.defaultVisibility (fallback private) and omitted
// locationVisible/descriptionVisible from calendarPrefs.shareDetailsByDefault
// (fallback false). The prefs lookup is mocked as ONE row carrying both
// columns, whatever the helper selects, so the test does not pin the helper's
// shape or location.

const mockInsertReturning = vi.hoisted(() => vi.fn())
const mockInsertValues = vi.hoisted(() =>
  vi.fn().mockReturnValue({
    returning: mockInsertReturning,
    onConflictDoNothing: () => ({ returning: mockInsertReturning }),
  }),
)
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockInsertValues }))

const mockSelectLimit = vi.hoisted(() => vi.fn())
const mockSelectWhere = vi.hoisted(() => vi.fn())
const mockSelectFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())

const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())
const mockDelete = vi.hoisted(() => vi.fn())
const mockBatch = vi.hoisted(() => vi.fn())
const mockPlanSeriesGeneration = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }) }))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
// The series stamp's SQL needs the real `sql`, which the drizzle mock above leaves out (#473).
vi.mock('@/server/series-stamp', () => ({ SERIES_STAMP: { op: 'seriesStamp' } }))
vi.mock('@/server/google-import/skip-slots', () => ({
  notLinked: () => ({ op: 'notLinked' }),
}))
vi.mock('@/server/core/series-merge-sharing', () => ({
  sharingSetMark: vi.fn((userId: string, seriesId: string) => ({ op: 'mark', userId, seriesId })),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({
  db: {
    insert: mockInsert,
    select: mockSelect,
    update: mockUpdate,
    delete: mockDelete,
    batch: mockBatch,
  },
}))
vi.mock('@/server/google-import/links', () => ({ isImportedSeries: vi.fn(async () => false) }))
// A delete's own statement for the import: src/server/google-import/merge-links.test.ts.
vi.mock('@/server/google-import/merge-links', () => ({ listAgain: vi.fn() }))
// What a save records beside its write is sharing-choices.test.ts's.
vi.mock('@/server/core/sharing-choices', async (original) => ({
  ...(await original<typeof SharingChoices>()),
  openedSharing: vi.fn(async () => null),
}))
vi.mock('@/db/schema', () => ({
  events: { id: 'events.id', userId: 'events.userId', seriesId: 'events.seriesId' },
  eventSeries: { id: 'eventSeries.id', userId: 'eventSeries.userId' },
  checkIns: { eventId: 'checkIns.eventId' },
  calendarPrefs: {
    userId: 'calendarPrefs.userId',
    defaultVisibility: 'calendarPrefs.defaultVisibility',
    shareDetailsByDefault: 'calendarPrefs.shareDetailsByDefault',
  },
}))
vi.mock('drizzle-orm', () => ({
  getTableColumns: vi.fn((table: object) => table),
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gt: vi.fn((col: unknown, val: unknown) => ({ op: 'gt', col, val })),
  or: vi.fn((...args: unknown[]) => ({ op: 'or', args })),
  notExists: vi.fn((query: unknown) => ({ op: 'notExists', query })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  })),
}))
vi.mock('@/server/generation', () => ({ planSeriesGeneration: mockPlanSeriesGeneration }))

import { createEvent } from '@/server/actions/events'
import { createSeries, updateSeries } from '@/server/actions/series'
import { createEvents } from '@/server/actions/chat-mutations'

const SERIES_INPUT = {
  title: 'Standup',
  freq: 'weekly' as const,
  weekdays: [1, 3, 5],
  startMinutes: 540,
  durationMin: 30,
}
const SERIES_ID = '550e8400-e29b-41d4-a716-446655440000'

beforeEach(() => {
  vi.clearAllMocks()
  mockSelectWhere.mockReturnValue({ limit: mockSelectLimit })
  mockSelectFrom.mockReturnValue({ where: mockSelectWhere })
  mockSelect.mockReturnValue({ from: mockSelectFrom })
  mockInsertValues.mockReturnValue({
    returning: mockInsertReturning,
    onConflictDoNothing: () => ({ returning: mockInsertReturning }),
  })
  mockInsert.mockReturnValue({ values: mockInsertValues })
  mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning })
  mockUpdateSet.mockReturnValue({ where: mockUpdateWhere })
  mockUpdate.mockReturnValue({ set: mockUpdateSet })
  mockInsertReturning.mockResolvedValue([{ id: 'row-1' }])
  // A series create plans its occurrences, then writes the row and them in one batch (#375).
  mockPlanSeriesGeneration.mockResolvedValue({ rows: [], generatedThrough: new Date(0) })
  mockBatch.mockResolvedValue([[{ id: 'series-1' }]])
  mockSelectLimit.mockResolvedValue([])
})

function prefs(defaultVisibility: string, shareDetailsByDefault: boolean): void {
  mockSelectLimit.mockResolvedValue([{ defaultVisibility, shareDetailsByDefault }])
}

function insertedOne(): Record<string, unknown> {
  return mockInsertValues.mock.calls[0]![0] as Record<string, unknown>
}
function insertedMany(): Record<string, unknown>[] {
  return mockInsertValues.mock.calls[0]![0] as Record<string, unknown>[]
}

describe('createEvent — sharing defaults', () => {
  it('omitted flags follow shareDetailsByDefault=true; omitted visibility follows the pref', async () => {
    prefs('friends', true)
    await createEvent({ title: 'Lunch' })
    expect(insertedOne()).toMatchObject({
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: true,
    })
  })

  it('omitted flags are false when shareDetailsByDefault is false', async () => {
    prefs('public', false)
    await createEvent({ title: 'Lunch' })
    expect(insertedOne()).toMatchObject({ locationVisible: false, descriptionVisible: false })
  })

  it('falls back to private and hidden when the caller has no prefs row', async () => {
    mockSelectLimit.mockResolvedValue([])
    await createEvent({ title: 'Lunch' })
    expect(insertedOne()).toMatchObject({
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
    })
  })

  it('explicit values win over the prefs, each flag independently', async () => {
    prefs('friends', true)
    await createEvent({
      title: 'Lunch',
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: true,
    })
    expect(insertedOne()).toMatchObject({
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: true,
    })
    vi.clearAllMocks()
    mockInsertValues.mockReturnValue({
      returning: mockInsertReturning,
      onConflictDoNothing: () => ({ returning: mockInsertReturning }),
    })
    mockInsert.mockReturnValue({ values: mockInsertValues })
    prefs('friends', false)
    await createEvent({ title: 'Lunch', locationVisible: true })
    expect(insertedOne()).toMatchObject({ locationVisible: true, descriptionVisible: false })
  })
})

describe('createSeries — sharing defaults', () => {
  it('omitted flags follow shareDetailsByDefault=true', async () => {
    prefs('friends', true)
    await createSeries(SERIES_INPUT)
    expect(insertedOne()).toMatchObject({
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: true,
    })
  })

  it('falls back to private and hidden with no prefs row', async () => {
    await createSeries(SERIES_INPUT)
    expect(insertedOne()).toMatchObject({
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
    })
  })

  it('explicit values win', async () => {
    prefs('friends', true)
    await createSeries({
      ...SERIES_INPUT,
      visibility: 'public',
      locationVisible: false,
      descriptionVisible: false,
    })
    expect(insertedOne()).toMatchObject({
      visibility: 'public',
      locationVisible: false,
      descriptionVisible: false,
    })
  })
})

describe('createSeries — detailsFollowSetting', () => {
  const note = (shared: boolean) => ({ id: 'n', kind: 'note', text: 'Bring water', shared })
  const WITH_BLOCKS = {
    ...SERIES_INPUT,
    details: [note(true), { ...note(false), id: 'n2' }],
    dayVariants: [
      { weekday: 1, title: 'Long one' },
      { weekday: 3, details: [note(true)] },
    ],
  }
  const stored = (shared: boolean) => ({
    details: [note(shared), { ...note(false), id: 'n2' }],
    dayVariants: [
      { weekday: 1, title: 'Long one' },
      { weekday: 3, details: [note(shared)] },
    ],
  })

  it('stores every block not shared while the setting is off', async () => {
    prefs('friends', false)
    await createSeries({ ...WITH_BLOCKS, detailsFollowSetting: true })
    expect(insertedOne()).toMatchObject({
      ...stored(false),
      visibility: 'friends',
      locationVisible: false,
      descriptionVisible: false,
    })
    expect(insertedOne()).not.toHaveProperty('detailsFollowSetting')
  })

  it('stores every block not shared with no prefs row', async () => {
    await createSeries({ ...WITH_BLOCKS, detailsFollowSetting: true })
    expect(insertedOne()).toMatchObject({ ...stored(false), visibility: 'private' })
  })

  it('leaves the blocks as sent while the setting is on', async () => {
    prefs('friends', true)
    await createSeries({ ...WITH_BLOCKS, detailsFollowSetting: true })
    expect(insertedOne()).toMatchObject({ ...stored(true), descriptionVisible: true })
  })

  it('reads the setting of the session user, once for every part', async () => {
    prefs('friends', true)
    await createSeries({ ...WITH_BLOCKS, detailsFollowSetting: true })
    expect(mockSelectWhere).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ col: 'calendarPrefs.userId', val: 'user-123' }),
    )
  })

  it('stores a series without blocks', async () => {
    prefs('friends', false)
    await createSeries({ ...SERIES_INPUT, detailsFollowSetting: true })
    expect(insertedOne()).toMatchObject({ details: [], dayVariants: [] })
  })

  it.each([undefined, false, 'true', null])(
    'takes the blocks as explicit choices with the marker %s',
    async (detailsFollowSetting) => {
      prefs('friends', false)
      await createSeries({ ...WITH_BLOCKS, detailsFollowSetting })
      expect(insertedOne()).toMatchObject({ ...stored(true), descriptionVisible: false })
    },
  )

  // A proposed habit sends its week and no level; every form sends a level.
  it('follows the setting for a habit sent with neither a level nor the marker', async () => {
    prefs('friends', false)
    await createSeries({ ...WITH_BLOCKS, tracked: true, weeklyTarget: 2 })
    expect(insertedOne()).toMatchObject({ ...stored(false), tracked: true })
  })

  it.each([
    ['a level', { tracked: true, visibility: 'friends' }],
    ['the marker off', { tracked: true, detailsFollowSetting: false }],
    ['no tracking', { tracked: false }],
  ])('takes the blocks as explicit choices with %s', async (_, fields) => {
    prefs('friends', false)
    await createSeries({ ...WITH_BLOCKS, ...fields })
    expect(insertedOne()).toMatchObject(stored(true))
  })

  it.each([
    ['the marker', true, { detailsFollowSetting: true }],
    ['no level', false, { tracked: true, weeklyTarget: 2 }],
  ])(
    'fills in the setting, then caps a Duplicate at its source, with %s',
    async (_, on, fields) => {
      prefs('friends', on)
      await createSeries({ ...WITH_BLOCKS, ...fields, duplicateOf: null })
      expect(insertedOne()).toMatchObject({
        ...stored(on),
        visibility: 'private',
        locationVisible: false,
        descriptionVisible: false,
      })
    },
  )

  it('answers what is wrong with an input it cannot store', async () => {
    const result = await createSeries({ ...WITH_BLOCKS, title: '', detailsFollowSetting: true })
    expect(result).toMatchObject({ error: { fieldErrors: { title: ['Title required'] } } })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('refuses an input that is no object', async () => {
    expect(await createSeries(null)).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })
})

describe('createEvents (Cy bulk) — same fallbacks as createEvent', () => {
  it('resolves omitted visibility and flags from the prefs for every row', async () => {
    prefs('friends', true)
    await createEvents({ events: [{ title: 'A' }, { title: 'B' }] })
    const rows = insertedMany()
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row).toMatchObject({
        visibility: 'friends',
        locationVisible: true,
        descriptionVisible: true,
      })
    }
  })

  it('falls back to private and hidden with no prefs row', async () => {
    await createEvents({ events: [{ title: 'A' }] })
    expect(insertedMany()[0]).toMatchObject({
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
    })
  })

  it('an explicit value on one row wins for that row only', async () => {
    prefs('friends', true)
    await createEvents({
      events: [{ title: 'A', visibility: 'busy', locationVisible: false }, { title: 'B' }],
    })
    const [a, b] = insertedMany()
    expect(a).toMatchObject({
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: true,
    })
    expect(b).toMatchObject({ visibility: 'friends', locationVisible: true })
  })

  it('reads the prefs once for the whole batch, scoped to the session user', async () => {
    prefs('friends', true)
    await createEvents({ events: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] })
    expect(mockSelectLimit).toHaveBeenCalledTimes(1)
  })
})

describe('updateSeries — location/description visibility rebuild nothing', () => {
  it('writes the flags without deleting events or regenerating', async () => {
    const current = {
      id: SERIES_ID,
      userId: 'user-123',
      title: 'Standup',
      description: null,
      location: null,
      color: null,
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
      tracked: false,
      weeklyTarget: null,
      details: [],
      freq: 'weekly',
      weekdays: [1, 3, 5],
      dayOfMonth: null,
      nthOrdinal: null,
      nthWeekday: null,
      month: null,
      startMinutes: 540,
      durationMin: 30,
      timeZone: null,
      until: null,
      generatedThrough: null,
      dayVariants: [],
      slots: [],
    }
    mockSelectLimit.mockResolvedValue([current])
    mockUpdateReturning.mockResolvedValue([{ ...current, locationVisible: true }])
    mockBatch.mockResolvedValueOnce([[{ ...current, locationVisible: true }]])

    await updateSeries({
      id: SERIES_ID,
      locationVisible: true,
      descriptionVisible: true,
      upcomingSharing: 'share',
    })

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ locationVisible: true, descriptionVisible: true }),
    )
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.not.objectContaining({ generatedThrough: expect.anything() }),
    )
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
    // The series row, its commit point, the upcoming sessions it shares too and its
    // merge's mark (cybond-specs#57).
    const mark = { op: 'mark', userId: 'user-123', seriesId: SERIES_ID }
    const write = expect.not.objectContaining({ op: 'mark' })
    expect(mockBatch.mock.calls).toEqual([[[write, write, write, mark]]])
  })
})
