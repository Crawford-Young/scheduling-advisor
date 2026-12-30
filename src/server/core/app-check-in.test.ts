// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The phone app's check-in save (docs/agents/api-v1.md): what it decides from
// what is stored, and the SQL of its one write. That the write's conditions
// hold on real rows, races included, is
// tests/integration/api-v1-check-in.pg.test.ts. Invented fixtures only.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  event: null as unknown[] | null,
  /** The check-in each read finds, in turn; the last one stays. */
  stored: [null] as (unknown[] | null)[],
  /** The rows each write changed, in turn; the last one stays. */
  written: [1],
  /** The start the event has inside the write. */
  startInWrite: '',
  writeError: null as Error | null,
}))
const stubs = vi.hoisted(() => ({
  restampCheckInEntries: vi.fn(),
  progressUpcomingSessions: vi.fn(),
  storedTimeZone: vi.fn(),
  revalidatePath: vi.fn(),
  reportMessage: vi.fn(),
  error: vi.fn(),
}))

const next = vi.hoisted(
  () =>
    <T>(queue: T[]): T =>
      queue.length > 1 ? queue.shift()! : queue[0]!,
)

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    proxy.calls.push({ sql, params })
    if (sql.startsWith('with "written"')) {
      if (proxy.writeError !== null) throw proxy.writeError
      return { rows: Array.from({ length: next(proxy.written) }, () => [proxy.startInWrite]) }
    }
    if (/for (?:key share|no key update)$/.test(sql)) return { rows: [] }
    const row = sql.includes('from "check_ins"') ? next(proxy.stored) : proxy.event
    return { rows: row === null ? [] : [row] }
  })
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})
vi.mock('next/cache', () => ({ revalidatePath: stubs.revalidatePath }))
vi.mock('@/lib/logger', () => ({ logger: { error: stubs.error, info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportMessage: stubs.reportMessage }))
vi.mock('@/server/check-in-entry-days', () => ({
  restampCheckInEntries: stubs.restampCheckInEntries,
}))
vi.mock('@/server/session-progression', () => ({
  progressUpcomingSessions: stubs.progressUpcomingSessions,
}))
vi.mock('@/server/core/read-rows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/read-rows')>()),
  storedTimeZone: stubs.storedTimeZone,
}))

import { saveCheckInResponseSchema, type SaveCheckInRequest } from '@/lib/api-v1/contract'
import { wholeEventResults } from '@/lib/day-check-in'
import { saveAppCheckInFor } from '@/server/core/app-check-in'

const USER = 'user-a'
const EVENT = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const SERIES = '33333333-3333-4333-8333-aaaaaaaaaaaa'
const NOW = new Date('2027-01-05T12:00:00.000Z')
const START = '2027-01-05T09:00:00.000Z'
const TAP = '2027-01-05T10:00:00.000Z'
const BEFORE_TAP = '2027-01-05T09:59:59.999Z'
const AFTER_TAP = '2027-01-05T10:00:00.001Z'
/** As far ahead of the server as a phone's clock may be, and one millisecond more. */
const MOST_AHEAD = '2027-01-05T12:05:00.000Z'
const TOO_FAR_AHEAD = '2027-01-05T12:05:00.001Z'

const DETAILS = [
  {
    id: 'x1',
    kind: 'exercise',
    shared: true,
    plan: {
      routes: [
        {
          id: 'gym',
          name: 'Gym',
          items: [
            { id: 'run', name: 'Run', dose: { kind: 'duration', minutes: 5 }, cues: [] },
            { id: 'walk', name: 'Walk', dose: { kind: 'duration', minutes: 9 }, cues: [] },
          ],
        },
      ],
    },
  },
]
const RESULTS = [
  { itemId: 'run', status: 'done' as const },
  { itemId: 'walk', status: 'skipped' as const, note: 'Rain' },
]

const DAY: SaveCheckInRequest = { kind: 'day', answer: 'did', note: 'ok', checkedInAt: TAP }
const SESSION: SaveCheckInRequest = {
  kind: 'session',
  routeId: 'gym',
  results: RESULTS,
  checkedInAt: TAP,
}

interface EventColumns {
  readonly startAt?: string | null
  readonly details?: unknown
  readonly series?: null
  readonly status?: 'pending' | 'completed'
}
const event = (over: EventColumns = {}): unknown[] => [
  EVENT,
  over.series === undefined ? SERIES : over.series,
  over.startAt === undefined ? START : over.startAt,
  over.details ?? DETAILS,
  over.status ?? 'pending',
]
const stored = (routeId: string | null, results: unknown, updatedAt: string): unknown[] => [
  'c1',
  routeId,
  results,
  START,
  updatedAt,
]
const writes = (): Call[] => proxy.calls.filter(({ sql }) => sql.startsWith('with "written"'))
const save = (request: SaveCheckInRequest) => saveAppCheckInFor(USER, EVENT, request)

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers({ now: NOW })
  proxy.calls = []
  proxy.event = event()
  proxy.stored = [null]
  proxy.written = [1]
  proxy.startInWrite = START
  proxy.writeError = null
})
afterEach(() => {
  vi.useRealTimers()
})

describe('a first check-in', () => {
  it('stores a yes or no at the moment of the tap', async () => {
    expect(await save(DAY)).toEqual({
      data: {
        outcome: 'saved',
        checkIn: { kind: 'day', answer: 'did', note: 'ok', checkedInAt: TAP },
      },
    })
    const [write] = writes()
    expect(write!.params).toContain(JSON.stringify(wholeEventResults('did', 'ok')))
    expect(write!.params).toContain(TAP)
    expect(write!.params).toContain('completed')
    // Nothing was read, so a check-in that lands first is never written over.
    expect(write!.sql).toMatch(/do update set .* where false returning/)
    expect(stubs.restampCheckInEntries).not.toHaveBeenCalled()
    expect(stubs.progressUpcomingSessions).not.toHaveBeenCalled()
  })

  it('locks the series, then the event, before the write', async () => {
    await save(DAY)
    expect(proxy.calls.slice(-3).map(({ sql }) => sql)).toEqual([
      expect.stringMatching(/from "event_series" .* for key share$/),
      expect.stringMatching(/from "events" .* for no key update$/),
      expect.stringMatching(/^with "written"/),
    ])
    for (const { params } of proxy.calls) expect(params).toContain(USER)
  })

  it('stores a session with its route, and moves the upcoming sessions once', async () => {
    expect(await save(SESSION)).toEqual({
      data: {
        outcome: 'saved',
        checkIn: {
          kind: 'session',
          answer: 'did',
          routeId: 'gym',
          results: RESULTS,
          checkedInAt: TAP,
        },
      },
    })
    expect(stubs.progressUpcomingSessions).toHaveBeenCalledExactlyOnceWith({
      userId: USER,
      eventId: EVENT,
      seriesId: SERIES,
      startAt: new Date(START),
      details: DETAILS,
      routeId: 'gym',
      results: RESULTS,
      previous: null,
      now: NOW,
    })
    expect(stubs.revalidatePath.mock.calls.flat()).toEqual([
      `/sessions/${EVENT}`,
      '/check-in',
      '/calendar',
      '/events',
    ])
  })

  it.each([
    ['a no', { ...DAY, answer: 'didnt' as const, note: null }],
    ['every item skipped', { ...SESSION, results: [{ ...RESULTS[1]! }] }],
  ])('leaves the event pending for %s', async (_, request) => {
    // One item only, so that skipping it is a whole session.
    const [block] = DETAILS
    const [route] = block!.plan.routes
    const items = route!.items.slice(1)
    proxy.event = event({
      details: [{ ...block, plan: { routes: [{ ...route, items }] } }],
    })
    expect(await save(request)).toMatchObject({ data: { outcome: 'saved' } })
    expect(writes()[0]!.params).toContain('pending')
  })

  it('counts a tap up to 5 minutes ahead as now', async () => {
    expect(await save({ ...DAY, checkedInAt: MOST_AHEAD })).toMatchObject({
      data: { checkIn: { checkedInAt: NOW.toISOString() } },
    })
    expect(writes()[0]!.params).not.toContain(MOST_AHEAD)
  })

  it.each([
    ['a yes or no', DAY],
    ['a session', SESSION],
  ])('refuses %s tapped further ahead, and asks the database nothing', async (_, request) => {
    expect(await save({ ...request, checkedInAt: TOO_FAR_AHEAD })).toEqual({
      refusal: 'clock_ahead',
    })
    expect(proxy.calls).toEqual([])
    expect(stubs.error).not.toHaveBeenCalled()
  })

  it('keeps the save when the upcoming sessions could not be moved', async () => {
    stubs.progressUpcomingSessions.mockRejectedValue(new Error('with a note'))
    expect(await save(SESSION)).toMatchObject({ data: { outcome: 'saved' } })
    expect(stubs.error).toHaveBeenCalledExactlyOnceWith(
      { userId: USER, eventId: EVENT, errorName: 'Error' },
      'saveAppCheckIn: progression failed',
    )
  })
})

describe('over a stored check-in', () => {
  it.each([
    ['a yes or no', DAY, stored(null, wholeEventResults('did', 'ok'), AFTER_TAP)],
    ['a yes or no of that very tap', DAY, stored(null, wholeEventResults('did', 'ok'), TAP)],
    ['a session', SESSION, stored('gym', RESULTS, TAP)],
  ])('writes nothing when %s is there with the same content', async (_, request, row) => {
    proxy.stored = [row]
    expect(await save(request)).toMatchObject({
      data: { outcome: 'unchanged', checkIn: { checkedInAt: row[4] } },
    })
    expect(writes()).toEqual([])
    expect(stubs.progressUpcomingSessions).not.toHaveBeenCalled()
  })

  // The web calendar can untick an event and leave its check-in: a later tap ticks it again.
  it('writes the same yes or no tapped later: its moment, and the event done again', async () => {
    proxy.stored = [stored(null, wholeEventResults('did', 'ok'), BEFORE_TAP)]
    expect(await save(DAY)).toMatchObject({
      data: { outcome: 'saved', checkIn: { answer: 'did', checkedInAt: TAP } },
    })
    expect(writes()).toHaveLength(1)
    expect(writes()[0]!.params).toEqual(expect.arrayContaining([TAP, 'completed']))
  })

  it('writes the same session tapped later, as a save over itself, so no step is taken twice', async () => {
    proxy.stored = [stored('gym', RESULTS, BEFORE_TAP)]
    expect(await save(SESSION)).toMatchObject({
      data: { outcome: 'saved', checkIn: { checkedInAt: TAP } },
    })
    expect(writes()).toHaveLength(1)
    expect(stubs.progressUpcomingSessions).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        results: RESULTS,
        previous: { routeId: 'gym', results: RESULTS },
      }),
    )
  })

  it('answers the same content though the event has lost its time and its plan', async () => {
    proxy.event = event({ startAt: null, details: [] })
    proxy.stored = [stored('gym', RESULTS, TAP)]
    expect(await save(SESSION)).toMatchObject({ data: { outcome: 'unchanged' } })
  })

  it.each([
    ['a moment after the tap', AFTER_TAP],
    ['the very moment of the tap', TAP],
  ])('keeps the stored one when it is of %s', async (_, updatedAt) => {
    proxy.stored = [stored('gym', RESULTS, updatedAt)]
    expect(await save(DAY)).toEqual({
      data: {
        outcome: 'kept_newer',
        checkIn: {
          kind: 'session',
          answer: 'did',
          routeId: 'gym',
          results: RESULTS,
          checkedInAt: updatedAt,
        },
      },
    })
    expect(writes()).toEqual([])
  })

  it('writes over an older one only while it is the one it read', async () => {
    const older = [{ itemId: 'run', status: 'partial' }]
    proxy.stored = [stored('gym', older, BEFORE_TAP)]
    expect(await save(SESSION)).toMatchObject({ data: { outcome: 'saved' } })
    const [write] = writes()
    expect(write!.sql).toMatch(
      /where \("check_ins"\."user_id" = \$\d+ and "check_ins"\."updated_at" < \$\d+ and "check_ins"\."route_id" is not distinct from \$\d+ and "check_ins"\."results" = \$\d+::jsonb\) returning/,
    )
    expect(write!.params).toContain(JSON.stringify(older))
    expect(stubs.progressUpcomingSessions).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ previous: { routeId: 'gym', results: older } }),
    )
  })

  it('moves the values of a check-in it wrote over, in the zone stored for the person', async () => {
    proxy.stored = [stored(null, wholeEventResults('didnt', undefined), BEFORE_TAP)]
    stubs.storedTimeZone.mockResolvedValue('Asia/Tokyo')
    await save(DAY)
    expect(stubs.restampCheckInEntries).toHaveBeenCalledExactlyOnceWith(
      USER,
      [expect.objectContaining({ id: 'c1', occurredAt: new Date(START) })],
      NOW,
      expect.any(Function),
    )
    const readZone = stubs.restampCheckInEntries.mock.calls[0]![3] as () => Promise<string>
    expect(await readZone()).toBe('Asia/Tokyo')
    expect(stubs.storedTimeZone).toHaveBeenCalledExactlyOnceWith(USER)
  })

  it('never puts a yes or no over a session checked in item by item', async () => {
    proxy.stored = [stored('gym', RESULTS, BEFORE_TAP)]
    expect(await save(DAY)).toEqual({ refusal: 'session_check_in_exists' })
    expect(writes()).toEqual([])
  })

  it('writes over an older one it cannot read', async () => {
    proxy.stored = [stored('gym', 'broken', BEFORE_TAP)]
    expect(await save(SESSION)).toMatchObject({ data: { outcome: 'saved' } })
    expect(stubs.progressUpcomingSessions).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ previous: null }),
    )
    proxy.stored = [stored(null, 'broken', BEFORE_TAP)]
    expect(await save(DAY)).toMatchObject({ data: { outcome: 'saved' } })
    expect(writes()).toHaveLength(2)
  })

  // A fault here would have the phone send the same tap forever.
  it.each([
    [
      'a session',
      'gym',
      'completed',
      { kind: 'session', answer: 'did', routeId: 'gym', results: [] },
    ],
    ['a yes', null, 'completed', { kind: 'day', answer: 'did', note: null }],
    ['a no', null, 'pending', { kind: 'day', answer: 'didnt', note: null }],
  ] as const)(
    'keeps a newer one it cannot read, answered as %s by the event',
    async (_, routeId, status, checkIn) => {
      proxy.event = event({ status })
      for (const updatedAt of [TAP, AFTER_TAP]) {
        proxy.stored = [stored(routeId, 'broken', updatedAt)]
        const answer = await save(SESSION)
        expect(answer).toEqual({
          data: { outcome: 'kept_newer', checkIn: { ...checkIn, checkedInAt: updatedAt } },
        })
        if ('data' in answer) saveCheckInResponseSchema.parse(answer.data)
      }
      expect(stubs.reportMessage).toHaveBeenCalledTimes(2)
      expect(writes()).toEqual([])
    },
  )
})

describe('a write that finds the check-in changed', () => {
  it('decides again on what is there now', async () => {
    proxy.stored = [null, stored(null, wholeEventResults('didnt', undefined), AFTER_TAP)]
    proxy.written = [0]
    expect(await save(DAY)).toMatchObject({
      data: { outcome: 'kept_newer', checkIn: { answer: 'didnt' } },
    })
    expect(writes()).toHaveLength(1)
    expect(stubs.revalidatePath).not.toHaveBeenCalled()
  })

  it('writes over the one that got in first when that is older, and moves the sessions once', async () => {
    proxy.stored = [null, stored('gym', [RESULTS[0]], BEFORE_TAP)]
    proxy.written = [0, 1]
    expect(await save(SESSION)).toMatchObject({ data: { outcome: 'saved' } })
    expect(writes()).toHaveLength(2)
    expect(stubs.progressUpcomingSessions).toHaveBeenCalledOnce()
  })

  it('takes the start the event has inside the write, for the row and for the series', async () => {
    const moved = '2027-01-05T11:00:00.000Z'
    proxy.startInWrite = moved
    expect(await save(SESSION)).toMatchObject({ data: { outcome: 'saved' } })
    const [write] = writes()
    expect(write!.sql).toContain('"events"."start_at"')
    expect(write!.sql).toContain('"occurred_at" = excluded.occurred_at')
    expect(write!.params).not.toContain(START)
    expect(stubs.progressUpcomingSessions).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ startAt: new Date(moved) }),
    )
  })

  it('gives up after three tries', async () => {
    proxy.written = [0]
    expect(await save(DAY)).toEqual({ refusal: 'server_error' })
    expect(writes()).toHaveLength(3)
  })
})

describe('refusals', () => {
  it('answers an id that is no id, and an event it does not find, as not found', async () => {
    expect(await saveAppCheckInFor(USER, 'nope', DAY)).toEqual({ refusal: 'not_found' })
    expect(proxy.calls).toEqual([])
    proxy.event = null
    expect(await save(DAY)).toEqual({ refusal: 'not_found' })
    expect(writes()).toEqual([])
  })

  it('refuses an event with no start', async () => {
    proxy.event = event({ startAt: null })
    expect(await save(DAY)).toEqual({ refusal: 'no_start_time' })
  })

  it.each([
    ['the event has no plan', [], SESSION],
    ['the plan has no such route', DETAILS, { ...SESSION, routeId: 'home' }],
    [
      'an item is not on the route',
      DETAILS,
      { ...SESSION, results: [{ itemId: 'row', status: 'done' as const }] },
    ],
  ])('refuses a session when %s', async (_, details, request) => {
    proxy.event = event({ details })
    expect(await save(request)).toEqual({ refusal: 'plan_mismatch' })
    expect(writes()).toEqual([])
  })

  it('answers a fault when the write fails, naming the error only, and still moves the values', async () => {
    proxy.stored = [stored(null, wholeEventResults('didnt', undefined), BEFORE_TAP)]
    proxy.writeError = new TypeError('with a note')
    expect(await save(DAY)).toEqual({ refusal: 'server_error' })
    expect(stubs.restampCheckInEntries).toHaveBeenCalledOnce()
    expect(stubs.error).toHaveBeenCalledExactlyOnceWith(
      { userId: USER, eventId: EVENT, errorName: 'TypeError' },
      'saveAppCheckIn failed',
    )
    expect(stubs.progressUpcomingSessions).not.toHaveBeenCalled()
  })
})
