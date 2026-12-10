// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

// How the server picks a tool's path (cybond-specs#37): only a tool whose kind
// is exactly `read` skips the write hooks. The tool lists are replaced here
// with stand-ins, one of them of a kind the types do not allow, because the
// real lists hold no such tool: the point is what happens when one appears.
// Also what the server asks of the write hooks before it is built at all.

const tools = vi.hoisted(() => ({ read: [] as unknown[], write: [] as unknown[] }))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/server/mcp/read-tools', () => ({
  get READ_TOOLS() {
    return tools.read
  },
}))
vi.mock('@/server/mcp/write-tools', () => ({
  get WRITE_TOOLS() {
    return tools.write
  },
}))

import { logger } from '@/lib/logger'
import { McpServer } from '@modelcontextprotocol/server'
import { ACTOR_ERROR, checkedActor, type McpActorClaims } from '@/server/mcp/actor'
import {
  WRITES_OFF_MESSAGE,
  WRITE_BLOCKED_MESSAGE,
  WRITE_HOOKS_ERROR,
  createMcpServer,
  type WriteHooks,
} from '@/server/mcp/server'
import type { McpTool } from '@/server/mcp/tool'
import { connectTo, type ToolCallReply } from '../../../tests/mocks/mcp-connection'

const USER_A = '0a000000-0000-4000-8000-00000000000a'
const ACTOR: McpActorClaims = {
  userId: USER_A,
  grantId: 'grant-a',
  clientName: 'Example Client',
  scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
  timeZone: 'UTC',
  planActive: true,
}

type Run = McpTool['run']

function standIn(name: string, kind: string, run: Run): McpTool {
  return {
    name,
    title: name,
    description: name,
    scope: 'cybond.read',
    // The type allows two kinds. A tool that reaches the server with a third is the case under test.
    kind: kind as McpTool['kind'],
    annotations: { readOnlyHint: kind === 'read', openWorldHint: false },
    failure: 'failed',
    inputSchema: z.strictObject({}),
    outputSchema: z.strictObject({ done: z.boolean() }),
    run,
  }
}

function hooksThat(decision: 'allow' | 'refuse'): {
  beforeWrite: ReturnType<typeof vi.fn<WriteHooks['beforeWrite']>>
  afterWrite: ReturnType<typeof vi.fn<WriteHooks['afterWrite']>>
} {
  return {
    beforeWrite: vi.fn<WriteHooks['beforeWrite']>().mockResolvedValue(decision),
    afterWrite: vi.fn<WriteHooks['afterWrite']>().mockResolvedValue(undefined),
  }
}

async function call(name: string, writeHooks?: WriteHooks): Promise<ToolCallReply> {
  const server =
    writeHooks === undefined ? createMcpServer(ACTOR) : createMcpServer(ACTOR, { writeHooks })
  const reply = await (await connectTo(server)).request('tools/call', { name, arguments: {} })
  expect(reply.error).toBeUndefined()
  return reply.result as ToolCallReply
}

const run = vi.fn<Run>()

beforeEach(() => {
  vi.clearAllMocks()
  run.mockResolvedValue({ outcome: 'ok', data: { done: true } })
  tools.read = [standIn('look', 'read', run)]
  tools.write = []
})

describe('the path a tool call takes', () => {
  const NOT_READ = ['audit', 'READ', 'read ', '', 'write']

  it.each(NOT_READ)(
    'a tool of kind "%s" is refused on a server with no write hooks, and never runs',
    async (kind) => {
      tools.read = [standIn('odd', kind, run)]

      const reply = await call('odd')

      expect(reply).toEqual({
        content: [{ type: 'text', text: WRITES_OFF_MESSAGE }],
        isError: true,
      })
      expect(run).not.toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledExactlyOnceWith(
        { userId: ACTOR.userId, tool: 'odd', outcome: 'write_blocked' },
        'MCP tool call',
      )
    },
  )

  it.each(NOT_READ)(
    'a tool of kind "%s" is stopped by a hook that refuses, and never runs',
    async (kind) => {
      tools.read = [standIn('odd', kind, run)]
      const hooks = hooksThat('refuse')

      const reply = await call('odd', hooks)

      expect(reply).toEqual({
        content: [{ type: 'text', text: WRITE_BLOCKED_MESSAGE }],
        isError: true,
      })
      expect(hooks.beforeWrite).toHaveBeenCalledTimes(1)
      expect(run).not.toHaveBeenCalled()
    },
  )

  it.each(NOT_READ)(
    'a tool of kind "%s" runs between both hooks when the first allows it',
    async (kind) => {
      tools.read = [standIn('odd', kind, run)]
      const hooks = hooksThat('allow')

      const reply = await call('odd', hooks)

      expect(reply.structuredContent).toEqual({ done: true })
      expect(hooks.beforeWrite).toHaveBeenCalledTimes(1)
      expect(run).toHaveBeenCalledTimes(1)
      expect(hooks.afterWrite).toHaveBeenCalledExactlyOnceWith(
        ACTOR,
        expect.objectContaining({ name: 'odd' }),
        'ok',
        null,
      )
    },
  )

  it('a tool whose kind is exactly read runs with no hooks, and meets none that are given', async () => {
    const hooks = hooksThat('refuse')

    expect((await call('look')).structuredContent).toEqual({ done: true })
    expect((await call('look', hooks)).structuredContent).toEqual({ done: true })

    expect(run).toHaveBeenCalledTimes(2)
    expect(hooks.beforeWrite).not.toHaveBeenCalled()
    expect(hooks.afterWrite).not.toHaveBeenCalled()
  })
})

describe('the write hooks a server is built with', () => {
  const hook = (): Promise<never> => Promise.reject(new Error('never called'))

  it.each([
    ['an empty object', {}],
    ['beforeWrite alone', { beforeWrite: hook }],
    ['afterWrite alone', { afterWrite: hook }],
    ['a beforeWrite that is an answer, not a function', { beforeWrite: 'allow', afterWrite: hook }],
    ['an afterWrite that is null', { beforeWrite: hook, afterWrite: null }],
    ['an afterWrite that is undefined', { beforeWrite: hook, afterWrite: undefined }],
    ['null', null],
    ['true', true],
    ['a function', hook],
    ['a string', 'allow'],
  ])('refuses to build with %s', (_what, writeHooks) => {
    expect(() => createMcpServer(ACTOR, { writeHooks: writeHooks as never })).toThrow(
      new TypeError(WRITE_HOOKS_ERROR),
    )
  })

  it('says what is missing in static text', () => {
    expect(WRITE_HOOKS_ERROR).toBe(
      'writeHooks must be { beforeWrite, afterWrite }, both functions. No server was built.',
    )
  })

  it('builds with both hooks, and with none at all (every write is then refused)', () => {
    expect(() => createMcpServer(ACTOR, { writeHooks: hooksThat('allow') })).not.toThrow()
    expect(() => createMcpServer(ACTOR)).not.toThrow()
    expect(() => createMcpServer(ACTOR, {})).not.toThrow()
  })
})

// The actor is the identity every tool acts as and the grant every gate
// reads. A value of the wrong type is read loosely by plain code: `includes`
// on a string matches a substring, and any non-empty string is a true plan.
describe('the actor a server is built for', () => {
  const BAD: readonly (readonly [string, unknown])[] = [
    ['scopes that are one string', { ...ACTOR, scopes: 'cybond.read' }],
    [
      'scopes that are a string holding every scope',
      { ...ACTOR, scopes: 'cybond.read cybond.write' },
    ],
    ['a scope it does not know', { ...ACTOR, scopes: ['cybond.read', 'cybond.admin'] }],
    ['a scope that is part of a known one', { ...ACTOR, scopes: ['cybond'] }],
    ['an empty scope', { ...ACTOR, scopes: [''] }],
    ['a scope that is not a string', { ...ACTOR, scopes: [1] }],
    ['scopes that are a set', { ...ACTOR, scopes: new Set(['cybond.read']) }],
    ['scopes that answer includes themselves', { ...ACTOR, scopes: { includes: () => true } }],
    ['null scopes', { ...ACTOR, scopes: null }],
    ['no scopes', { ...ACTOR, scopes: undefined }],
    ['a plan that is the string true', { ...ACTOR, planActive: 'true' }],
    ['a plan that is the string false', { ...ACTOR, planActive: 'false' }],
    ['a plan that is 1', { ...ACTOR, planActive: 1 }],
    ['a null plan', { ...ACTOR, planActive: null }],
    ['no plan', { ...ACTOR, planActive: undefined }],
    ['an empty userId', { ...ACTOR, userId: '' }],
    ['a blank userId', { ...ACTOR, userId: '   ' }],
    ['a userId that is no uuid', { ...ACTOR, userId: 'user-a' }],
    ['a userId with a line break after it', { ...ACTOR, userId: `${USER_A}\n` }],
    ['a userId that is a number', { ...ACTOR, userId: 1 }],
    ['a userId that is a list', { ...ACTOR, userId: [USER_A] }],
    ['a null userId', { ...ACTOR, userId: null }],
    ['no userId', { ...ACTOR, userId: undefined }],
    ['an empty grantId', { ...ACTOR, grantId: '' }],
    ['no grantId', { ...ACTOR, grantId: undefined }],
    ['a clientName that is not text', { ...ACTOR, clientName: 1 }],
    ['a timeZone that is not text', { ...ACTOR, timeZone: null }],
    ['a key it does not know', { ...ACTOR, admin: true }],
    ['null', null],
    ['nothing', undefined],
    ['a string', USER_A],
    ['a list', [ACTOR]],
  ]

  it.each(BAD)(
    'refuses to build for an actor with %s, before any tool is registered',
    (_what, actor) => {
      const registerTool = vi.spyOn(McpServer.prototype, 'registerTool')

      expect(() => createMcpServer(actor as never)).toThrow(new TypeError(ACTOR_ERROR))
      expect(() => createMcpServer(actor as never, { writeHooks: hooksThat('allow') })).toThrow(
        new TypeError(ACTOR_ERROR),
      )
      expect(registerTool).not.toHaveBeenCalled()
      registerTool.mockRestore()
    },
  )

  it('says what an actor is in static text, with none of the values it was given', () => {
    expect(ACTOR_ERROR).toBe(
      'actor must be { userId, grantId, clientName, scopes, timeZone, planActive }: a uuid userId, known scopes in an array and a boolean planActive. No server was built.',
    )
    let message = ''
    try {
      createMcpServer({ ...ACTOR, userId: 'secret-user', scopes: 'secret-scope' } as never)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toBe(ACTOR_ERROR)
  })

  it.each([
    ['every scope', ACTOR.scopes],
    ['one scope', ['cybond.checkins']],
    ['no scope at all: every call is then refused', []],
  ])('builds for an actor with %s', (_what, scopes) => {
    expect(() => createMcpServer({ ...ACTOR, scopes } as McpActorClaims)).not.toThrow()
    expect(() =>
      createMcpServer({ ...ACTOR, scopes, planActive: false } as McpActorClaims),
    ).not.toThrow()
  })

  it('acts as the actor it checked: a scope added to the caller’s list afterwards grants nothing', async () => {
    const scopes: McpActorClaims['scopes'][number][] = []
    const connection = await connectTo(createMcpServer({ ...ACTOR, scopes }))
    scopes.push('cybond.read')

    const reply = await connection.request('tools/call', { name: 'look', arguments: {} })

    expect((reply.result as ToolCallReply).isError).toBe(true)
    expect(run).not.toHaveBeenCalled()
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      { userId: USER_A, tool: 'look', outcome: 'missing_scope' },
      'MCP tool call',
    )
  })
})

describe('checkedActor', () => {
  it('answers a frozen copy: no code a tool runs can widen its scopes or change who it is', () => {
    const actor = checkedActor({ ...ACTOR, scopes: ['cybond.checkins'] })

    expect(Object.isFrozen(actor)).toBe(true)
    expect(Object.isFrozen(actor.scopes)).toBe(true)
    expect(() => (actor.scopes as string[]).push('cybond.write')).toThrow(TypeError)
    expect(() => {
      ;(actor as { userId: string }).userId = USER_A
    }).toThrow(TypeError)
    expect(actor.scopes).toEqual(['cybond.checkins'])
  })
})
