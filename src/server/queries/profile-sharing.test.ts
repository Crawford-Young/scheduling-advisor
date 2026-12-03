import { describe, expect, it, vi, beforeEach } from 'vitest'

// cybond-specs#8: per-detail visibility in getProfileWeekEvents (the only
// cross-user event query). Expected shapes are written from the spec, never
// from the mapper's output.

const mockWhereResolve = vi.fn()
const mockWhere = vi.fn()
const mockFrom = vi.fn()
const mockSelect = vi.fn()

vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  users: { id: Symbol('users.id') },
  events: {
    id: Symbol('events.id'),
    userId: Symbol('events.userId'),
    startAt: Symbol('events.startAt'),
    endAt: Symbol('events.endAt'),
    visibility: Symbol('events.visibility'),
  },
}))
vi.mock('drizzle-orm', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  or: vi.fn(),
  ilike: vi.fn(),
  isNotNull: vi.fn(),
  gte: vi.fn(),
  lt: vi.fn(),
  ne: vi.fn(),
}))
vi.mock('@/server/queries/friends', () => ({ getFriendshipBetween: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn(), reportError: vi.fn() }))

const OWNER_ID = 'owner-1'
const VIEWER_ID = 'viewer-9'
const WEEK_START = '2026-07-19'

const PLAN = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [{ id: 'sq', name: 'Squat', dose: { kind: 'duration', minutes: 5 }, cues: [] }],
    },
  ],
}

const SECRET_LOCATION = 'LOC-SECRET-Room-4'
const SECRET_DESCRIPTION = 'DESC-SECRET-daily-sync'
const HIDDEN_NOTE_TEXT = 'HIDDEN-NOTE-TEXT'
const HIDDEN_CHECKLIST_ITEM = 'HIDDEN-CHECKLIST-ITEM'
const HIDDEN_LINK_LABEL = 'HIDDEN-LINK-LABEL'
const UNKNOWN_COLUMN_VALUE = 'UNKNOWN-COLUMN-VALUE'

const SHARED_NOTE = { id: 'n1', kind: 'note', text: 'Shared note text', shared: true }
const HIDDEN_NOTE = { id: 'n2', kind: 'note', text: HIDDEN_NOTE_TEXT, shared: false }
const LEGACY_NOTE = { id: 'n3', kind: 'note', text: 'Legacy note no flag' } // pre-#8 row: no key
const SHARED_CHECKLIST = {
  id: 'c1',
  kind: 'checklist',
  label: 'Bring',
  shared: true,
  items: [
    { id: 'i1', text: 'Passport', done: true },
    { id: 'i2', text: 'Water', done: false },
  ],
}
const HIDDEN_CHECKLIST = {
  id: 'c2',
  kind: 'checklist',
  label: 'Hidden list',
  shared: false,
  items: [{ id: 'i3', text: HIDDEN_CHECKLIST_ITEM, done: false }],
}
const SHARED_LINK = {
  id: 'l1',
  kind: 'link',
  label: 'Agenda',
  url: 'https://example.com/agenda',
  shared: true,
}
const HIDDEN_LINK = {
  id: 'l2',
  kind: 'link',
  label: HIDDEN_LINK_LABEL,
  url: 'https://example.com/hidden',
  shared: false,
}
const SHARED_EXERCISE = { id: 'x1', kind: 'exercise', plan: PLAN, shared: true }

function makeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'evt-1',
    title: 'Team standup',
    description: SECRET_DESCRIPTION,
    location: SECRET_LOCATION,
    startAt: new Date(2026, 6, 20, 9, 0, 0),
    endAt: new Date(2026, 6, 20, 9, 30, 0),
    allDay: false,
    status: 'pending',
    color: 'blue',
    visibility: 'public',
    seriesId: 'ser-1',
    tracked: true,
    weeklyTarget: 3,
    locationVisible: false,
    descriptionVisible: false,
    details: [],
    unknownColumn: UNKNOWN_COLUMN_VALUE,
    ...overrides,
  }
}

type Viewer = 'owner' | 'friend' | 'non-friend' | 'pending'

async function run(
  viewer: Viewer,
  rows: readonly Record<string, unknown>[],
): Promise<readonly Record<string, unknown>[]> {
  const { getFriendshipBetween } = await import('@/server/queries/friends')
  if (viewer === 'friend') {
    vi.mocked(getFriendshipBetween).mockResolvedValue({ status: 'accepted' } as never)
  } else if (viewer === 'pending') {
    vi.mocked(getFriendshipBetween).mockResolvedValue({ status: 'pending' } as never)
  } else {
    vi.mocked(getFriendshipBetween).mockResolvedValue(null)
  }
  mockWhereResolve.mockResolvedValue(rows)
  const { getProfileWeekEvents } = await import('./profile')
  const viewerId = viewer === 'owner' ? OWNER_ID : VIEWER_ID
  return (await getProfileWeekEvents(viewerId, OWNER_ID, WEEK_START)) as never
}

beforeEach(() => {
  vi.clearAllMocks()
  mockWhere.mockReturnValue({
    then: (resolve: (v: unknown) => void, reject: (r: unknown) => void) =>
      mockWhereResolve().then(resolve, reject),
  })
  mockFrom.mockReturnValue({ where: mockWhere })
  mockSelect.mockReturnValue({ from: mockFrom })
})

function fullShape(row: Record<string, unknown>, extra: Record<string, unknown>) {
  return {
    kind: 'public',
    id: row.id,
    title: row.title,
    startAt: row.startAt,
    endAt: row.endAt,
    allDay: false,
    color: 'blue',
    completed: false,
    ...extra,
  }
}

function busyShape(row: Record<string, unknown>) {
  return { kind: 'busy', id: row.id, startAt: row.startAt, endAt: row.endAt }
}

const ALL_BLOCKS = [
  SHARED_NOTE,
  HIDDEN_NOTE,
  LEGACY_NOTE,
  SHARED_CHECKLIST,
  HIDDEN_CHECKLIST,
  SHARED_LINK,
  HIDDEN_LINK,
  SHARED_EXERCISE,
]

const EXPECTED_SHARED_BLOCKS = [
  { id: 'n1', kind: 'note', text: 'Shared note text' },
  {
    id: 'c1',
    kind: 'checklist',
    label: 'Bring',
    items: [
      { text: 'Passport', done: true },
      { text: 'Water', done: false },
    ],
  },
  { id: 'l1', kind: 'link', label: 'Agenda', url: 'https://example.com/agenda' },
  { id: 'x1', kind: 'exercise', plan: PLAN },
]

describe('getProfileWeekEvents — event level x viewer resolution (flags all off)', () => {
  // Spec: flags apply only where the event level already gives the full shape.
  const CASES: readonly (readonly [string, Viewer, 'full' | 'busy'])[] = [
    ['public', 'friend', 'full'],
    ['public', 'non-friend', 'full'],
    ['public', 'pending', 'full'],
    ['friends', 'friend', 'full'],
    ['friends', 'non-friend', 'busy'],
    ['friends', 'pending', 'busy'],
    ['busy', 'friend', 'busy'],
    ['busy', 'non-friend', 'busy'],
    ['busy', 'pending', 'busy'],
  ]

  it.each(CASES)(
    '%s row, %s viewer -> %s, flags off hide location/description/blocks',
    async (visibility, viewer, expected) => {
      const row = makeRow({ visibility, details: ALL_BLOCKS })
      const result = await run(viewer, [row])

      if (expected === 'busy') {
        expect(result).toEqual([busyShape(row)])
      } else {
        expect(result).toEqual([
          fullShape(row, { location: null, description: null, details: EXPECTED_SHARED_BLOCKS }),
        ])
      }
      const json = JSON.stringify(result)
      expect(json).not.toContain(SECRET_LOCATION)
      expect(json).not.toContain(SECRET_DESCRIPTION)
      expect(json).not.toContain(HIDDEN_NOTE_TEXT)
      expect(json).not.toContain(HIDDEN_CHECKLIST_ITEM)
      expect(json).not.toContain(HIDDEN_LINK_LABEL)
      expect(json).not.toContain('Legacy note no flag')
      expect(json).not.toContain(UNKNOWN_COLUMN_VALUE)
    },
  )
})

describe('getProfileWeekEvents — location and description flags', () => {
  const FLAGS: readonly (readonly [boolean, boolean])[] = [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ]
  const VIEWERS: readonly Viewer[] = ['friend', 'non-friend', 'pending']

  it.each(FLAGS)('public row, locationVisible=%s descriptionVisible=%s', async (loc, desc) => {
    for (const viewer of VIEWERS) {
      const row = makeRow({ locationVisible: loc, descriptionVisible: desc })
      const result = await run(viewer, [row])
      expect(result).toEqual([
        fullShape(row, {
          location: loc ? SECRET_LOCATION : null,
          description: desc ? SECRET_DESCRIPTION : null,
          details: [],
        }),
      ])
      const json = JSON.stringify(result)
      if (!loc) expect(json).not.toContain(SECRET_LOCATION)
      if (!desc) expect(json).not.toContain(SECRET_DESCRIPTION)
    }
  })

  it.each(FLAGS)(
    'friends row, accepted friend, locationVisible=%s descriptionVisible=%s',
    async (loc, desc) => {
      const row = makeRow({ visibility: 'friends', locationVisible: loc, descriptionVisible: desc })
      const result = await run('friend', [row])
      expect(result).toEqual([
        fullShape(row, {
          location: loc ? SECRET_LOCATION : null,
          description: desc ? SECRET_DESCRIPTION : null,
          details: [],
        }),
      ])
    },
  )

  it.each(FLAGS)(
    'friends row, non-friend/pending stays busy whatever the flags (%s, %s)',
    async (loc, desc) => {
      for (const viewer of ['non-friend', 'pending'] as const) {
        const row = makeRow({
          visibility: 'friends',
          locationVisible: loc,
          descriptionVisible: desc,
          details: ALL_BLOCKS,
        })
        const result = await run(viewer, [row])
        expect(result).toEqual([busyShape(row)])
        expect(JSON.stringify(result)).not.toContain(SECRET_LOCATION)
      }
    },
  )

  it.each(FLAGS)('busy row never shows location/description/blocks (%s, %s)', async (loc, desc) => {
    for (const viewer of ['friend', 'non-friend'] as const) {
      const row = makeRow({
        visibility: 'busy',
        locationVisible: loc,
        descriptionVisible: desc,
        details: ALL_BLOCKS,
      })
      const result = await run(viewer, [row])
      expect(result).toEqual([busyShape(row)])
      const json = JSON.stringify(result)
      expect(json).not.toContain(SECRET_LOCATION)
      expect(json).not.toContain(SECRET_DESCRIPTION)
      expect(json).not.toContain('Shared note text')
    }
  })

  it('a null location with the flag on stays null (never undefined)', async () => {
    const row = makeRow({ location: null, locationVisible: true })
    const result = await run('non-friend', [row])
    expect(result[0]).toHaveProperty('location', null)
  })
})

describe('getProfileWeekEvents — blocks', () => {
  it('exposes only shared blocks, in stored order, with exact per-kind shapes', async () => {
    const row = makeRow({ details: ALL_BLOCKS })
    const result = await run('friend', [row])
    const details = (result[0] as { details: unknown }).details
    expect(details).toEqual(EXPECTED_SHARED_BLOCKS)
  })

  it('checklist items carry only text and done (no ids)', async () => {
    const result = await run('non-friend', [makeRow({ details: [SHARED_CHECKLIST] })])
    const block = (result[0] as { details: Record<string, unknown>[] }).details[0]!
    for (const item of block.items as Record<string, unknown>[]) {
      expect(Object.keys(item).sort()).toEqual(['done', 'text'])
    }
  })

  it('no block carries a shared key in the cross-user shape', async () => {
    const result = await run('non-friend', [makeRow({ details: ALL_BLOCKS })])
    for (const block of (result[0] as { details: Record<string, unknown>[] }).details) {
      expect('shared' in block).toBe(false)
    }
  })

  it('a block stored before #8 (no shared key) is treated as not shared', async () => {
    const result = await run('non-friend', [makeRow({ details: [LEGACY_NOTE] })])
    expect((result[0] as { details: unknown }).details).toEqual([])
  })

  it('a shared exercise block exposes the full plan', async () => {
    const result = await run('friend', [makeRow({ details: [SHARED_EXERCISE] })])
    expect((result[0] as { details: unknown }).details).toEqual([
      { id: 'x1', kind: 'exercise', plan: PLAN },
    ])
  })

  it('an extra key stored inside a shared plan is never forwarded', async () => {
    const poisoned = {
      ...SHARED_EXERCISE,
      plan: { ...PLAN, leak: 'PLAN-EXTRA-KEY-VALUE' },
    }
    const result = await run('non-friend', [makeRow({ details: [poisoned] })])
    expect(JSON.stringify(result)).not.toContain('PLAN-EXTRA-KEY-VALUE')
    expect(JSON.stringify(result)).not.toContain('leak')
  })

  it('an unknown column on the row is never forwarded, for every viewer', async () => {
    for (const viewer of ['owner', 'friend', 'non-friend'] as const) {
      const result = await run(viewer, [makeRow()])
      expect(JSON.stringify(result)).not.toContain(UNKNOWN_COLUMN_VALUE)
      expect(JSON.stringify(result)).not.toContain('unknownColumn')
    }
  })

  it('an invalid stored list yields no blocks, never a throw', async () => {
    const result = await run('non-friend', [
      makeRow({ details: [{ id: 'x', kind: 'mystery', shared: true, secret: 'MYSTERY-SECRET' }] }),
    ])
    expect((result[0] as { details: unknown }).details).toEqual([])
    expect(JSON.stringify(result)).not.toContain('MYSTERY-SECRET')
  })

  it('a null details value (pre-migration row) yields no blocks', async () => {
    const result = await run('non-friend', [makeRow({ details: null })])
    expect((result[0] as { details: unknown }).details).toEqual([])
  })
})

describe('getProfileWeekEvents — owner', () => {
  it('sees location, description and every block regardless of flags and visibility', async () => {
    for (const visibility of ['public', 'friends', 'busy', 'private']) {
      const row = makeRow({ visibility, details: ALL_BLOCKS })
      const result = await run('owner', [row])
      expect(result).toEqual([
        fullShape(row, {
          location: SECRET_LOCATION,
          description: SECRET_DESCRIPTION,
          details: expect.any(Array),
        }),
      ])
      const details = (result[0] as { details: { id: string }[] }).details
      expect(details.map((b) => b.id)).toEqual(['n1', 'n2', 'n3', 'c1', 'c2', 'l1', 'l2', 'x1'])
      expect(JSON.stringify(result)).toContain(HIDDEN_NOTE_TEXT)
      expect(JSON.stringify(result)).not.toContain(UNKNOWN_COLUMN_VALUE)
    }
  })
})
