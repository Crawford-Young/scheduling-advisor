// @vitest-environment node
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The read hook (#412, cybond-specs#44): the hook the route injects so an MCP
// read of the schedule refreshes a stale Google import, as the calendar page
// and Cy's getWeekSchedule do. The server never knows what the hook does: it
// calls it once after a schedule read answered, and a hook that throws never
// fails the read. Every case goes through the SDK's real protocol path with
// the real read tools; the read core is mocked at the module boundary.

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/server/core/reads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/reads')>()),
  getScheduleFor: vi.fn(),
  searchEventsFor: vi.fn(),
  getEventFor: vi.fn(),
  getHabitsFor: vi.fn(),
  getDayRatingsFor: vi.fn(),
  listSeriesFor: vi.fn(),
}))

import { logger } from '@/lib/logger'
import {
  READ_FAILED,
  getDayRatingsFor,
  getEventFor,
  getHabitsFor,
  getScheduleFor,
  listSeriesFor,
  searchEventsFor,
} from '@/server/core/reads'
import type { McpActorClaims } from '@/server/mcp/actor'
import { READ_TOOLS } from '@/server/mcp/read-tools'
import {
  READ_HOOKS_ERROR,
  WRITES_OFF_MESSAGE,
  createMcpServer,
  type ReadHooks,
} from '@/server/mcp/server'
import { WRITE_TOOLS } from '@/server/mcp/write-tools'
import { connectTo, type ToolCallReply } from '../../../tests/mocks/mcp-connection'

const USER_A = '0a000000-0000-4000-8000-00000000000a'
const A_EVENT = '11111111-1111-4111-8111-111111111111'
const A_ZONE = 'America/New_York'
const RANGE = { from: '2026-12-01', to: '2026-12-07' }

const ACTOR: McpActorClaims = {
  userId: USER_A,
  grantId: 'grant-a',
  clientName: 'Example Client',
  scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
  timeZone: A_ZONE,
  planActive: true,
}

const SCHEDULE = { timeZone: A_ZONE, events: [], nextCursor: null, untrustedFields: [] }
const SEARCH = { events: [], nextCursor: null, untrustedFields: [] }
const EVENT_RESULT = {
  event: {
    id: A_EVENT,
    title: 'Dentist',
    startAt: null,
    endAt: null,
    allDay: false,
    status: 'pending',
    fixed: false,
    tracked: false,
    seriesId: null,
    seriesPattern: null,
    location: null,
    description: null,
    details: [],
    checkIn: null,
  },
  untrustedFields: [],
}
const HABITS = { timeZone: A_ZONE, habits: [], nextCursor: null, untrustedFields: [] }
const RATINGS = { ratings: [], nextCursor: null, untrustedFields: [] }
const SERIES_LIST = { series: [], nextCursor: null, untrustedFields: [] }

interface ReadCase {
  readonly core: ReturnType<typeof vi.fn>
  readonly args: Record<string, unknown>
  readonly data: Record<string, unknown>
}

/** The reads that list the person's schedule: each runs the read hook. */
const SCHEDULE_READS: Readonly<Record<string, ReadCase>> = {
  get_schedule: { core: vi.mocked(getScheduleFor), args: RANGE, data: SCHEDULE },
  search_events: { core: vi.mocked(searchEventsFor), args: { query: 'dentist' }, data: SEARCH },
}
/** The other reads: none runs it. */
const OTHER_READS: Readonly<Record<string, ReadCase>> = {
  get_event: { core: vi.mocked(getEventFor), args: { id: A_EVENT }, data: EVENT_RESULT },
  get_habits: { core: vi.mocked(getHabitsFor), args: {}, data: HABITS },
  list_series: { core: vi.mocked(listSeriesFor), args: {}, data: SERIES_LIST },
  get_day_ratings: { core: vi.mocked(getDayRatingsFor), args: RANGE, data: RATINGS },
}
const SCHEDULE_READ_NAMES = Object.keys(SCHEDULE_READS)
const OTHER_READ_NAMES = Object.keys(OTHER_READS)

function readCase(name: string): ReadCase {
  return SCHEDULE_READS[name] ?? OTHER_READS[name]!
}

function readHook(): { afterRead: ReturnType<typeof vi.fn<ReadHooks['afterRead']>> } {
  return { afterRead: vi.fn<ReadHooks['afterRead']>().mockResolvedValue(undefined) }
}

async function call(
  name: string,
  args: Record<string, unknown>,
  readHooks?: ReadHooks,
  actor: McpActorClaims = ACTOR,
): Promise<ToolCallReply> {
  const server =
    readHooks === undefined ? createMcpServer(actor) : createMcpServer(actor, { readHooks })
  const reply = await (await connectTo(server)).request('tools/call', { name, arguments: args })
  expect(reply.error).toBeUndefined()
  return reply.result as ToolCallReply
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const { core, data } of Object.values({ ...SCHEDULE_READS, ...OTHER_READS })) {
    core.mockResolvedValue({ data })
  }
})

describe('the reads that call the read hook', () => {
  it.each(SCHEDULE_READ_NAMES)(
    '%s calls it once per read, as the actor, after the read answered',
    async (name) => {
      const { args, data, core } = readCase(name)
      const hooks = readHook()

      const first = await call(name, args, hooks)
      expect(first.structuredContent).toEqual(data)
      // No identity: the route binds the hook to the token's user (endpoint.ts).
      expect(hooks.afterRead).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name }))
      expect(core).toHaveBeenCalledBefore(hooks.afterRead)

      await call(name, args, hooks)
      expect(hooks.afterRead).toHaveBeenCalledTimes(2)
    },
  )

  it.each(OTHER_READ_NAMES)('%s never calls it: it lists no schedule', async (name) => {
    const { args, data } = readCase(name)
    const hooks = readHook()

    expect((await call(name, args, hooks)).structuredContent).toEqual(data)
    expect(hooks.afterRead).not.toHaveBeenCalled()
  })

  it('no write calls it', async () => {
    const hooks = readHook()
    const reply = await call('rate_day', { date: '2026-12-01', rating: 2 }, hooks)
    expect(reply.content).toEqual([{ type: 'text', text: WRITES_OFF_MESSAGE }])
    expect(hooks.afterRead).not.toHaveBeenCalled()
  })

  it('marks exactly the schedule reads, and no write tool', () => {
    expect(
      READ_TOOLS.filter((tool) => tool.listsSchedule === true).map((tool) => tool.name),
    ).toEqual(SCHEDULE_READ_NAMES)
    expect(WRITE_TOOLS.some((tool) => tool.listsSchedule !== undefined)).toBe(false)
  })
})

describe('a read that did not answer calls no hook', () => {
  it.each(SCHEDULE_READ_NAMES)('%s on a lapsed plan', async (name) => {
    const hooks = readHook()
    const reply = await call(name, readCase(name).args, hooks, { ...ACTOR, planActive: false })
    expect(reply.isError).toBe(true)
    expect(hooks.afterRead).not.toHaveBeenCalled()
  })

  it.each(SCHEDULE_READ_NAMES)('%s without the read scope', async (name) => {
    const hooks = readHook()
    const reply = await call(name, readCase(name).args, hooks, {
      ...ACTOR,
      scopes: ['cybond.checkins'],
    })
    expect(reply.isError).toBe(true)
    expect(hooks.afterRead).not.toHaveBeenCalled()
  })

  it.each(SCHEDULE_READ_NAMES)('%s with input that does not parse', async (name) => {
    const hooks = readHook()
    const reply = await call(name, { userId: USER_A }, hooks)
    expect(reply.isError).toBe(true)
    expect(hooks.afterRead).not.toHaveBeenCalled()
  })

  it.each(SCHEDULE_READ_NAMES)('%s when the core fails', async (name) => {
    const { core, args } = readCase(name)
    core.mockResolvedValue({ error: READ_FAILED })
    const hooks = readHook()
    const reply = await call(name, args, hooks)
    expect(reply.isError).toBe(true)
    expect(hooks.afterRead).not.toHaveBeenCalled()
  })
})

describe('a read hook that fails', () => {
  const failures: readonly (readonly [string, ReadHooks['afterRead']])[] = [
    ['rejects', () => Promise.reject(new RangeError('calendar cal-123 token ya29.secret'))],
    [
      'rejects with a failed query',
      () => Promise.reject(new DrizzleQueryError('select 1', [], new RangeError('driver failure'))),
    ],
    [
      'throws before it answers',
      () => {
        throw new RangeError('calendar cal-123 token ya29.secret')
      },
    ],
  ]

  it.each(failures)(
    'never fails the read when it %s, and logs only the user and the class name',
    async (_how, afterRead) => {
      for (const name of SCHEDULE_READ_NAMES) {
        vi.mocked(logger.error).mockClear()
        const { args, data } = readCase(name)

        const reply = await call(name, args, { afterRead })

        expect(reply.isError).toBeUndefined()
        expect(reply.structuredContent).toEqual(data)
        expect(vi.mocked(logger.error).mock.calls).toEqual([
          [{ userId: USER_A, errorName: 'RangeError' }, 'MCP afterRead hook failed'],
        ])
        expect(logger.info).toHaveBeenLastCalledWith(
          { userId: USER_A, tool: name, outcome: 'ok' },
          'MCP tool call',
        )
      }
    },
  )
})

describe('no read hook', () => {
  it.each(SCHEDULE_READ_NAMES)('%s is served the same, and nothing else runs', async (name) => {
    const { args, data } = readCase(name)
    const reply = await call(name, args)
    expect(reply.isError).toBeUndefined()
    expect(reply.structuredContent).toEqual(data)
    expect(logger.error).not.toHaveBeenCalled()
  })
})

describe('the read hooks a server is built with', () => {
  const hook = (): Promise<void> => Promise.resolve()

  it.each([
    ['an empty object', {}],
    ['an afterRead that is not a function', { afterRead: 'sync' }],
    ['an afterRead that is null', { afterRead: null }],
    ['null', null],
    ['true', true],
    ['a function', hook],
  ])('refuses to build with %s', (_what, readHooks) => {
    expect(() => createMcpServer(ACTOR, { readHooks: readHooks as never })).toThrow(
      new TypeError(READ_HOOKS_ERROR),
    )
  })

  it('says what is missing in static text', () => {
    expect(READ_HOOKS_ERROR).toBe(
      'readHooks must be { afterRead }, a function. No server was built.',
    )
  })

  it('keeps a frozen copy: a hook swapped on the object handed in later changes nothing', async () => {
    const hooks = readHook()
    const swapped = vi.fn<ReadHooks['afterRead']>().mockResolvedValue(undefined)
    const given: { afterRead: ReadHooks['afterRead'] } = { afterRead: hooks.afterRead }
    const server = createMcpServer(ACTOR, { readHooks: given })
    given.afterRead = swapped

    const reply = await (
      await connectTo(server)
    ).request('tools/call', { name: 'get_schedule', arguments: RANGE })

    expect(reply.error).toBeUndefined()
    expect(hooks.afterRead).toHaveBeenCalledTimes(1)
    expect(swapped).not.toHaveBeenCalled()
  })
})
