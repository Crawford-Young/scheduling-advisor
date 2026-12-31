import { describe, it, expect, vi, beforeEach } from 'vitest'
import { type z } from 'zod'

// Refs Crawford-Young/cybond-specs#51. Cy's updateEvent and deleteEvent name
// the event as the user identified it (its title and its start as the context
// line shows it, in the user's zone) beside the id. A repeating event lists as
// near-identical lines, so a copied id can point at the wrong one: when the
// stored row does not match what the model said, nothing is written and the
// answer names the event the id really is. Since cybond-specs#52 the model
// names it by the turn's short ref, which the tools resolve to the id.

const mockLimit = vi.hoisted(() => vi.fn())
const mockOrderBy = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() =>
  vi.fn().mockReturnValue({ limit: mockLimit, orderBy: mockOrderBy }),
)
const mockFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

vi.mock('@/db', () => ({ db: { select: mockSelect } }))
// The Retry guard is tools-retry.test.ts's concern; its reads need the whole schema.
vi.mock('@/server/chat-retry-guard', () => ({}))
vi.mock('@/server/chat-series-changes', () => ({ listWeekSeries: async () => [] }))
vi.mock('@/db/schema', () => ({
  eventSeries: {},
  events: {
    id: 'events.id',
    userId: 'events.userId',
    title: 'events.title',
    startAt: 'events.startAt',
    allDay: 'events.allDay',
    details: 'events.details',
    fixed: 'events.fixed',
  },
}))
vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gte: vi.fn(),
  lt: vi.fn(),
  asc: vi.fn(),
}))
vi.mock('@/server/queries/series', () => ({ getSeriesForUser: vi.fn() }))
vi.mock('@/server/queries/events', () => ({ getUserEventsFor: vi.fn() }))
vi.mock('@/server/queries/cy-goals', () => ({ getCyGoals: vi.fn(), getCyMeasure: vi.fn() }))
vi.mock('@/server/queries/cy-templates', () => ({
  getCyTemplates: vi.fn(),
  applyCyTemplate: vi.fn(),
}))
vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/server/core/events', () => ({ createEventFor: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn(async () => 'ok') }))
vi.mock('@/server/core/create-events', () => ({ createEventsFor: vi.fn() }))
vi.mock('@/server/chat-event-writes', () => ({
  CHAT_FIXED_REFUSAL: 'That event is fixed; you can change it yourself.',
  CHAT_GOAL_DONE_REFUSAL: 'That event marks one of your goals as done.',
  updateChatEvent: vi.fn(),
  deleteChatEvent: vi.fn(),
}))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))
vi.mock('@/server/sharing-defaults', () => ({
  getSharingDefaults: vi.fn().mockResolvedValue({ visibility: 'private', shareDetails: false }),
}))
vi.mock('next/server', () => ({ after: vi.fn() }))
vi.mock('@/server/google-import/runs', () => ({ syncIfStale: vi.fn() }))

import { updateChatEvent, deleteChatEvent } from '@/server/chat-event-writes'
import { createEventFor } from '@/server/core/events'
import { buildChatTools, type ChatToolSet } from '@/lib/chat/tools'
import { createTurnRefs, type TurnRefs } from '@/lib/chat/turn-refs'

const USER = 'u1'
const ZONE = 'America/New_York'
const REQUEST_STARTED_MS = Date.parse('2026-06-08T12:00:00Z')
// The writes run only in a request whose latest user turn is an older card's
// [CONFIRM] line; these suites test what happens once that gate is open.
const CONFIRM = { legacyConfirm: true, confirmed: [] }
// Two occurrences of one made-up repeating event, Monday and Tuesday at 07:00 New York time.
const MONDAY_RUN_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const TUESDAY_RUN_ID = '1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e'
// Their refs in this turn's table, as their context lines show them.
const MONDAY_RUN_REF = 'e1'
const TUESDAY_RUN_REF = 'e2'
const MONDAY_RUN = { title: 'Morning run', startAt: new Date('2026-06-08T11:00:00Z') }
const TUESDAY_RUN = { title: 'Morning run', startAt: new Date('2026-06-09T11:00:00Z') }
const NOTE = { id: 'n1', kind: 'note', text: 'Bring water' }

type ToolExecute = (params: unknown, options: unknown) => Promise<unknown>

/** The request's one ref table, as its context block left it: Monday's run e1, Tuesday's e2. */
let refs: TurnRefs

function execute(name: keyof ChatToolSet, params: unknown): Promise<unknown> {
  const all = buildChatTools(USER, ZONE, REQUEST_STARTED_MS, refs, CONFIRM)
  return (all[name].execute as ToolExecute)(params, {})
}

/** The one owner-scoped row the target read answers with. */
function stored(row: { title: string; startAt: Date | null }, extra = {}): void {
  mockLimit.mockResolvedValueOnce([{ allDay: false, fixed: false, details: [], ...row, ...extra }])
}

beforeEach(() => {
  vi.clearAllMocks()
  refs = createTurnRefs()
  refs.events.refFor(MONDAY_RUN_ID)
  refs.events.refFor(TUESDAY_RUN_ID)
})

describe('updateEvent checks its target before writing', () => {
  it('refuses the Tuesday run when the user named the Monday one, and names the stored event', async () => {
    stored(TUESDAY_RUN)

    const result = await execute('updateEvent', {
      id: TUESDAY_RUN_REF,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
      startAt: '2026-06-08T12:00:00.000Z',
    })

    expect(updateChatEvent).not.toHaveBeenCalled()
    const error = (result as { error: string }).error
    expect(error).toContain('Morning run')
    expect(error).toContain('2026-06-09')
    expect(error).toContain('07:00')
    expect(error).toMatch(/nothing was changed/i)
  })

  it('refuses a different title on the same day and time', async () => {
    stored({ title: 'Dentist', startAt: MONDAY_RUN.startAt })

    const result = await execute('updateEvent', {
      id: MONDAY_RUN_REF,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
      title: 'Evening run',
    })

    expect(updateChatEvent).not.toHaveBeenCalled()
    expect((result as { error: string }).error).toContain('Dentist')
  })

  it('reads the target scoped to the caller', async () => {
    stored(MONDAY_RUN)
    vi.mocked(updateChatEvent).mockResolvedValueOnce({ error: 'Not found' })

    await execute('updateEvent', {
      id: MONDAY_RUN_REF,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
      title: 'Long run',
    })

    expect(mockWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.id', val: MONDAY_RUN_ID },
        { op: 'eq', col: 'events.userId', val: USER },
      ],
    })
    expect(mockLimit).toHaveBeenCalledWith(1)
  })

  it('writes when the title and the start match, ignoring case and spacing in the title', async () => {
    stored(MONDAY_RUN)
    vi.mocked(updateChatEvent).mockResolvedValueOnce({ error: 'Not found' })

    await execute('updateEvent', {
      id: MONDAY_RUN_REF,
      expectedTitle: '  morning   RUN ',
      expectedStart: '2026-06-08 07:00',
      title: 'Long run',
    })

    // The expectations are the tool's own check: they never reach the write.
    expect(updateChatEvent).toHaveBeenCalledWith(USER, { id: MONDAY_RUN_ID, title: 'Long run' })
  })

  it('checks the target before appending details', async () => {
    stored(TUESDAY_RUN)

    const result = await execute('updateEvent', {
      id: TUESDAY_RUN_REF,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
      addDetails: [NOTE],
    })

    expect(updateChatEvent).not.toHaveBeenCalled()
    expect((result as { error: string }).error).toContain('2026-06-09')
  })

  it('answers Not found, writing nothing, for an event that is not the caller’s', async () => {
    mockLimit.mockResolvedValueOnce([])

    const result = await execute('updateEvent', {
      id: MONDAY_RUN_REF,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
      title: 'Long run',
    })

    expect(result).toEqual({ error: 'Not found' })
    expect(updateChatEvent).not.toHaveBeenCalled()
  })

  it('refuses a fixed target at the read, writing nothing', async () => {
    stored(MONDAY_RUN, { fixed: true })

    const result = await execute('updateEvent', {
      id: MONDAY_RUN_REF,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
      title: 'Long run',
    })

    expect(result).toEqual({ error: 'That event is fixed; you can change it yourself.' })
    expect(updateChatEvent).not.toHaveBeenCalled()
  })

  it('requires both expectations in its input schema', () => {
    const schema = buildChatTools(USER, ZONE, REQUEST_STARTED_MS, refs, CONFIRM).updateEvent
      .inputSchema as z.ZodTypeAny
    const base = { id: MONDAY_RUN_REF, title: 'Long run' }
    expect(schema.safeParse(base).success).toBe(false)
    expect(schema.safeParse({ ...base, expectedTitle: 'Morning run' }).success).toBe(false)
    expect(
      schema.safeParse({ ...base, expectedTitle: 'Morning run', expectedStart: '2026-06-08 07:00' })
        .success,
    ).toBe(true)
  })
})

describe('deleteEvent checks its target before deleting', () => {
  it('refuses the Tuesday run when the user named the Monday one, and names the stored event', async () => {
    stored(TUESDAY_RUN)

    const result = await execute('deleteEvent', {
      id: TUESDAY_RUN_REF,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
    })

    expect(deleteChatEvent).not.toHaveBeenCalled()
    const error = (result as { error: string }).error
    expect(error).toContain('Morning run')
    expect(error).toContain('2026-06-09')
    expect(error).toContain('07:00')
    expect(error).toMatch(/nothing was changed/i)
  })

  it('deletes when the title and the start match', async () => {
    stored(MONDAY_RUN)
    vi.mocked(deleteChatEvent).mockResolvedValueOnce({ data: { success: true } })

    const result = await execute('deleteEvent', {
      id: MONDAY_RUN_REF,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
    })

    expect(result).toEqual({ data: { success: true } })
    expect(deleteChatEvent).toHaveBeenCalledWith(USER, MONDAY_RUN_ID)
  })

  it('answers Not found, deleting nothing, for an event that is not the caller’s', async () => {
    mockLimit.mockResolvedValueOnce([])

    const result = await execute('deleteEvent', {
      id: MONDAY_RUN_REF,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
    })

    expect(result).toEqual({ error: 'Not found' })
    expect(deleteChatEvent).not.toHaveBeenCalled()
  })

  it('refuses a fixed target at the read, deleting nothing', async () => {
    stored(MONDAY_RUN, { fixed: true })

    const result = await execute('deleteEvent', {
      id: MONDAY_RUN_REF,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
    })

    expect(result).toEqual({ error: 'That event is fixed; you can change it yourself.' })
    expect(deleteChatEvent).not.toHaveBeenCalled()
  })

  it('requires both expectations in its input schema', () => {
    const schema = buildChatTools(USER, ZONE, REQUEST_STARTED_MS, refs, CONFIRM).deleteEvent
      .inputSchema as z.ZodTypeAny
    expect(schema.safeParse({ id: MONDAY_RUN_REF }).success).toBe(false)
    expect(
      schema.safeParse({
        id: MONDAY_RUN_REF,
        expectedTitle: 'Morning run',
        expectedStart: '2026-06-08 07:00',
      }).success,
    ).toBe(true)
  })
})

// The reviewer's case: an event outside the context week. getWeekSchedule and the
// create/update results carry the instant as UTC ISO (`startAt`), which a non-UTC
// user's check refuses; their `start` is the local form the check reads, so the
// model copies it as it is, with no zone arithmetic (DST included).
describe("an event's reported start round-trips into the target check", () => {
  /** A whole stored row, as getWeekSchedule and the create action return it. */
  function fullRow(id: string, title: string, startAt: Date | null): Record<string, unknown> {
    return {
      id,
      userId: USER,
      seriesId: null,
      title,
      description: null,
      location: null,
      startAt,
      endAt: null,
      allDay: false,
      status: 'pending',
      color: null,
      visibility: 'private',
      tracked: false,
      weeklyTarget: null,
      fixed: false,
      details: [],
    }
  }

  interface Reported {
    readonly id: string
    readonly title: string
    readonly start: string | null
  }

  /** updateEvent named exactly as the tool reported the event, against that same stored row. */
  async function updateAsReported(event: Reported, startAt: Date | null): Promise<void> {
    stored({ title: event.title, startAt })
    vi.mocked(updateChatEvent).mockResolvedValueOnce({ error: 'Not found' })
    const result = await execute('updateEvent', {
      id: event.id,
      expectedTitle: event.title,
      expectedStart: event.start,
      title: 'Long run',
    })
    expect(result).toEqual({ error: 'Not found' })
    // The reported id is the event's ref; the write gets the id it stands for.
    expect(event.id).toMatch(/^e\d+$/)
    expect(updateChatEvent).toHaveBeenCalledWith(USER, {
      id: refs.events.idFor(event.id),
      title: 'Long run',
    })
  }

  // US daylight time in 2026 starts Sunday 8 March and ends Sunday 1 November.
  const cases = [
    {
      label: 'a summer week',
      weekStart: '2026-06-15',
      iso: '2026-06-15T11:00:00Z',
      local: '2026-06-15 07:00',
    },
    {
      label: 'the night before spring-forward',
      weekStart: '2026-03-08',
      iso: '2026-03-08T06:30:00Z',
      local: '2026-03-08 01:30',
    },
    {
      label: 'the morning after spring-forward',
      weekStart: '2026-03-08',
      iso: '2026-03-08T11:00:00Z',
      local: '2026-03-08 07:00',
    },
    {
      label: 'the first 01:30 of fall-back',
      weekStart: '2026-11-01',
      iso: '2026-11-01T05:30:00Z',
      local: '2026-11-01 01:30',
    },
    {
      label: 'the day after fall-back',
      weekStart: '2026-11-01',
      iso: '2026-11-02T12:00:00Z',
      local: '2026-11-02 07:00',
    },
  ]

  it.each(cases)(
    'getWeekSchedule, $label: its start passes updateEvent',
    async ({ weekStart, iso, local }) => {
      const startAt = new Date(iso)
      mockOrderBy.mockResolvedValueOnce([fullRow(MONDAY_RUN_ID, 'Morning run', startAt)])

      const week = (await execute('getWeekSchedule', { weekStart })) as {
        events: readonly (Reported & { startAt: string })[]
      }
      const [event] = week.events
      expect(event!.startAt).toBe(startAt.toISOString())
      expect(event!.start).toBe(local)

      await updateAsReported(event!, startAt)
    },
  )

  it('reports an undated event with a null start, which passes as such', async () => {
    mockOrderBy.mockResolvedValueOnce([fullRow(MONDAY_RUN_ID, 'Someday', null)])

    const week = (await execute('getWeekSchedule', { weekStart: '2026-06-15' })) as {
      events: readonly Reported[]
    }
    expect(week.events[0]!.start).toBeNull()

    await updateAsReported(week.events[0]!, null)
  })

  it("createEvent's result carries the local start, and an edit named by it passes", async () => {
    const startAt = new Date('2026-11-02T12:00:00Z')
    vi.mocked(createEventFor).mockResolvedValueOnce({
      data: fullRow(MONDAY_RUN_ID, 'Morning run', startAt),
    } as never)

    const created = (await execute('createEvent', {
      title: 'Morning run',
      startAt: startAt.toISOString(),
    })) as { data: Reported }
    expect(created.data.start).toBe('2026-11-02 07:00')

    await updateAsReported(created.data, startAt)
  })

  it("updateEvent's result carries the local start of the moved event", async () => {
    const movedTo = new Date('2026-03-09T11:00:00Z')
    stored(MONDAY_RUN)
    vi.mocked(updateChatEvent).mockResolvedValueOnce({
      data: fullRow(MONDAY_RUN_ID, 'Morning run', movedTo),
    } as never)

    const result = (await execute('updateEvent', {
      id: MONDAY_RUN_REF,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
      startAt: movedTo.toISOString(),
    })) as { data: Reported }

    expect(result.data.start).toBe('2026-03-09 07:00')
  })

  it('points expectedStart at the reported start and the context line', () => {
    for (const name of ['updateEvent', 'deleteEvent'] as const) {
      const schema = buildChatTools(USER, ZONE, REQUEST_STARTED_MS, refs, CONFIRM)[name]
        .inputSchema as z.ZodObject<Record<string, z.ZodTypeAny>>
      const description = schema.shape.expectedStart!.description ?? ''
      expect(description).toMatch(/context line/)
      expect(description).toMatch(/`start`[^.]*getWeekSchedule/)
      expect(description).toMatch(/never[^.]*`startAt`/i)
    }
  })
})
