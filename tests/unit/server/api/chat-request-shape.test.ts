import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { NextRequest } from 'next/server'

// The wire request /api/chat sends, per tier. The route runs for real on the
// real AI SDK and the real @ai-sdk/anthropic provider; only `fetch` is faked, so
// no model is ever called. Both live models (Claude Sonnet 5.6 and Claude Opus
// 5.6) think adaptively, always, and answer 400 to a forced tool_choice ('any'
// or 'tool'), to any thinking parameter that is not adaptive (disabled,
// between_tools, or a budget_tokens one), to a sampling parameter (temperature,
// top_p, top_k) and to an assistant prefill.
// @ai-sdk/anthropic 4.0.120 does not list the 5.6 ids; it resolves them by
// family to the claude-sonnet-5 and claude-opus-5 rows, which accept a forced
// tool choice and disabled thinking, so the provider would pass either to the
// wire untouched. The wire assertions below are the guard; the SDK's warning
// logger is pinned too, for what it still drops (a sampling parameter).

interface WireMessage {
  readonly role: string
  readonly content: ReadonlyArray<{ readonly type: string; readonly [key: string]: unknown }>
}

interface WireRequest {
  readonly model: string
  readonly output_config?: Readonly<Record<string, unknown>>
  readonly messages: readonly WireMessage[]
  readonly tool_choice?: { readonly type: string }
  readonly thinking?: { readonly type: string }
  readonly tools?: readonly unknown[]
  readonly [key: string]: unknown
}

const { requests, replies, warnings, fakeFetch, mockHistory, mockConvWhere } = vi.hoisted(() => {
  const requests: WireRequest[] = []
  const replies: string[] = []
  const warnings: unknown[] = []
  const fakeFetch = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    requests.push(JSON.parse(String(init?.body)) as WireRequest)
    const body = replies.shift()
    if (body === undefined) throw new Error('no canned reply left')
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  })
  const mockHistory = vi.fn()
  const mockConvWhere = vi.fn()
  return { requests, replies, warnings, fakeFetch, mockHistory, mockConvWhere }
})

vi.mock('@ai-sdk/anthropic', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ai-sdk/anthropic')>()
  return {
    ...actual,
    createAnthropic: (settings: Parameters<typeof actual.createAnthropic>[0]) =>
      actual.createAnthropic({ ...settings, apiKey: 'test-key', fetch: fakeFetch }),
  }
})
vi.mock('@/env', () => ({ env: { ANTHROPIC_API_KEY: 'test-key' } }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => {
  // The history read (readReplayHistory) ends at its order, oldest first.
  const orderBy = vi.fn(() => mockHistory())
  const historyFrom = vi.fn(() => ({ where: vi.fn(() => ({ orderBy })) }))
  const convFrom = vi.fn(() => ({ where: mockConvWhere }))
  return {
    db: {
      query: { users: { findFirst: vi.fn().mockResolvedValue({ id: 'u1' }) } },
      // #878: the user turn stores insert-first (onConflictDoNothing + returning).
      insert: vi.fn(() => ({
        values: vi.fn(() =>
          Object.assign(Promise.resolve([]), {
            onConflictDoNothing: () => ({ returning: async () => [{ id: 'stored-row' }] }),
          }),
        ),
      })),
      select: vi.fn((projection?: unknown) =>
        projection ? { from: convFrom } : { from: historyFrom },
      ),
    },
  }
})
vi.mock('@/db/schema', () => ({ users: {}, messages: {}, conversations: { model: {} } }))
vi.mock('drizzle-orm', () => ({
  eq: vi.fn(),
  ne: vi.fn(),
  desc: vi.fn(),
  asc: vi.fn(),
  gte: vi.fn(),
  and: vi.fn(),
  isNull: vi.fn(),
  sql: vi.fn(),
}))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
// cybond-specs#48: the one-turn lock is the route's own test's concern; held here.
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: vi.fn(async () => ({ status: 'held', release: async () => {} })),
}))
vi.mock('@/server/queries/conversation-expiry', () => ({
  bumpConversationExpiryForUser: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: vi.fn().mockResolvedValue(100),
  storeChargedReply: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/chat/context-builder', () => ({
  buildContextBlock: vi.fn().mockResolvedValue('test-context-block'),
}))
vi.mock('@/lib/chat/system-prompt', () => ({ buildSystemPrompt: vi.fn(() => 'test-system') }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn().mockResolvedValue('UTC') }))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/queries/cy-goals', () => ({
  getCyGoals: vi.fn().mockResolvedValue([]),
  getCyMeasure: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))

import type { Experimental_LogWarningsFunction } from 'ai'
import { auth } from '@/auth'
import { POST } from '@/app/api/chat/route'

interface WarningLoggerGlobal {
  AI_SDK_LOG_WARNINGS?: Experimental_LogWarningsFunction | false
}

const warningGlobal = globalThis as WarningLoggerGlobal

const CONVO_ID = '123e4567-e89b-12d3-a456-426614174000'
const SONNET_MODEL_ID = 'claude-sonnet-5-6'
const OPUS_MODEL_ID = 'claude-opus-5-6'
const FORCED_TOOL_CHOICES = ['any', 'tool']
// The effort the route sets on every call, both tiers: medium, set explicitly.
// It equals the 5.6 API default, which is what the eval harness measures.
const CHAT_EFFORT = 'medium'

function sse(events: ReadonlyArray<Record<string, unknown>>): string {
  return events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('')
}

function messageStart(model: string): Record<string, unknown> {
  return {
    type: 'message_start',
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  }
}

function messageEnd(stopReason: string, extra: Record<string, unknown> = {}) {
  return [
    {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null, ...extra },
      usage: { output_tokens: 5 },
    },
    { type: 'message_stop' },
  ]
}

function textBlock(index: number, text: string) {
  return [
    { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index },
  ]
}

/** A thinking block, then a getGoals call: the turn that makes the tool loop take a second step. */
function toolTurn(model: string): string {
  return sse([
    messageStart(model),
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'toolu_1', name: 'getGoals', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: '{}' },
    },
    { type: 'content_block_stop', index: 1 },
    ...messageEnd('tool_use'),
  ])
}

function textTurn(model: string, text: string): string {
  return sse([messageStart(model), ...textBlock(0, text), ...messageEnd('end_turn')])
}

function refusalTurn(model: string): string {
  return sse([
    messageStart(model),
    ...messageEnd('refusal', { stop_details: { type: 'refusal', category: 'cyber' } }),
  ])
}

async function send(content = 'what are my goals?'): Promise<string> {
  const res = await POST(
    new NextRequest('http://localhost/api/chat', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content }], conversationId: CONVO_ID }),
      headers: { 'content-type': 'application/json' },
    }),
  )
  expect(res.status).toBe(200)
  // Draining the UI stream drives every model step.
  return res.text()
}

function expectWireSafe(request: WireRequest): void {
  expect(FORCED_TOOL_CHOICES).not.toContain(request.tool_choice?.type)
  // No thinking parameter at all: omitted is adaptive on both 5.6 ids, and
  // every other form (disabled, between_tools, a budget) is a 400 there.
  expect(request).not.toHaveProperty('thinking')
  expect(JSON.stringify(request)).not.toMatch(/budget_tokens|between_tools/)
  // Effort is explicit, and it is the only output setting sent.
  expect(request.output_config).toEqual({ effort: CHAT_EFFORT })
  expect(request).not.toHaveProperty('temperature')
  expect(request).not.toHaveProperty('top_p')
  expect(request).not.toHaveProperty('top_k')
  expect(request.messages.at(-1)?.role).toBe('user')
}

describe('/api/chat wire request', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    requests.length = 0
    replies.length = 0
    warnings.length = 0
    warningGlobal.AI_SDK_LOG_WARNINGS = (options) => {
      warnings.push(...options.warnings)
    }
    vi.mocked(auth).mockResolvedValue({ user: { id: 'u1' } } as never)
    mockConvWhere.mockResolvedValue([{ model: 'sonnet' }])
    mockHistory.mockResolvedValue([{ role: 'user', content: 'what are my goals?' }])
  })

  afterAll(() => {
    delete warningGlobal.AI_SDK_LOG_WARNINGS
  })

  it.each([
    ['sonnet', SONNET_MODEL_ID],
    ['opus', OPUS_MODEL_ID],
  ])('%s tier: both steps of a tool turn carry no 400-prone field', async (tier, modelId) => {
    mockConvWhere.mockResolvedValue([{ model: tier }])
    replies.push(toolTurn(modelId), textTurn(modelId, 'You have no goals yet.'))
    await send()

    expect(requests).toHaveLength(2)
    // Nothing the route asked for was dropped or rewritten on the way out.
    expect(warnings).toEqual([])
    for (const request of requests) {
      expect(request.model).toBe(modelId)
      expect(request.tools?.length).toBeGreaterThan(0)
      expectWireSafe(request)
    }
    // The second step hands the thinking block back unchanged, ahead of the tool call.
    const assistant = requests[1]!.messages.at(-2)!
    expect(assistant.role).toBe('assistant')
    expect(assistant.content.map((block) => block.type)).toEqual(['thinking', 'tool_use'])
    expect(assistant.content[0]).toMatchObject({ thinking: 'hm', signature: 'sig' })
  })

  it('a legacy haiku row runs on the Sonnet model', async () => {
    mockConvWhere.mockResolvedValue([{ model: 'haiku' }])
    replies.push(textTurn(SONNET_MODEL_ID, 'Hi'))
    await send()
    expect(requests[0]!.model).toBe(SONNET_MODEL_ID)
  })

  it('a newest stored assistant row never becomes a prefill', async () => {
    // Rows come oldest first. A request can no longer carry an assistant turn
    // (#332, #274), but a legacy row stored that way still must not end the request.
    mockHistory.mockResolvedValue([
      { role: 'user', content: 'what are my goals?' },
      { role: 'assistant', content: 'posed as the assistant' },
    ])
    replies.push(textTurn(SONNET_MODEL_ID, 'Hi'))
    await send()
    expectWireSafe(requests[0]!)
  })

  it('a refusal reaches the client as finishReason content-filter, not as an error', async () => {
    replies.push(refusalTurn(SONNET_MODEL_ID))
    const uiStream = await send()
    const chunks = uiStream
      .split('\n')
      .filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice('data: '.length)) as { type: string })
    expect(chunks).toContainEqual(
      expect.objectContaining({ type: 'finish', finishReason: 'content-filter' }),
    )
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false)
    // #275, owner ruling: the refused turn is not charged.
    const { storeChargedReply } = await import('@/server/queries/tokens')
    expect(storeChargedReply).not.toHaveBeenCalled()
  })
})
