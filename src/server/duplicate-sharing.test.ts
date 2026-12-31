import { beforeEach, describe, expect, it, vi } from 'vitest'

// A Duplicate's copy shares no more than its source does when the copy is
// created: each of the three fields is the stricter of the requested value and
// the source's stored one. The source is read by id AND the caller's userId,
// so another user's event, or one that is gone, caps the copy at private with
// both switches off. The db is mocked: the read's rows are what the test says
// Postgres returned for that WHERE (tests/integration/duplicate-sharing.pg.test.ts
// runs it for real).

const mockWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())

vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    visibility: 'events.visibility',
    locationVisible: 'events.locationVisible',
    descriptionVisible: 'events.descriptionVisible',
  },
  calendarPrefs: { userId: 'calendarPrefs.userId' },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  inArray: vi.fn((col: unknown, val: unknown) => ({ op: 'inArray', col, val })),
}))

import type { Visibility } from '@/lib/schemas/visibility'
import {
  SHARES_NOTHING,
  capAtSources,
  capSharing,
  cappedCopy,
  createSharingFor,
} from '@/server/duplicate-sharing'
import type { ResolvedSharing } from '@/server/sharing-defaults'

const USER = 'user-a'
const SOURCE_ID = '11111111-2222-4333-8444-555555555555'
const OTHER_SOURCE_ID = '66666666-7777-4888-8999-000000000000'

const OPEN: ResolvedSharing = {
  visibility: 'public',
  locationVisible: true,
  descriptionVisible: true,
}

function stored(id: string, sharing: ResolvedSharing): Record<string, unknown> {
  return { id, ...sharing }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockWhere.mockResolvedValue([])
  mockFrom.mockReturnValue({ where: mockWhere })
  mockSelect.mockReturnValue({ from: mockFrom })
})

describe('capSharing', () => {
  const LOOSEST_FIRST: readonly Visibility[] = ['public', 'friends', 'busy', 'private']
  const pairs = LOOSEST_FIRST.flatMap((wanted, w) =>
    LOOSEST_FIRST.map((cap, c) => [wanted, cap, LOOSEST_FIRST[Math.max(w, c)]!] as const),
  )

  it.each(pairs)('asked %s, source %s: the copy is %s', (wanted, cap, expected) => {
    const capped = capSharing({ ...OPEN, visibility: wanted }, { ...OPEN, visibility: cap })
    expect(capped.visibility).toBe(expected)
  })

  it.each([
    ['locationVisible', true, false, false],
    ['locationVisible', false, true, false],
    ['locationVisible', true, true, true],
    ['descriptionVisible', true, false, false],
    ['descriptionVisible', false, true, false],
    ['descriptionVisible', true, true, true],
  ] as const)('%s asked %s, source %s: the copy has %s', (field, wanted, cap, expected) => {
    const capped = capSharing({ ...OPEN, [field]: wanted }, { ...OPEN, [field]: cap })
    expect(capped[field]).toBe(expected)
    // The other switch is left as it was asked.
    const other = field === 'locationVisible' ? 'descriptionVisible' : 'locationVisible'
    expect(capped[other]).toBe(true)
  })
})

describe('createSharingFor', () => {
  it('reads no source for a create that is no duplicate', async () => {
    expect(await createSharingFor(USER, OPEN)).toEqual(OPEN)
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it("caps each field at the source's stored sharing", async () => {
    mockWhere.mockResolvedValueOnce([
      stored(SOURCE_ID, {
        visibility: 'friends',
        locationVisible: false,
        descriptionVisible: true,
      }),
    ])

    const sharing = await createSharingFor(USER, { ...OPEN, duplicateOf: SOURCE_ID })

    expect(sharing).toEqual({
      visibility: 'friends',
      locationVisible: false,
      descriptionVisible: true,
    })
  })

  it('never loosens what was asked to the source', async () => {
    mockWhere.mockResolvedValueOnce([stored(SOURCE_ID, OPEN)])
    const asked: ResolvedSharing = {
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: false,
    }

    expect(await createSharingFor(USER, { ...asked, duplicateOf: SOURCE_ID })).toEqual(asked)
  })

  it("reads the source by id and the caller's own userId only", async () => {
    await createSharingFor(USER, { ...OPEN, duplicateOf: SOURCE_ID })

    expect(mockFrom).toHaveBeenCalledWith(expect.objectContaining({ id: 'events.id' }))
    expect(mockWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.userId', val: USER },
        { op: 'inArray', col: 'events.id', val: [SOURCE_ID] },
      ],
    })
  })

  it("shares nothing for another user's event: the scoped read finds no row", async () => {
    // Postgres holds this id under another user; the WHERE above leaves it out.
    mockWhere.mockResolvedValueOnce([])

    expect(await createSharingFor(USER, { ...OPEN, duplicateOf: OTHER_SOURCE_ID })).toEqual(
      SHARES_NOTHING,
    )
  })

  it('shares nothing for a source that no longer exists', async () => {
    expect(await createSharingFor(USER, { ...OPEN, duplicateOf: SOURCE_ID })).toEqual(
      SHARES_NOTHING,
    )
  })

  it('shares nothing for an unknown source (a malformed id), with no read', async () => {
    expect(await createSharingFor(USER, { ...OPEN, duplicateOf: null })).toEqual(SHARES_NOTHING)
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('is private with both switches off', () => {
    expect(SHARES_NOTHING).toEqual({
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
    })
  })
})

describe('cappedCopy', () => {
  it.each([
    ['no duplicate', { title: 'Swim', ...OPEN }],
    ['not an object', 'x'],
    ['sharing no create takes', { ...OPEN, visibility: 'all', duplicateOf: SOURCE_ID }],
  ])('leaves an input that is %s as it is, with no read', async (_, input) => {
    expect(await cappedCopy(USER, input)).toBe(input)
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it("caps a duplicate at its source's stored sharing and leaves the rest", async () => {
    const source: ResolvedSharing = { ...OPEN, visibility: 'busy', locationVisible: false }
    mockWhere.mockResolvedValueOnce([stored(SOURCE_ID, source)])
    const input = { title: 'Swim', ...OPEN, duplicateOf: SOURCE_ID }
    expect(await cappedCopy(USER, input)).toEqual({ ...input, ...source })
  })
})

describe('capAtSources', () => {
  it('caps each create at its own source, in one read of the distinct ids', async () => {
    mockWhere.mockResolvedValueOnce([
      stored(SOURCE_ID, { visibility: 'busy', locationVisible: true, descriptionVisible: false }),
      stored(OTHER_SOURCE_ID, OPEN),
    ])
    const creates = [
      { label: 'a', sharing: OPEN, duplicateOf: SOURCE_ID },
      { label: 'b', sharing: OPEN, duplicateOf: SOURCE_ID },
      { label: 'c', sharing: OPEN, duplicateOf: OTHER_SOURCE_ID },
      { label: 'd', sharing: OPEN, duplicateOf: null },
      { label: 'e', sharing: OPEN },
    ]

    const capped = await capAtSources(USER, creates)

    expect(mockSelect).toHaveBeenCalledTimes(1)
    expect(mockWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.userId', val: USER },
        { op: 'inArray', col: 'events.id', val: [SOURCE_ID, OTHER_SOURCE_ID] },
      ],
    })
    const busy = { visibility: 'busy', locationVisible: true, descriptionVisible: false }
    expect(capped).toEqual([
      { label: 'a', sharing: busy, duplicateOf: SOURCE_ID },
      { label: 'b', sharing: busy, duplicateOf: SOURCE_ID },
      { label: 'c', sharing: OPEN, duplicateOf: OTHER_SOURCE_ID },
      { label: 'd', sharing: SHARES_NOTHING, duplicateOf: null },
      { label: 'e', sharing: OPEN },
    ])
  })

  it('reads nothing when no create names a source', async () => {
    const creates = [{ sharing: OPEN }, { sharing: OPEN, duplicateOf: null }]

    expect(await capAtSources(USER, creates)).toEqual([
      { sharing: OPEN },
      { sharing: SHARES_NOTHING, duplicateOf: null },
    ])
    expect(mockSelect).not.toHaveBeenCalled()
  })
})
