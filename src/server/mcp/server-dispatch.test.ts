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
import type { McpActor } from '@/server/mcp/actor'
import {
  WRITES_OFF_MESSAGE,
  WRITE_BLOCKED_MESSAGE,
  WRITE_HOOKS_ERROR,
  createMcpServer,
  type WriteHooks,
} from '@/server/mcp/server'
import type { McpTool } from '@/server/mcp/tool'
import { connectTo, type ToolCallReply } from '../../../tests/mocks/mcp-connection'

const ACTOR: McpActor = {
  userId: 'user-a',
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
