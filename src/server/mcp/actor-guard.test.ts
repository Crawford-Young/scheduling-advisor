import { beforeEach, describe, expect, it, vi } from 'vitest'

// The runtime identity guard (docs/agents/mcp-core.md): a core call acts as
// `identityOf(actor)`, which answers only for an actor `checkedActor` made. A
// copy, a spread or a literal with another `userId` throws before the core is
// called, however it reached the tool: these are the shapes a reviewer used
// to get past the syntactic scan, played at run time against the real tools.

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/generation', () => ({ planSeriesGeneration: vi.fn() }))
vi.mock('@/server/sharing-defaults', () => ({ resolveSharingFor: vi.fn() }))
vi.mock('@/server/core/reads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/reads')>()),
  getScheduleFor: vi.fn(),
  searchEventsFor: vi.fn(),
  getEventFor: vi.fn(),
  getHabitsFor: vi.fn(),
  getDayRatingsFor: vi.fn(),
  listSeriesFor: vi.fn(),
}))
vi.mock('@/server/core/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/events')>()),
  createEventFor: vi.fn(),
  updateEventFor: vi.fn(),
  deleteEventFor: vi.fn(),
}))
vi.mock('@/server/core/series', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/series')>()),
  deleteSeriesFor: vi.fn(),
}))
vi.mock('@/server/core/series-edit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/series-edit')>()),
  updateSeriesOccurrencesFor: vi.fn(),
}))
vi.mock('@/server/core/check-ins', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/check-ins')>()),
  saveDayCheckInFor: vi.fn(),
}))
vi.mock('@/server/core/day-ratings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/day-ratings')>()),
  setDayRatingFor: vi.fn(),
}))
vi.mock('@/server/core/write-guard', () => ({ getWriteTargetFor: vi.fn() }))

import { saveDayCheckInFor } from '@/server/core/check-ins'
import { setDayRatingFor } from '@/server/core/day-ratings'
import { createEventFor, deleteEventFor, updateEventFor } from '@/server/core/events'
import {
  getDayRatingsFor,
  getEventFor,
  getHabitsFor,
  getScheduleFor,
  listSeriesFor,
  searchEventsFor,
} from '@/server/core/reads'
import { deleteSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { getWriteTargetFor } from '@/server/core/write-guard'
import {
  FORGED_ACTOR_ERROR,
  ForgedActorError,
  checkedActor,
  identityOf,
  type McpActor,
} from '@/server/mcp/actor'
import { READ_TOOLS } from '@/server/mcp/read-tools'
import type { McpTool } from '@/server/mcp/tool'
import { WRITE_TOOLS } from '@/server/mcp/write-tools'

const OWNER = '0a000000-0000-4000-8000-00000000000a'
const OTHER = '0b000000-0000-4000-8000-00000000000b'
const EVENT_ID = '11111111-1111-4111-8111-111111111111'
const CLAIMS = {
  userId: OWNER,
  grantId: 'grant-a',
  clientName: 'Example Client',
  scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
  timeZone: 'UTC',
  planActive: true,
} as const

const CORES = [
  getScheduleFor,
  searchEventsFor,
  getEventFor,
  getHabitsFor,
  getDayRatingsFor,
  listSeriesFor,
  getWriteTargetFor,
  createEventFor,
  updateEventFor,
  deleteEventFor,
  deleteSeriesFor,
  updateSeriesOccurrencesFor,
  saveDayCheckInFor,
  setDayRatingFor,
].map((core) => vi.mocked(core))

/** Arguments each tool accepts, so a refusal is the actor's and never the input's. */
const VALID_ARGS: Readonly<Record<string, unknown>> = {
  get_schedule: { from: '2026-12-01', to: '2026-12-07' },
  search_events: { query: 'dentist' },
  get_event: { id: EVENT_ID },
  get_habits: {},
  list_series: {},
  get_day_ratings: { from: '2026-12-01', to: '2026-12-07' },
  create_event: { title: 'Run' },
  update_event: { id: EVENT_ID, scope: 'this', title: 'Run' },
  delete_event: { id: EVENT_ID, scope: 'this' },
  log_check_in: { eventId: EVENT_ID, answer: 'did' },
  rate_day: { date: '2026-12-01', rating: 3 },
}
const ALL_TOOLS: readonly McpTool[] = [...READ_TOOLS, ...WRITE_TOOLS]

function expectNoCoreCall(): void {
  for (const core of CORES) expect(core).not.toHaveBeenCalled()
}

let actor: McpActor
beforeEach(() => {
  vi.clearAllMocks()
  actor = checkedActor(CLAIMS)
})

describe('identityOf', () => {
  it('answers the userId of an actor checkedActor made', () => {
    expect(identityOf(actor)).toBe(OWNER)
  })

  it.each([
    ['a spread copy', (a: McpActor) => ({ ...a })],
    ['a spread with another userId', (a: McpActor) => ({ ...a, userId: OTHER })],
    ['a frozen spread', (a: McpActor) => Object.freeze({ ...a, userId: OTHER })],
    ['Object.assign onto a fresh object', (a: McpActor) => Object.assign({}, a)],
    ['an object made with the actor as its prototype', (a: McpActor) => Object.create(a)],
    ['a structured clone', (a: McpActor) => structuredClone(a)],
    ['a literal', () => ({ ...CLAIMS })],
  ])('refuses %s with the fixed error', (_name, forge) => {
    const forged = forge(actor) as McpActor
    expect(() => identityOf(forged)).toThrow(ForgedActorError)
    expect(() => identityOf(forged)).toThrow(FORGED_ACTOR_ERROR)
  })

  it.each([null, undefined, 'user', 7])('refuses %s', (value) => {
    expect(() => identityOf(value as unknown as McpActor)).toThrow(ForgedActorError)
  })

  it('names its error by class, never by a value it was handed', () => {
    const error = (() => {
      try {
        identityOf({ ...actor, userId: OTHER })
      } catch (caught) {
        return caught as Error
      }
      return null
    })()
    expect(error?.name).toBe('ForgedActorError')
    expect(error?.message).not.toContain(OTHER)
    expect(error?.message).not.toContain(OWNER)
  })

  it('a second checkedActor of the same claims is an actor too, and a copy of it is not', () => {
    const again = checkedActor(CLAIMS)
    expect(identityOf(again)).toBe(OWNER)
    expect(() => identityOf({ ...again })).toThrow(ForgedActorError)
  })
})

describe('a forged actor never reaches the core through a tool', () => {
  it('a genuine actor reaches the core as its own userId', async () => {
    vi.mocked(getHabitsFor).mockResolvedValue({ error: 'nope' })
    const habits = READ_TOOLS.find((tool) => tool.name === 'get_habits')
    await habits?.run(actor, {})
    expect(getHabitsFor).toHaveBeenCalledWith(OWNER, expect.anything())
  })

  it('A1: run destructured out of a tool, handed a spread with another userId', async () => {
    const { run: go } = READ_TOOLS[3]!
    await expect(go({ ...actor, userId: OTHER }, {})).rejects.toThrow(ForgedActorError)
    expectNoCoreCall()
  })

  it('A2: run read through Reflect.get', async () => {
    const tool = READ_TOOLS[3]!
    const go = Reflect.get(tool, 'run') as McpTool['run']
    await expect(go({ ...actor, userId: OTHER }, {})).rejects.toThrow(ForgedActorError)
    expectNoCoreCall()
  })

  it('A3: run found among the tool’s values', async () => {
    const go = Object.values(READ_TOOLS[3]!).find(
      (value): value is McpTool['run'] => typeof value === 'function',
    )
    expect(go).toBeDefined()
    await expect(go!({ ...actor, userId: OTHER }, {})).rejects.toThrow(ForgedActorError)
    expectNoCoreCall()
  })

  it.each(ALL_TOOLS.map((tool) => [tool.name, tool] as const))(
    'A6: %s, run in a loop with a forged actor, never calls the core',
    async (name, tool) => {
      for (const target of CORES)
        target.mockResolvedValue({ data: { seriesId: null, fixed: false } } as never)
      const { run: go } = tool
      await expect(go({ ...actor, userId: OTHER }, VALID_ARGS[name])).rejects.toThrow(
        ForgedActorError,
      )
      expectNoCoreCall()
    },
  )

  it.each(ALL_TOOLS.map((tool) => [tool.name, tool] as const))(
    '%s refuses a literal with every key an actor has',
    async (name, tool) => {
      const literal = { ...CLAIMS } as unknown as McpActor
      await expect(tool.run(literal, VALID_ARGS[name])).rejects.toThrow(ForgedActorError)
      expectNoCoreCall()
    },
  )
})
