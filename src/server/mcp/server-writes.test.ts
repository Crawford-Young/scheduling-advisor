// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The write tools on the MCP server object, and the write hook pair around
// them (cybond-specs#37). Every case goes through the SDK's real protocol
// path, as server.test.ts does. The cores are mocked at the module boundary:
// what each tool hands its core is covered in write-tools.test.ts, so these
// cases pin the order of the gates, that a write with no hook (or a hook that
// refuses or fails) never reaches a core, and that each result passes the
// SDK's own output validation.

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

import { logger } from '@/lib/logger'
import { UNTRUSTED_CONTENT_NOTICE } from '@/lib/mcp/untrusted-content'
import { saveDayCheckInFor } from '@/server/core/check-ins'
import { setDayRatingFor } from '@/server/core/day-ratings'
import { createEventFor, deleteEventFor, updateEventFor } from '@/server/core/events'
import {
  getDayRatingsFor,
  getEventFor,
  getHabitsFor,
  getScheduleFor,
  searchEventsFor,
} from '@/server/core/reads'
import { deleteSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { getWriteTargetFor } from '@/server/core/write-guard'
import { MCP_SCOPES, type McpActorClaims, type McpScope } from '@/server/mcp/actor'
import {
  PLAN_INACTIVE_MESSAGE,
  WRITES_OFF_MESSAGE,
  WRITE_BLOCKED_MESSAGE,
  createMcpServer,
  type WriteHooks,
} from '@/server/mcp/server'
import { FIXED_EVENT_MESSAGE, WRITE_FAILED } from '@/server/mcp/write-tools'
import { connectTo, type ToolCallReply } from '../../../tests/mocks/mcp-connection'

const USER_A = '0a000000-0000-4000-8000-00000000000a'
const ACTOR: McpActorClaims = {
  userId: USER_A,
  grantId: 'grant-a',
  clientName: 'Example Client',
  scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
  timeZone: 'America/New_York',
  planActive: true,
}
const A_EVENT = '11111111-1111-4111-8111-111111111111'
const A_SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const UNLESS_FIXED = { unlessFixed: true }
// 02:00 UTC on 9 December: still the 8th in the actor's zone.
const NOW = new Date('2026-12-09T02:00:00.000Z')
const SAVED_AT = '2026-12-09T02:00:00.000Z'

/** A stored row as the core returns it: every column, the ones that never leave included. */
const ROW = {
  id: A_EVENT,
  userId: USER_A,
  seriesId: null,
  title: 'Dentist',
  description: 'Bring the form',
  location: 'Main St',
  startAt: new Date('2026-12-10T15:00:00.000Z'),
  endAt: new Date('2026-12-10T16:00:00.000Z'),
  allDay: false,
  status: 'pending',
  color: '#ff0000',
  visibility: 'public',
  locationVisible: true,
  descriptionVisible: true,
  tracked: false,
  weeklyTarget: null,
  fixed: false,
  details: [],
  remindMinutesBefore: 10,
  reminderSentAt: null,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
}
/** The same row as a tool answers it. */
const EVENT = {
  id: A_EVENT,
  title: 'Dentist',
  startAt: '2026-12-10T15:00:00.000Z',
  endAt: '2026-12-10T16:00:00.000Z',
  allDay: false,
  status: 'pending',
  fixed: false,
  tracked: false,
  seriesId: null,
  seriesPattern: null,
  location: 'Main St',
  description: 'Bring the form',
  details: [],
}
const EVENT_FIELDS = ['title', 'description', 'location', 'details']

const cores = {
  createEventFor: vi.mocked(createEventFor),
  updateEventFor: vi.mocked(updateEventFor),
  deleteEventFor: vi.mocked(deleteEventFor),
  deleteSeriesFor: vi.mocked(deleteSeriesFor),
  updateSeriesOccurrencesFor: vi.mocked(updateSeriesOccurrencesFor),
  saveDayCheckInFor: vi.mocked(saveDayCheckInFor),
  setDayRatingFor: vi.mocked(setDayRatingFor),
}
const guard = vi.mocked(getWriteTargetFor)
const reads: readonly ReturnType<typeof vi.fn>[] = [
  vi.mocked(getScheduleFor),
  vi.mocked(searchEventsFor),
  vi.mocked(getEventFor),
  vi.mocked(getHabitsFor),
  vi.mocked(getDayRatingsFor),
]

interface WriteCase {
  /** What the case is called: the tool, and its scope argument when it has two shapes. */
  readonly label: string
  readonly name: string
  readonly scope: McpScope
  readonly args: Record<string, unknown>
  /** The series the first read finds the event in. */
  readonly seriesId: string | null
  /** The event afterWrite is told the write named or made (Q-e), or null. */
  readonly targetId: string | null
  readonly core: ReturnType<typeof vi.fn>
  /** What the core must be handed, after the actor's id. */
  readonly coreArgs: readonly unknown[]
  /** What the tool must answer. */
  readonly data: Record<string, unknown>
}

const WRITES: readonly WriteCase[] = [
  {
    label: 'create_event',
    name: 'create_event',
    scope: 'cybond.write',
    args: { title: 'Dentist' },
    seriesId: null,
    targetId: A_EVENT,
    core: cores.createEventFor,
    coreArgs: [{ title: 'Dentist' }],
    data: { event: EVENT, untrustedFields: EVENT_FIELDS },
  },
  {
    label: 'update_event',
    name: 'update_event',
    scope: 'cybond.write',
    args: { id: A_EVENT, scope: 'this', title: 'Dentist' },
    seriesId: null,
    targetId: A_EVENT,
    core: cores.updateEventFor,
    coreArgs: [{ id: A_EVENT, title: 'Dentist' }, UNLESS_FIXED],
    data: { updated: 1, event: EVENT, untrustedFields: EVENT_FIELDS },
  },
  {
    label: 'update_event (series)',
    name: 'update_event',
    scope: 'cybond.write',
    args: { id: A_EVENT, scope: 'series', title: 'Dentist' },
    seriesId: A_SERIES,
    targetId: A_EVENT,
    core: cores.updateSeriesOccurrencesFor,
    coreArgs: [{ eventId: A_EVENT, fields: { title: 'Dentist' } }, UNLESS_FIXED],
    data: { updated: 3, untrustedFields: [] },
  },
  {
    label: 'delete_event',
    name: 'delete_event',
    scope: 'cybond.write',
    args: { id: A_EVENT, scope: 'this' },
    seriesId: null,
    targetId: A_EVENT,
    core: cores.deleteEventFor,
    coreArgs: [{ id: A_EVENT }, UNLESS_FIXED],
    data: { success: true, untrustedFields: [] },
  },
  {
    label: 'delete_event (series)',
    name: 'delete_event',
    scope: 'cybond.write',
    args: { id: A_EVENT, scope: 'series' },
    seriesId: A_SERIES,
    targetId: A_EVENT,
    core: cores.deleteSeriesFor,
    coreArgs: [{ id: A_SERIES, mode: 'deleteFuture' }, UNLESS_FIXED],
    data: { success: true, untrustedFields: [] },
  },
  {
    label: 'log_check_in',
    name: 'log_check_in',
    scope: 'cybond.checkins',
    args: { eventId: A_EVENT, answer: 'did' },
    seriesId: null,
    targetId: A_EVENT,
    core: cores.saveDayCheckInFor,
    coreArgs: [
      { entries: [{ eventId: A_EVENT, answer: 'did' }] },
      { unattended: true, reopenCompleted: true, goalDoneEvent: true },
    ],
    data: { savedAt: SAVED_AT, untrustedFields: [] },
  },
  {
    label: 'rate_day',
    name: 'rate_day',
    scope: 'cybond.checkins',
    args: { date: '2026-12-08', rating: 4 },
    seriesId: null,
    targetId: null,
    core: cores.setDayRatingFor,
    coreArgs: [{ date: '2026-12-08', rating: 4 }, '2026-12-08'],
    data: { date: '2026-12-08', rating: 4, timeZone: 'America/New_York', untrustedFields: [] },
  },
]
const TABLE = WRITES.map((write) => [write.label, write] as const)
const WRITE_TOOL_NAMES = [
  'create_event',
  'update_event',
  'delete_event',
  'log_check_in',
  'rate_day',
]

interface Hooks {
  readonly beforeWrite: ReturnType<typeof vi.fn<WriteHooks['beforeWrite']>>
  readonly afterWrite: ReturnType<typeof vi.fn<WriteHooks['afterWrite']>>
}

/** A hook pair that lets every write through and does nothing else. */
function allowAll(): Hooks {
  return {
    beforeWrite: vi.fn<WriteHooks['beforeWrite']>().mockResolvedValue('allow'),
    afterWrite: vi.fn<WriteHooks['afterWrite']>().mockResolvedValue(undefined),
  }
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  writeHooks?: WriteHooks,
  actor: McpActorClaims = ACTOR,
): Promise<ToolCallReply> {
  const server =
    writeHooks === undefined ? createMcpServer(actor) : createMcpServer(actor, { writeHooks })
  const reply = await (await connectTo(server)).request('tools/call', { name, arguments: args })
  expect(reply.error).toBeUndefined()
  return reply.result as ToolCallReply
}

function refusal(text: string): ToolCallReply {
  return { content: [{ type: 'text', text }], isError: true }
}

/** No write core, and not the read an update or a delete makes first. */
function expectNoCoreCall(): void {
  for (const core of Object.values(cores)) expect(core).not.toHaveBeenCalled()
  expect(guard).not.toHaveBeenCalled()
}

function expectOneLogLine(tool: string, outcome: string, extra: Record<string, string> = {}): void {
  expect(vi.mocked(logger.info).mock.calls).toEqual([
    [{ userId: USER_A, tool, outcome, ...extra }, 'MCP tool call'],
  ])
}

beforeEach(() => {
  vi.resetAllMocks()
  // Only the clock: the transport's own queueing keeps real timers.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  cores.createEventFor.mockResolvedValue({ data: ROW } as never)
  cores.updateEventFor.mockResolvedValue({ data: ROW } as never)
  cores.updateSeriesOccurrencesFor.mockResolvedValue({ data: { count: 3 } } as never)
  cores.deleteEventFor.mockResolvedValue({ data: { success: true } })
  cores.deleteSeriesFor.mockResolvedValue({ data: { success: true } })
  cores.saveDayCheckInFor.mockResolvedValue({ data: { savedAt: SAVED_AT } })
  cores.setDayRatingFor.mockResolvedValue({ data: { date: '2026-12-08', rating: 4 } })
})
afterEach(() => {
  vi.useRealTimers()
})

/** Sets what the first read of an update or a delete finds. */
function target(seriesId: string | null, fixed = false): void {
  guard.mockResolvedValue({ data: { seriesId, fixed, seriesPattern: null } })
}

describe('a write with a hook that allows it', () => {
  it.each(TABLE)(
    '%s writes as the actor and answers a result the SDK’s output check accepts',
    async (_label, write) => {
      target(write.seriesId)
      const reply = await callTool(write.name, write.args, allowAll())

      expect(write.core).toHaveBeenCalledExactlyOnceWith(USER_A, ...write.coreArgs)
      expect(reply).toEqual({
        content: [
          { type: 'text', text: `${UNTRUSTED_CONTENT_NOTICE}\n\n${JSON.stringify(write.data)}` },
        ],
        structuredContent: write.data,
      })
      expectOneLogLine(write.name, 'ok')
    },
  )

  it.each(TABLE)(
    '%s asks the hook first, as the actor, and tells it how the write ended',
    async (_label, write) => {
      target(write.seriesId)
      const hooks = allowAll()
      await callTool(write.name, write.args, hooks)

      const tool = expect.objectContaining({ name: write.name, kind: 'write', scope: write.scope })
      expect(hooks.beforeWrite).toHaveBeenCalledExactlyOnceWith(ACTOR, tool)
      expect(hooks.afterWrite).toHaveBeenCalledExactlyOnceWith(ACTOR, tool, 'ok', write.targetId)
      const [asked] = hooks.beforeWrite.mock.invocationCallOrder
      const [wrote] = write.core.mock.invocationCallOrder
      const [told] = hooks.afterWrite.mock.invocationCallOrder
      expect(asked).toBeLessThan(wrote ?? 0)
      expect(wrote).toBeLessThan(told ?? 0)
    },
  )

  it.each(TABLE)('%s runs with its one scope alone', async (_label, write) => {
    target(write.seriesId)
    const reply = await callTool(write.name, write.args, allowAll(), {
      ...ACTOR,
      scopes: [write.scope],
    })
    expect(reply.isError).toBeUndefined()
  })

  it.each([
    ['create_event', { title: 'Dentist' }, { event: { id: A_EVENT, title: EVENT.title } }],
    [
      'update_event',
      { id: A_EVENT, scope: 'this', location: 'Main St' },
      { updated: 1, event: { id: A_EVENT, location: EVENT.location } },
    ],
  ])(
    '%s answers a grant without cybond.read its id and what it set, past the SDK’s output check',
    async (name, args, data) => {
      target(null)
      const reply = await callTool(name, args, allowAll(), { ...ACTOR, scopes: ['cybond.write'] })

      expect(reply.isError).toBeUndefined()
      expect(reply.structuredContent).toStrictEqual({
        ...data,
        untrustedFields: [Object.keys(args).at(-1)],
      })
    },
  )

  it('create_event echoes a multi-line description with its line breaks, and flattens the title', async () => {
    const sent = { title: 'Dentist\nvisit', description: 'Line one\r\nLine two\n\n\n\nLine three' }
    cores.createEventFor.mockResolvedValue({ data: { ...ROW, ...sent } } as never)
    const reply = await callTool('create_event', sent, allowAll())

    const event = {
      ...EVENT,
      title: 'Dentist visit',
      description: 'Line one\nLine two\n\nLine three',
    }
    expect(reply.isError).toBeUndefined()
    expect(reply.structuredContent).toStrictEqual({ event, untrustedFields: EVENT_FIELDS })
    expect(reply.content).toEqual([
      {
        type: 'text',
        text: `${UNTRUSTED_CONTENT_NOTICE}\n\n${JSON.stringify({ event, untrustedFields: EVENT_FIELDS })}`,
      },
    ])
  })

  it('asks the hook before the first read an update makes, not only before the write', async () => {
    target(null)
    const hooks = allowAll()
    await callTool('update_event', { id: A_EVENT, scope: 'this', title: 'Dentist' }, hooks)
    const [asked] = hooks.beforeWrite.mock.invocationCallOrder
    const [read] = guard.mock.invocationCallOrder
    expect(asked).toBeLessThan(read ?? 0)
  })
})

describe('the hooks a server was built with', () => {
  it('are a frozen copy: swapping a hook on the object handed in changes nothing', async () => {
    const write = WRITES[0]!
    target(write.seriesId)
    const hooks = allowAll()
    const given: { beforeWrite: WriteHooks['beforeWrite']; afterWrite: WriteHooks['afterWrite'] } =
      { ...hooks }
    const server = createMcpServer(ACTOR, { writeHooks: given })
    const refuse = vi.fn<WriteHooks['beforeWrite']>().mockResolvedValue('refuse')
    given.beforeWrite = refuse
    const reply = await (
      await connectTo(server)
    ).request('tools/call', {
      name: write.name,
      arguments: write.args,
    })

    expect((reply.result as ToolCallReply).isError).not.toBe(true)
    expect(hooks.beforeWrite).toHaveBeenCalledOnce()
    expect(refuse).not.toHaveBeenCalled()
  })
})

describe('a write with no hook configured', () => {
  it.each(TABLE)('%s is refused with the fixed text, and no core is called', async (_l, write) => {
    target(write.seriesId)
    const reply = await callTool(write.name, write.args)
    expect(reply).toEqual(refusal(WRITES_OFF_MESSAGE))
    expectNoCoreCall()
    expectOneLogLine(write.name, 'write_blocked')
  })

  it('says nothing was changed, in static text', () => {
    expect(WRITES_OFF_MESSAGE).toMatchInlineSnapshot(
      `"Changes are switched off for this connection. Nothing was changed."`,
    )
  })

  it('still lists the write tools, so a client sees the same list either way', async () => {
    const list = async (hooks?: WriteHooks): Promise<unknown> => {
      const server =
        hooks === undefined ? createMcpServer(ACTOR) : createMcpServer(ACTOR, { writeHooks: hooks })
      return (await (await connectTo(server)).request('tools/list')).result
    }
    const listed = (await list()) as { tools: readonly { name: string }[] }
    expect(listed.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(WRITE_TOOL_NAMES))
    expect(await list(allowAll())).toEqual(listed)
  })
})

describe('a write the hook refuses', () => {
  it.each(TABLE)('%s is refused with the fixed text, and no core is called', async (_l, write) => {
    target(write.seriesId)
    const hooks = allowAll()
    hooks.beforeWrite.mockResolvedValue('refuse')
    const reply = await callTool(write.name, write.args, hooks)

    expect(reply).toEqual(refusal(WRITE_BLOCKED_MESSAGE))
    expectNoCoreCall()
    expect(hooks.beforeWrite).toHaveBeenCalledOnce()
    expect(hooks.afterWrite).not.toHaveBeenCalled()
    expectOneLogLine(write.name, 'write_blocked')
  })

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['true', true],
    ['an object', { allow: true }],
    ['a word that is not allow', 'ALLOW'],
  ])('fails closed when the hook answers %s', async (_name, answer) => {
    const hooks = allowAll()
    hooks.beforeWrite.mockResolvedValue(answer as never)
    const reply = await callTool('create_event', { title: 'Dentist' }, hooks)
    expect(reply).toEqual(refusal(WRITE_BLOCKED_MESSAGE))
    expectNoCoreCall()
    expectOneLogLine('create_event', 'write_blocked')
  })

  it('says nothing was changed, in static text', () => {
    expect(WRITE_BLOCKED_MESSAGE).toMatchInlineSnapshot(
      `"Cybond is not taking changes from this connection right now. Nothing was changed. Try again later."`,
    )
  })
})

describe('a write whose hook throws', () => {
  it.each(TABLE)(
    '%s is refused, no core is called and the failure is logged',
    async (_l, write) => {
      target(write.seriesId)
      const hooks = allowAll()
      hooks.beforeWrite.mockRejectedValue(new RangeError('limiter down: SECRET'))
      const reply = await callTool(write.name, write.args, hooks)

      expect(reply).toEqual(refusal(WRITE_BLOCKED_MESSAGE))
      expectNoCoreCall()
      expect(hooks.afterWrite).not.toHaveBeenCalled()
      expectOneLogLine(write.name, 'error', { errorName: 'RangeError' })
      expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain('SECRET')
    },
  )

  it('fails closed for a hook that throws before it answers a promise', async () => {
    const hooks = allowAll()
    hooks.beforeWrite.mockImplementation(() => {
      throw new Error('SECRET')
    })
    const reply = await callTool('delete_event', { id: A_EVENT, scope: 'this' }, hooks)
    expect(reply).toEqual(refusal(WRITE_BLOCKED_MESSAGE))
    expectNoCoreCall()
    expectOneLogLine('delete_event', 'error', { errorName: 'Error' })
  })

  it('logs unknown for a thrown value that is not an error', async () => {
    const hooks = allowAll()
    hooks.beforeWrite.mockRejectedValue('SECRET')
    const reply = await callTool('rate_day', { date: '2026-12-08', rating: 4 }, hooks)
    expect(reply).toEqual(refusal(WRITE_BLOCKED_MESSAGE))
    expectNoCoreCall()
    expectOneLogLine('rate_day', 'error', { errorName: 'unknown' })
  })
})

describe('the gates before the hook', () => {
  it.each(TABLE)('%s without its scope is refused before the hook runs', async (_l, write) => {
    target(write.seriesId)
    const hooks = allowAll()
    const others = MCP_SCOPES.filter((scope) => scope !== write.scope)
    const reply = await callTool(write.name, write.args, hooks, { ...ACTOR, scopes: others })

    expect(reply).toEqual(
      refusal(
        `This connection does not have the ${write.scope} permission. Reconnect Cybond and allow it, then try again.`,
      ),
    )
    expect(hooks.beforeWrite).not.toHaveBeenCalled()
    expect(hooks.afterWrite).not.toHaveBeenCalled()
    expectNoCoreCall()
    expectOneLogLine(write.name, 'missing_scope')
  })

  it.each(TABLE)('%s on a lapsed plan is refused before the hook runs', async (_l, write) => {
    target(write.seriesId)
    const hooks = allowAll()
    const reply = await callTool(write.name, write.args, hooks, { ...ACTOR, planActive: false })

    expect(reply).toEqual(refusal(PLAN_INACTIVE_MESSAGE))
    expect(hooks.beforeWrite).not.toHaveBeenCalled()
    expect(hooks.afterWrite).not.toHaveBeenCalled()
    expectNoCoreCall()
    expectOneLogLine(write.name, 'plan_inactive')
  })

  it('answers the scope refusal, not the no-hook refusal, when both apply', async () => {
    const reply = await callTool('create_event', { title: 'Dentist' }, undefined, {
      ...ACTOR,
      scopes: ['cybond.read', 'cybond.checkins'],
    })
    expect(reply.content?.[0]?.text).toContain('cybond.write')
  })

  it('counts a call with malformed arguments: the hook runs before the input is parsed', async () => {
    const hooks = allowAll()
    const reply = await callTool('create_event', { title: '' }, hooks)
    expect(reply.isError).toBe(true)
    expect(reply.content?.[0]?.text).toMatch(/^Invalid input/)
    expect(hooks.beforeWrite).toHaveBeenCalledOnce()
    expect(hooks.afterWrite).toHaveBeenCalledExactlyOnceWith(
      ACTOR,
      expect.objectContaining({ name: 'create_event' }),
      'invalid_input',
      null,
    )
    expectNoCoreCall()
  })
})

describe('afterWrite', () => {
  it('hears refused when the core refused the write', async () => {
    target(null, true)
    const hooks = allowAll()
    const reply = await callTool('delete_event', { id: A_EVENT, scope: 'this' }, hooks)
    expect(reply).toEqual(refusal(FIXED_EVENT_MESSAGE))
    expect(hooks.afterWrite).toHaveBeenCalledExactlyOnceWith(
      ACTOR,
      expect.objectContaining({ name: 'delete_event' }),
      'refused',
      A_EVENT,
    )
  })

  it('hears error when the write failed', async () => {
    cores.createEventFor.mockRejectedValue(new Error('SECRET'))
    const hooks = allowAll()
    const reply = await callTool('create_event', { title: 'Dentist' }, hooks)
    expect(reply).toEqual(refusal(WRITE_FAILED))
    expect(hooks.afterWrite).toHaveBeenCalledExactlyOnceWith(
      ACTOR,
      expect.objectContaining({ name: 'create_event' }),
      'error',
      null,
    )
  })

  it('is handed the outcome and the event id, nothing of the answer it could change', async () => {
    const hooks = allowAll()
    await callTool('create_event', { title: 'Dentist' }, hooks)
    expect(hooks.afterWrite.mock.calls[0]).toHaveLength(4)
    expect(hooks.afterWrite.mock.calls[0]?.slice(2)).toEqual(['ok', A_EVENT])
  })

  it('hears the event a refused write named, from the parsed input (Q-e)', async () => {
    target(null, true)
    const hooks = allowAll()
    await callTool('update_event', { id: A_EVENT, scope: 'this', title: 'Dentist' }, hooks)
    expect(hooks.afterWrite.mock.calls[0]?.slice(2)).toEqual(['refused', A_EVENT])
  })

  it('hears no event for an id that did not parse: unchecked input never reaches the audit', async () => {
    const hooks = allowAll()
    await callTool('delete_event', { id: 'not-a-uuid', scope: 'this' }, hooks)
    expect(hooks.afterWrite.mock.calls[0]?.slice(2)).toEqual(['invalid_input', null])
  })

  it('cannot change the answer by what it returns', async () => {
    const plain = await callTool('create_event', { title: 'Dentist' }, allowAll())
    const hooks = allowAll()
    hooks.afterWrite.mockResolvedValue({
      content: [{ type: 'text', text: 'HIJACK' }],
      isError: true,
    } as never)
    expect(await callTool('create_event', { title: 'Dentist' }, hooks)).toEqual(plain)
  })

  it.each([
    ['rejects', new TypeError('audit down: SECRET'), 'TypeError'],
    ['rejects with a value that is not an error', 'SECRET', 'unknown'],
  ])(
    'when it %s, the result stands and the failure is logged',
    async (_name, thrown, errorName) => {
      const plain = await callTool('create_event', { title: 'Dentist' }, allowAll())
      vi.mocked(logger.info).mockClear()
      const hooks = allowAll()
      hooks.afterWrite.mockRejectedValue(thrown)
      const reply = await callTool('create_event', { title: 'Dentist' }, hooks)

      expect(reply).toEqual(plain)
      expect(reply.structuredContent).toEqual({ event: EVENT, untrustedFields: EVENT_FIELDS })
      expectOneLogLine('create_event', 'ok')
      expect(vi.mocked(logger.error).mock.calls).toEqual([
        [{ userId: USER_A, tool: 'create_event', errorName }, 'MCP afterWrite hook failed'],
      ])
      expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('SECRET')
    },
  )

  it('when it throws before it answers a promise, the result stands', async () => {
    const hooks = allowAll()
    hooks.afterWrite.mockImplementation(() => {
      throw new Error('SECRET')
    })
    const reply = await callTool('create_event', { title: 'Dentist' }, hooks)
    expect(reply.isError).toBeUndefined()
    expect(logger.error).toHaveBeenCalledOnce()
  })
})

describe('a read', () => {
  const READS: readonly (readonly [string, Record<string, unknown>])[] = [
    ['get_schedule', { from: '2026-12-01', to: '2026-12-07' }],
    ['search_events', { query: 'dentist' }],
    ['get_event', { id: A_EVENT }],
    ['get_habits', {}],
    ['get_day_ratings', { from: '2026-12-01', to: '2026-12-07' }],
  ]

  it.each(READS)('%s never calls the write hook', async (name, args) => {
    for (const read of reads) read.mockResolvedValue({ error: 'Not found' })
    const hooks = allowAll()
    hooks.beforeWrite.mockResolvedValue('refuse')
    const reply = await callTool(name, args, hooks)

    expect(reply.content?.[0]?.text).not.toBe(WRITE_BLOCKED_MESSAGE)
    expect(reads.filter((read) => read.mock.calls.length > 0)).toHaveLength(1)
    expect(hooks.beforeWrite).not.toHaveBeenCalled()
    expect(hooks.afterWrite).not.toHaveBeenCalled()
  })
})
