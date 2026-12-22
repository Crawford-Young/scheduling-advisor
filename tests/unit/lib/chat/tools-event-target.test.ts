import { describe, it, expect, vi, beforeEach } from 'vitest'
import { type z } from 'zod'

// Refs Crawford-Young/cybond-specs#51. Cy's updateEvent and deleteEvent name
// the event as the user identified it (its title and its start as the context
// line shows it, in the user's zone) beside the id. A repeating event lists as
// near-identical lines, so a copied id can point at the wrong one: when the
// stored row does not match what the model said, nothing is written and the
// answer names the event the id really is.

const mockLimit = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockLimit }))
const mockFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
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
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gte: vi.fn(),
  lt: vi.fn(),
  asc: vi.fn(),
}))
vi.mock('@/server/queries/series', () => ({ getSeriesForUser: vi.fn() }))
vi.mock('@/server/queries/events', () => ({ getUserEvents: vi.fn() }))
vi.mock('@/server/queries/cy-goals', () => ({ getCyGoals: vi.fn(), getCyMeasure: vi.fn() }))
vi.mock('@/server/queries/cy-templates', () => ({
  getCyTemplates: vi.fn(),
  applyCyTemplate: vi.fn(),
}))
vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/chat-event-writes', () => ({
  CHAT_FIXED_REFUSAL: 'That event is fixed; you can change it yourself.',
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
import { buildChatTools, type ChatToolSet } from '@/lib/chat/tools'

const USER = 'u1'
const ZONE = 'America/New_York'
const REQUEST_STARTED_MS = Date.parse('2026-06-08T12:00:00Z')
// Two occurrences of one made-up repeating event, Monday and Tuesday at 07:00 New York time.
const MONDAY_RUN_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const TUESDAY_RUN_ID = '1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e'
const MONDAY_RUN = { title: 'Morning run', startAt: new Date('2026-06-08T11:00:00Z') }
const TUESDAY_RUN = { title: 'Morning run', startAt: new Date('2026-06-09T11:00:00Z') }
const NOTE = { id: 'n1', kind: 'note', text: 'Bring water' }

type ToolExecute = (params: unknown, options: unknown) => Promise<unknown>

function execute(name: keyof ChatToolSet, params: unknown): Promise<unknown> {
  const all = buildChatTools(USER, ZONE, REQUEST_STARTED_MS)
  return (all[name].execute as ToolExecute)(params, {})
}

/** The one owner-scoped row the target read answers with. */
function stored(row: { title: string; startAt: Date | null }, extra = {}): void {
  mockLimit.mockResolvedValueOnce([{ allDay: false, fixed: false, details: [], ...row, ...extra }])
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('updateEvent checks its target before writing', () => {
  it('refuses the Tuesday run when the user named the Monday one, and names the stored event', async () => {
    stored(TUESDAY_RUN)

    const result = await execute('updateEvent', {
      id: TUESDAY_RUN_ID,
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
      id: MONDAY_RUN_ID,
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
      id: MONDAY_RUN_ID,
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
      id: MONDAY_RUN_ID,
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
      id: TUESDAY_RUN_ID,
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
      id: MONDAY_RUN_ID,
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
      id: MONDAY_RUN_ID,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
      title: 'Long run',
    })

    expect(result).toEqual({ error: 'That event is fixed; you can change it yourself.' })
    expect(updateChatEvent).not.toHaveBeenCalled()
  })

  it('requires both expectations in its input schema', () => {
    const schema = buildChatTools(USER, ZONE, REQUEST_STARTED_MS).updateEvent
      .inputSchema as z.ZodTypeAny
    const base = { id: MONDAY_RUN_ID, title: 'Long run' }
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
      id: TUESDAY_RUN_ID,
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
      id: MONDAY_RUN_ID,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
    })

    expect(result).toEqual({ data: { success: true } })
    expect(deleteChatEvent).toHaveBeenCalledWith(USER, MONDAY_RUN_ID)
  })

  it('answers Not found, deleting nothing, for an event that is not the caller’s', async () => {
    mockLimit.mockResolvedValueOnce([])

    const result = await execute('deleteEvent', {
      id: MONDAY_RUN_ID,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
    })

    expect(result).toEqual({ error: 'Not found' })
    expect(deleteChatEvent).not.toHaveBeenCalled()
  })

  it('refuses a fixed target at the read, deleting nothing', async () => {
    stored(MONDAY_RUN, { fixed: true })

    const result = await execute('deleteEvent', {
      id: MONDAY_RUN_ID,
      expectedTitle: 'Morning run',
      expectedStart: '2026-06-08 07:00',
    })

    expect(result).toEqual({ error: 'That event is fixed; you can change it yourself.' })
    expect(deleteChatEvent).not.toHaveBeenCalled()
  })

  it('requires both expectations in its input schema', () => {
    const schema = buildChatTools(USER, ZONE, REQUEST_STARTED_MS).deleteEvent
      .inputSchema as z.ZodTypeAny
    expect(schema.safeParse({ id: MONDAY_RUN_ID }).success).toBe(false)
    expect(
      schema.safeParse({
        id: MONDAY_RUN_ID,
        expectedTitle: 'Morning run',
        expectedStart: '2026-06-08 07:00',
      }).success,
    ).toBe(true)
  })
})
