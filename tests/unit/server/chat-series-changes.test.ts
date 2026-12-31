import { beforeEach, describe, expect, it, vi } from 'vitest'

// Cy's proposeSeriesChanges: the cards one call draws over the caller's own
// series, and the confirm that reads each again before it writes. The write
// itself is the core's (its own suite); here it is mocked.

const mockWhere = vi.hoisted(() => vi.fn())
vi.mock('@/db', () => ({ db: { select: () => ({ from: () => ({ where: mockWhere }) }) } }))
vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  and: (...args: unknown[]) => args,
  eq: (col: { name: string }, val: unknown) => ({ col: col.name, val }),
  inArray: (col: { name: string }, val: unknown) => ({ col: col.name, in: val }),
}))
vi.mock('@/server/core/series', () => ({
  LIST_MERGE_RETRIES: 2,
  countKeptOnEditFor: vi.fn(),
  updateSeriesFor: vi.fn(),
}))
vi.mock('@/server/google-import/links', () => ({ importedSeriesAmong: vi.fn() }))
vi.mock('@/server/chat-event-writes', () => ({ countChatConfirm: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))

import { EDITED_PLANS_ERROR } from '@/lib/edited-plans'
import { SERIES_FIXED } from '@/lib/fixed-refusals'
import {
  NOT_FOUND,
  SERIES_CHANGED,
  SERIES_MERGED,
  SERIES_TIMES_CHANGED,
  fixedSessionInTheWay,
} from '@/lib/refusals'
import { reportError } from '@/lib/report-error'
import { seriesChangeSummary, type SeriesChangeProposal } from '@/lib/chat/series-change'
import { createTurnRefs, type TurnRefs } from '@/lib/chat/turn-refs'
import { countChatConfirm } from '@/server/chat-event-writes'
import {
  confirmSeriesChanges,
  listWeekSeries,
  proposeChatSeriesChanges,
  seriesVersion,
  type StoredSeries,
} from '@/server/chat-series-changes'
import { countKeptOnEditFor, updateSeriesFor } from '@/server/core/series'
import { importedSeriesAmong } from '@/server/google-import/links'

const KITES = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f'
const CHOIR = '6d7e8f90-ab1c-4d2e-9f30-4b5c6d7e8f90'
const TIDES = '7e8f90ab-1c2d-4e3f-8041-5c6d7e8f90ab'
const GONE = '8f90ab1c-2d3e-4f40-9152-6d7e8f90ab1c'
const SESSION = '90ab1c2d-3e4f-4051-a263-7e8f90ab1c2d'
const NOW = new Date('2031-06-02T08:00:00Z')

function series(id: string, title: string, extra: Partial<StoredSeries> = {}): StoredSeries {
  return {
    id,
    title,
    freq: 'weekly',
    weekdays: [1, 3],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 420,
    durationMin: 60,
    timeZone: 'Europe/Berlin',
    until: null,
    tracked: false,
    weeklyTarget: null,
    fixed: false,
    slots: [],
    dayVariants: [],
    mergedIntoId: null,
    ...extra,
  }
}

let stored: StoredSeries[]
let refs: TurnRefs

beforeEach(() => {
  vi.clearAllMocks()
  stored = [
    series(KITES, 'Kite practice'),
    series(CHOIR, 'Choir warmup', { fixed: true }),
    series(TIDES, 'Tide count', { timeZone: 'America/Los_Angeles' }),
  ]
  refs = createTurnRefs()
  for (const id of [KITES, CHOIR, TIDES, GONE]) refs.series.refFor(id)
  mockWhere.mockImplementation(async (conditions: readonly { in?: string[]; val?: unknown }[]) => {
    expect(conditions[1]).toEqual({ col: 'user_id', val: 'u1' })
    return stored.filter(({ id }) => conditions[0]!.in!.includes(id))
  })
  vi.mocked(countChatConfirm).mockResolvedValue(true)
  vi.mocked(countKeptOnEditFor).mockResolvedValue(new Map())
  vi.mocked(importedSeriesAmong).mockResolvedValue(new Set())
  vi.mocked(updateSeriesFor).mockResolvedValue({ data: {} } as never)
})

type Options = Parameters<typeof proposeChatSeriesChanges>[2]

function propose(changes: object[], options: Partial<Options> = {}) {
  return proposeChatSeriesChanges('u1', { changes } as never, {
    refs,
    timeZone: 'Europe/Berlin',
    now: NOW,
    confirmed: [],
    drawn: new Set(),
    ...options,
  })
}

const kites = { ref: 's1', expectedTitle: 'Kite practice' }

describe('proposeChatSeriesChanges', () => {
  it('draws one card per series, with its id and the version Cy saw', async () => {
    expect(await propose([{ ...kites, start: '06:30' }])).toEqual({
      cards: [
        {
          seriesId: KITES,
          title: 'Kite practice',
          lines: ['Start: 07:00 → 06:30'],
          notes: ['Applies to upcoming sessions.'],
          changes: { startMinutes: 390 },
          version: seriesVersion(stored[0]!),
        },
      ],
      notes: [],
      leftOut: {},
      zones: {},
    })
    expect(mockWhere).toHaveBeenCalledOnce()
    expect(updateSeriesFor).not.toHaveBeenCalled()
  })

  it('leaves out what it cannot change, by ref, and names the zone of what it drew', async () => {
    const result = await propose([
      { ref: 's3', expectedTitle: 'Tide count', start: '06:30' },
      { ref: 's2', expectedTitle: 'Choir warmup', start: '06:30' },
      { ref: 's4', expectedTitle: 'Gone', start: '06:30' },
      { ref: 's9', expectedTitle: 'Never shown', start: '06:30' },
      { ...kites, expectedTitle: 'Another', start: '06:30' },
    ])
    expect(result).toMatchObject({
      cards: [{ seriesId: TIDES }],
      notes: [
        'Choir warmup: Fixed. Only the Events page can change it.',
        'Series not found.',
        'Series not found.',
        'The series has another title.',
      ],
      leftOut: {
        s2: 'Fixed. Only the Events page can change it.',
        s4: 'Series not found.',
        s9: 'Series not found.',
        s1: 'The series has another title.',
      },
      zones: { s3: 'Los Angeles time' },
    })
    expect((result as SeriesChangeProposal).cards[0]).not.toHaveProperty('zone')
  })

  it('answers an error, naming why, when no card remains', async () => {
    expect(await propose([{ ...kites, start: '07:00' }])).toEqual({
      error: 'No card drawn. s1: Nothing to change.',
    })
  })

  it('reads nothing when no ref is known', async () => {
    expect(await propose([{ ref: 's9', expectedTitle: 'x', start: '06:30' }])).toEqual({
      error: 'No card drawn. s9: Series not found.',
    })
    expect(mockWhere).not.toHaveBeenCalled()
  })

  it('says what the save keeps and what Google may replace, read once for all', async () => {
    vi.mocked(countKeptOnEditFor).mockResolvedValue(new Map([[TIDES, 2]]))
    vi.mocked(importedSeriesAmong).mockResolvedValue(new Set([KITES]))
    const result = await propose([
      { ...kites, start: '06:30' },
      { ref: 's3', expectedTitle: 'Tide count', start: '06:30' },
    ])
    const upcoming = 'Applies to upcoming sessions.'
    expect((result as SeriesChangeProposal).cards.map(({ notes }) => notes)).toEqual([
      [
        upcoming,
        'Imported from Google Calendar. A change to it there replaces the title, time and days here.',
      ],
      [upcoming, '2 occurrences are kept.', 'Its times are in Los Angeles time.'],
    ])
    expect(countKeptOnEditFor).toHaveBeenCalledExactlyOnceWith('u1', [KITES, TIDES])
    expect(importedSeriesAmong).toHaveBeenCalledExactlyOnceWith('u1', [KITES, TIDES])
  })

  it('draws no second card for a series an earlier call of the turn drew', async () => {
    const drawn = new Set<string>()
    const [first, second] = await Promise.all([
      propose([{ ...kites, start: '06:30' }], { drawn }),
      propose(
        [
          { ...kites, title: 'Kites' },
          { ref: 's3', expectedTitle: 'Tide count', start: '06:30' },
        ],
        { drawn },
      ),
    ])
    expect(first).toMatchObject({ cards: [{ seriesId: KITES }], leftOut: {} })
    expect(second).toMatchObject({
      cards: [{ seriesId: TIDES }],
      notes: ['Kite practice: Already on a card above.'],
      leftOut: { s1: 'Already on a card above.' },
    })
    expect(await propose([{ ...kites, start: '06:30' }], { drawn })).toEqual({
      error: 'No card drawn. s1: Already on a card above.',
    })
  })

  describe('on a Retry', () => {
    const retry = { since: NOW }
    // An hour earlier, confirmed: 08:00 → 07:00, where the series is now.
    const confirmed = [
      seriesChangeSummary({ title: 'Kite practice', lines: ['Start: 08:00 → 07:00'] }),
    ]

    it('answers a change already made as done', async () => {
      expect(await propose([{ ...kites, start: '07:00' }], { retry })).toEqual({
        error: 'No card drawn. s1: Nothing to change.',
        alreadyDone: true,
      })
    })

    it('answers no other reason as done', async () => {
      expect(
        await propose(
          [
            { ...kites, start: '07:00' },
            { ref: 's9', expectedTitle: 'x' },
          ],
          { retry },
        ),
      ).not.toHaveProperty('alreadyDone')
    })

    it('never moves on from where a confirmed card brought the series', async () => {
      expect(await propose([{ ...kites, start: '06:00' }], { retry, confirmed })).toEqual({
        error: 'No card drawn. s1: A confirmed card in this chat already changed this.',
      })
      expect(await propose([{ ...kites, start: '06:00' }], { confirmed })).toMatchObject({
        cards: [{ changes: { startMinutes: 360 } }],
      })
    })
  })
})

describe('seriesVersion', () => {
  it.each<[string, Partial<StoredSeries>]>([
    ['the title', { title: 'Kites' }],
    ['the start', { startMinutes: 1 }],
    ['the days', { weekdays: [1] }],
    ['the end', { until: NOW }],
    ['the habit', { tracked: true }],
    ['the target', { weeklyTarget: 1 }],
    ['fixed', { fixed: true }],
    ['the extra times', { slots: [{ slot: 1, startMinutes: 1080, durationMin: 30 }] }],
    ['the own time of a day', { dayVariants: [{ weekday: 1, startMinutes: 500 }] }],
    ['the own title of a day', { dayVariants: [{ weekday: 1, title: 'Loops' }] }],
  ])('changes with %s', (_name, extra) => {
    const version = seriesVersion(series(KITES, 'Kite practice'))
    expect(version).toMatch(/^[0-9a-f]{64}$/)
    expect(seriesVersion(series(KITES, 'Kite practice', extra))).not.toBe(version)
  })

  it("does not change with the steps a check-in takes in a day's own plan, only with a new one", () => {
    const own = { weekday: 1, startMinutes: 500 }
    const plan = (text: string) => [{ id: 'n', kind: 'note' as const, text, shared: false }]
    const version = (extra: object): string =>
      seriesVersion(series(KITES, 'k', { dayVariants: [{ ...own, ...extra }] }))
    expect(version({ details: plan('30 s') })).toBe(version({ details: plan('35 s') }))
    expect(version({ details: [] })).toBe(version({}))
    expect(version({ details: plan('30 s') })).not.toBe(version({}))
    expect(version({ description: 'By the pier' })).not.toBe(version({}))
  })
})

describe('confirmSeriesChanges', () => {
  const item = (extra: object = {}): object => ({
    seriesId: KITES,
    version: seriesVersion(stored[0]!),
    changes: { startMinutes: 390 },
    ...extra,
  })
  const one = async (input: object): Promise<unknown> => {
    const answer = await confirmSeriesChanges('u1', [input])
    return 'results' in answer ? answer.results[0] : answer
  }

  it('writes the change over the time Cy saw, a fixed series excepted, sharing nothing', async () => {
    expect(await confirmSeriesChanges('u1', [item({ replaceEditedPlans: [SESSION] })])).toEqual({
      results: [{ done: true }],
    })
    expect(updateSeriesFor).toHaveBeenCalledExactlyOnceWith(
      'u1',
      {
        id: KITES,
        startMinutes: 390,
        expectedTime: { startMinutes: 420, durationMin: 60 },
        replaceEditedPlans: [SESSION],
      },
      2,
      { unlessFixed: true },
    )
  })

  it('counts the batch once, before any read, and refuses it over the limit', async () => {
    await confirmSeriesChanges('u1', [item(), item({ changes: { durationMin: 30 } })])
    expect(countChatConfirm).toHaveBeenCalledOnce()
    vi.clearAllMocks()
    vi.mocked(countChatConfirm).mockResolvedValue(false)
    expect(await confirmSeriesChanges('u1', [item()])).toEqual({ refused: 'failed' })
    expect(mockWhere).not.toHaveBeenCalled()
  })

  it('refuses input that is no list of cards, before the limiter', async () => {
    expect(await confirmSeriesChanges('u1', { nope: true })).toEqual({ refused: 'failed' })
    expect(countChatConfirm).not.toHaveBeenCalled()
  })

  it('answers done with no write when the series already holds the change', async () => {
    const twice = item({ changes: { startMinutes: 420 }, version: 'a'.repeat(64) })
    expect(await one(twice)).toEqual({ done: true })
    expect(updateSeriesFor).not.toHaveBeenCalled()
  })

  it.each<[string, () => void]>([
    ['missing', () => (stored = [])],
    ['merged', () => (stored = [{ ...stored[0]!, mergedIntoId: TIDES }])],
    ['fixed', () => (stored = [{ ...stored[0]!, fixed: true }])],
    ['changed', () => (stored = [{ ...stored[0]!, durationMin: 50 }])],
  ])('refuses as %s with no write', async (code, change) => {
    const input = item()
    change()
    expect(await one(input)).toEqual({ refused: code })
    expect(updateSeriesFor).not.toHaveBeenCalled()
  })

  it.each([
    [NOT_FOUND, 'missing'],
    [SERIES_MERGED, 'merged'],
    [SERIES_FIXED, 'fixed'],
    [SERIES_CHANGED, 'changed'],
    [SERIES_TIMES_CHANGED, 'changed'],
    ['Something else', 'failed'],
    [{ formErrors: ['no'], fieldErrors: {} }, 'invalid'],
  ])("reads the write's %j as %s", async (error, refused) => {
    vi.mocked(updateSeriesFor).mockResolvedValue({ error })
    expect(await one(item())).toEqual({ refused })
  })

  it('names the fixed session in the way', async () => {
    const error = fixedSessionInTheWay('Mon 2 Jun at 07:00')
    vi.mocked(updateSeriesFor).mockResolvedValue({ error })
    expect(await one(item())).toEqual({ refused: 'blocked', message: error })
  })

  it('names the sessions whose edited plan the change would lose', async () => {
    const editedPlans = [{ id: SESSION, title: 'Kites', date: '2031-06-04', startAt: null }]
    vi.mocked(updateSeriesFor).mockResolvedValue({
      error: EDITED_PLANS_ERROR,
      editedPlans,
    } as never)
    expect(await one(item())).toEqual({ refused: 'edited_plans', sessions: editedPlans })
  })

  it('answers a write that throws as failed, and still makes the others', async () => {
    const error = new Error('down')
    vi.mocked(updateSeriesFor).mockRejectedValueOnce(error)
    expect(await confirmSeriesChanges('u1', [item(), item()])).toEqual({
      results: [{ refused: 'failed' }, { done: true }],
    })
    expect(reportError).toHaveBeenCalledWith(error)
  })
})

describe('listWeekSeries', () => {
  it('lists each series once, in the order its events come, without a merged one', async () => {
    stored[2] = { ...stored[2]!, mergedIntoId: KITES }
    expect(await listWeekSeries('u1', [CHOIR, null, KITES, CHOIR, TIDES], refs)).toEqual([
      expect.objectContaining({ ref: 's2', title: 'Choir warmup', fixed: true }),
      expect.objectContaining({ ref: 's1', title: 'Kite practice', start: '07:00' }),
    ])
  })

  it('reads nothing for a week with no series', async () => {
    expect(await listWeekSeries('u1', [null], refs)).toEqual([])
    expect(mockWhere).not.toHaveBeenCalled()
  })
})
