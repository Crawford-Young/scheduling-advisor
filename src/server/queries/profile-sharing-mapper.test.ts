import { describe, expect, it, vi, beforeEach } from 'vitest'

// cybond-specs#8: the block mapper (`toSharedBlock`) must be safe on its own,
// not only because the stored list was validated upstream. parseStoredDetails
// is replaced by a pass-through here so the mapper receives raw, hostile
// blocks: an unknown kind, an extra key inside a plan, an extra key on a
// checklist item, an invalid plan.

const mockWhereResolve = vi.fn()

vi.mock('@/db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          then: (resolve: (v: unknown) => void, reject: (r: unknown) => void) =>
            mockWhereResolve().then(resolve, reject),
        })),
      })),
    })),
  },
}))
vi.mock('@/db/schema', () => ({
  eventSeries: {},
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
  getTableColumns: (table: object) => table,
  eq: vi.fn(),
  and: vi.fn(),
  or: vi.fn(),
  ilike: vi.fn(),
  isNotNull: vi.fn(),
  gt: vi.fn(),
  gte: vi.fn(),
  lt: vi.fn(),
  ne: vi.fn(),
}))
vi.mock('@/server/queries/friends', () => ({ getFriendshipBetween: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn(), reportError: vi.fn() }))
vi.mock('@/lib/schemas/detail-blocks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/schemas/detail-blocks')>()),
  parseStoredDetails: (value: unknown) => value ?? [],
}))

const PLAN = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [{ id: 'sq', name: 'Squat', dose: { kind: 'duration', minutes: 5 }, cues: [] }],
    },
  ],
}

function makeRow(details: unknown): Record<string, unknown> {
  return {
    id: 'evt-1',
    title: 'T',
    description: null,
    location: null,
    startAt: new Date(2026, 6, 20, 9),
    endAt: new Date(2026, 6, 20, 10),
    allDay: false,
    status: 'pending',
    color: null,
    visibility: 'public',
    locationVisible: false,
    descriptionVisible: false,
    details,
  }
}

async function details(raw: unknown): Promise<unknown[]> {
  const { getFriendshipBetween } = await import('@/server/queries/friends')
  vi.mocked(getFriendshipBetween).mockResolvedValue(null)
  mockWhereResolve.mockResolvedValue([makeRow(raw)])
  const { getProfileWeekEvents } = await import('./profile')
  const result = await getProfileWeekEvents('viewer', 'owner', '2026-07-19', 'UTC')
  return (result[0] as unknown as { details: unknown[] }).details
}

beforeEach(() => vi.clearAllMocks())

describe('toSharedBlock (via getProfileWeekEvents, raw blocks)', () => {
  it('maps an unknown kind to nothing, and forwards none of its fields', async () => {
    const out = await details([
      { id: 'm', kind: 'mystery', shared: true, secret: 'MYSTERY-SECRET' },
      { id: 'n1', kind: 'note', text: 'ok', shared: true },
    ])
    expect(out).toEqual([{ id: 'n1', kind: 'note', text: 'ok' }])
    expect(JSON.stringify(out)).not.toContain('MYSTERY-SECRET')
  })

  it('forwards no extra key on a note, link or checklist (field by field)', async () => {
    const out = await details([
      { id: 'n1', kind: 'note', text: 'hi', shared: true, extra: 'NOTE-EXTRA' },
      {
        id: 'l1',
        kind: 'link',
        label: 'L',
        url: 'https://example.com/',
        shared: true,
        extra: 'LINK-EXTRA',
      },
      {
        id: 'c1',
        kind: 'checklist',
        label: 'C',
        shared: true,
        extra: 'LIST-EXTRA',
        items: [{ id: 'i1', text: 'a', done: true, extra: 'ITEM-EXTRA' }],
      },
    ])
    expect(out).toEqual([
      { id: 'n1', kind: 'note', text: 'hi' },
      { id: 'l1', kind: 'link', label: 'L', url: 'https://example.com/' },
      { id: 'c1', kind: 'checklist', label: 'C', items: [{ text: 'a', done: true }] },
    ])
    expect(JSON.stringify(out)).not.toMatch(/EXTRA/)
  })

  it('re-parses a shared exercise plan: valid plan forwarded in full', async () => {
    const out = await details([{ id: 'x1', kind: 'exercise', plan: PLAN, shared: true }])
    expect(out).toEqual([{ id: 'x1', kind: 'exercise', plan: PLAN }])
  })

  it('repairs a plan whose only flaw is a diagram, as every stored read does', async () => {
    const { reportMessage } = await import('@/lib/report-error')
    const item = { ...PLAN.routes[0]!.items[0]!, diagram: { shapes: [{ kind: 'blob' }] } }
    const plan = { routes: [{ ...PLAN.routes[0]!, items: [item] }] }
    const out = await details([{ id: 'x1', kind: 'exercise', plan, shared: true }])
    expect(out).toEqual([{ id: 'x1', kind: 'exercise', plan: PLAN }])
    expect(reportMessage).toHaveBeenCalledWith(
      'Dropped an invalid diagram from a shared plan at routes[0].items[0].diagram',
    )
  })

  it('an extra key stored inside the plan is NOT forwarded (the strict re-parse drops the block)', async () => {
    const out = await details([
      { id: 'x1', kind: 'exercise', plan: { ...PLAN, leak: 'PLAN-LEAK' }, shared: true },
    ])
    // Pins the strict re-parse in toSharedBlock: parseStoredDetails is a
    // pass-through here, so nothing upstream rejects the key; the strict
    // sessionPlanSchema rejects (never strips) it, so the block goes.
    expect(out).toEqual([])
    expect(JSON.stringify(out)).not.toContain('PLAN-LEAK')
  })

  it('a plan that fails the strict parse yields no block', async () => {
    const out = await details([
      { id: 'x1', kind: 'exercise', plan: { routes: [] }, shared: true },
      { id: 'n1', kind: 'note', text: 'kept', shared: true },
    ])
    expect(out).toEqual([{ id: 'n1', kind: 'note', text: 'kept' }])
  })

  it('sends a shared plan without the marks of items set by hand', async () => {
    const item = {
      id: 'sq',
      name: 'Squat',
      dose: { kind: 'duration', minutes: 5 },
      cues: ['Slow'],
    }
    const planOf = (stored: unknown) => ({
      routes: [{ id: 'main', name: 'Main', items: [stored] }],
    })

    const out = await details([
      { id: 'x1', kind: 'exercise', plan: planOf({ ...item, edited: true }), shared: true },
    ])

    expect(out).toStrictEqual([{ id: 'x1', kind: 'exercise', plan: planOf(item) }])
  })

  it('a hostile extra key deep inside a plan item is not forwarded', async () => {
    const plan = {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: [
            {
              id: 'sq',
              name: 'Squat',
              dose: { kind: 'duration', minutes: 5 },
              cues: [],
              zzz: 'ITEM-LEAK',
            },
          ],
        },
      ],
    }
    const out = await details([{ id: 'x1', kind: 'exercise', plan, shared: true }])
    expect(JSON.stringify(out)).not.toContain('ITEM-LEAK')
  })

  it('a block with no shared flag is dropped', async () => {
    const out = await details([{ id: 'n2', kind: 'note', text: 'MISSING' }])
    expect(out).toEqual([])
  })
})
