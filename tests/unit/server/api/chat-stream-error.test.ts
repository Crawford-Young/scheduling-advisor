// #335: the chat route against the REAL AI SDK streamText, driven by an
// offline mock model. Proves how ai v7 ends a turn whose provider stream
// errors after some text (onEnd runs, finishReason 'error', the partial text
// in responseMessages) and that such a turn is neither stored nor charged,
// and that no provider error text reaches the browser.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import type { MockLanguageModelV4 } from 'ai/test'

// The provider stream part type, read off the mock model (no direct
// @ai-sdk/provider dependency).
type StreamResult = Awaited<ReturnType<MockLanguageModelV4['doStream']>>
type LanguageModelV4StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never

const { mockInsertValues, mockInsert, mockSelect, model } = vi.hoisted(() => {
  const mockInsertValues = vi.fn().mockResolvedValue([])
  const mockInsert = vi.fn().mockReturnValue({ values: mockInsertValues })
  // The history read returns the user turn the route just stored.
  const mockLimit = vi.fn().mockResolvedValue([{ role: 'user', content: 'hi' }])
  const mockOrderBy = vi.fn().mockReturnValue({ limit: mockLimit })
  const mockSelectWhere = vi.fn().mockReturnValue({ orderBy: mockOrderBy })
  const mockFrom = vi.fn().mockReturnValue({ where: mockSelectWhere })
  const mockConvWhere = vi.fn().mockResolvedValue([{ model: 'sonnet' }])
  const mockConvFrom = vi.fn().mockReturnValue({ where: mockConvWhere })
  const mockSelect = vi.fn((projection?: unknown) =>
    projection ? { from: mockConvFrom } : { from: mockFrom },
  )
  // One entry per provider call (step): the parts it streams, or an error it
  // throws, which stands for a call that fails before any output.
  const model: { plan: Array<{ parts?: unknown[]; throws?: Error }>; calls: number } = {
    plan: [],
    calls: 0,
  }
  return { mockInsertValues, mockInsert, mockSelect, model }
})

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => ({
  db: {
    query: { users: { findFirst: vi.fn().mockResolvedValue({ timezone: 'UTC' }) } },
    insert: mockInsert,
    select: mockSelect,
  },
}))
vi.mock('@/db/schema', () => ({
  users: {},
  messages: {},
  conversations: { model: {} },
  events: {},
}))
vi.mock('@/lib/ai', () => ({ tierModels: { sonnet: 'unused', opus: 'unused' } }))
vi.mock('@/lib/chat/model-tiers', async () => {
  const { MockLanguageModelV4, convertArrayToReadableStream } = await import('ai/test')
  const mockModel = new MockLanguageModelV4({
    doStream: async () => {
      const step = model.plan[Math.min(model.calls++, model.plan.length - 1)]!
      if (step.throws) throw step.throws
      return {
        stream: convertArrayToReadableStream(step.parts as LanguageModelV4StreamPart[]),
      }
    },
  })
  return {
    MODEL_TIERS: {
      sonnet: { tier: 'sonnet', model: mockModel, multiplier: 1, label: 'Sonnet' },
      opus: { tier: 'opus', model: mockModel, multiplier: 2, label: 'Opus' },
    },
  }
})
vi.mock('@/server/actions/conversations', () => ({
  bumpConversationExpiry: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: vi.fn().mockResolvedValue(100),
  deductTokens: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/chat/context-builder', () => ({
  buildContextBlock: vi.fn().mockResolvedValue('test-context-block'),
}))
vi.mock('@/server/viewer-zone', () => ({
  getViewerTimeZone: vi.fn().mockResolvedValue('UTC'),
}))
vi.mock('@/lib/chat/system-prompt', () => ({
  buildSystemPrompt: vi.fn(() => 'test-system-prompt'),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/queries/cy-goals', () => ({ getCyGoals: vi.fn(), getCyMeasure: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('drizzle-orm', () => ({ eq: vi.fn(), desc: vi.fn(), and: vi.fn(), isNull: vi.fn() }))

import { auth } from '@/auth'
import { deductTokens } from '@/server/queries/tokens'
import { bumpConversationExpiry } from '@/server/actions/conversations'
import { logger } from '@/lib/logger'
import { POST } from '@/app/api/chat/route'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'

const CONVO_ID = '123e4567-e89b-12d3-a456-426614174000'
const PROVIDER_ERROR_TEXT = 'overloaded_error: upstream node 7 detail'
const USAGE = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 200, text: 200, reasoning: 0 },
}

async function runTurn(): Promise<string> {
  vi.mocked(auth).mockResolvedValue({ user: { id: 'u1' } } as never)
  const res = await POST(
    new NextRequest('http://localhost/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        conversationId: CONVO_ID,
      }),
      headers: { 'content-type': 'application/json' },
    }),
  )
  // Draining the body drives the stream to its end, onEnd included.
  return res.text()
}

function assistantInserts(): unknown[] {
  return mockInsertValues.mock.calls.filter(
    ([row]) => (row as { role: string }).role === 'assistant',
  )
}

describe('POST /api/chat with the real AI SDK stream (#335)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    model.calls = 0
  })

  describe('a provider error after some text', () => {
    beforeEach(() => {
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Sure, here is the fir' },
            // What @ai-sdk/anthropic enqueues for an SSE `error` event: an
            // error part and no finish part.
            { type: 'error', error: new Error(PROVIDER_ERROR_TEXT) },
          ],
        },
      ]
    })

    it('stores no assistant row, not even the partial text', async () => {
      await runTurn()
      expect(assistantInserts()).toEqual([])
    })

    it('deducts no tokens', async () => {
      await runTurn()
      expect(deductTokens).not.toHaveBeenCalled()
    })

    it('still logs its usage, flagged failed, and bumps the expiry as usual', async () => {
      await runTurn()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ failed: true, refused: false }),
        'chat token usage',
      )
      expect(bumpConversationExpiry).toHaveBeenCalledWith(CONVO_ID)
    })

    it('sends the browser a plain error, never the provider text', async () => {
      const body = await runTurn()
      expect(body).toContain('"type":"error"')
      expect(body).toContain(JSON.stringify(CHAT_STREAM_ERROR_MESSAGE))
      expect(body).not.toContain(PROVIDER_ERROR_TEXT)
      expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'chat stream error')
    })
  })

  it('a first provider call that fails before any output never reaches onEnd: nothing stored or charged', async () => {
    model.plan = [{ throws: new Error(PROVIDER_ERROR_TEXT) }]
    const body = await runTurn()
    expect(assistantInserts()).toEqual([])
    expect(deductTokens).not.toHaveBeenCalled()
    expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), 'chat token usage')
    expect(body).not.toContain(PROVIDER_ERROR_TEXT)
  })

  // A later step's call failing before output ends the stream with an error
  // part and no finish part, so onEnd runs on step 1 (finish reason
  // 'tool-calls'). The turn still failed: nothing stored or charged.
  it('a later step that fails before any output: nothing stored or charged, logged failed', async () => {
    model.plan = [
      {
        parts: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't0' },
          { type: 'text-delta', id: 't0', delta: 'Let me look. ' },
          { type: 'text-end', id: 't0' },
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'showLifeBalance',
            input: JSON.stringify({ categories: [{ label: 'Work', minutes: 60 }] }),
          },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool_use' },
            usage: USAGE,
          },
        ],
      },
      { throws: new Error(PROVIDER_ERROR_TEXT) },
    ]
    const body = await runTurn()
    expect(model.calls).toBeGreaterThanOrEqual(2)
    expect(assistantInserts()).toEqual([])
    expect(deductTokens).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ failed: true }),
      'chat token usage',
    )
    expect(body).not.toContain(PROVIDER_ERROR_TEXT)
  })

  // #352: a stream cut off server- or provider-side with no error is a turn
  // the user never got, like #335. Anthropic closes such a stream with a
  // synthetic finish 'interrupted'; another provider may send no finish part.
  describe('a stream cut off with no error', () => {
    const textSoFar = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'Sure, here is the fir' },
    ]
    const cases = [
      {
        name: "finish 'interrupted'",
        parts: [
          ...textSoFar,
          {
            type: 'finish',
            finishReason: { unified: 'interrupted', raw: undefined },
            usage: USAGE,
          },
        ],
      },
      { name: 'no finish part', parts: textSoFar },
    ]

    it.each(cases)('$name: no store, no charge, usage logged failed', async ({ parts }) => {
      model.plan = [{ parts }]
      await runTurn()
      expect(assistantInserts()).toEqual([])
      expect(deductTokens).not.toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ failed: true }),
        'chat token usage',
      )
    })

    // useChat only drops the partial reply and shows Retry on an error chunk;
    // a plain finish would leave the cut-off text on screen as the answer.
    it.each(cases)('$name: the browser gets the plain error chunk', async ({ parts }) => {
      model.plan = [{ parts }]
      const body = await runTurn()
      expect(body).toContain(
        JSON.stringify({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE }),
      )
    })
  })

  it('a turn that finishes normally is still stored and charged', async () => {
    model.plan = [
      {
        parts: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'All done.' },
          { type: 'text-end', id: 't1' },
          { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: USAGE },
        ],
      },
    ]
    await runTurn()
    expect(assistantInserts()).toEqual([
      [{ conversationId: CONVO_ID, role: 'assistant', content: 'All done.' }],
    ])
    expect(deductTokens).toHaveBeenCalledWith('u1', 1200)
  })
})
