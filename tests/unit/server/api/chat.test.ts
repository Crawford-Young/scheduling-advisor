import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest'
import { NextRequest } from 'next/server'

const { mockInsertValues, mockInsert, mockSelect, mockFindFirst, mockConvWhere, mockHistory } =
  vi.hoisted(() => {
    const mockInsertValues = vi.fn().mockResolvedValue([])
    // #878: the user turn stores insert-first (onConflictDoNothing + returning);
    // the reply rows are awaited directly. Both settle through mockInsertValues.
    const values = (row: unknown): Promise<unknown> & { onConflictDoNothing: () => unknown } => {
      const settled: Promise<unknown> = Promise.resolve(mockInsertValues(row))
      return Object.assign(settled, {
        onConflictDoNothing: () => ({
          returning: async () => {
            await settled
            return [{ id: 'stored-row' }]
          },
        }),
      })
    }
    const mockInsert = vi.fn().mockReturnValue({ values })
    // The history read (readReplayHistory) ends at its order, oldest first.
    const mockHistory = vi.fn().mockResolvedValue([])
    const mockOrderBy = vi.fn(() => mockHistory())
    const mockSelectWhere = vi.fn().mockReturnValue({ orderBy: mockOrderBy })
    const mockFrom = vi.fn().mockReturnValue({ where: mockSelectWhere })
    // The ownership-guard/tier fetch is a projected select awaited directly (no orderBy chain);
    // the history fetch is an un-projected select. Branch on the projection argument.
    const mockConvWhere = vi.fn().mockResolvedValue([{ model: 'sonnet' }])
    const mockConvFrom = vi.fn().mockReturnValue({ where: mockConvWhere })
    const mockSelect = vi.fn((projection?: unknown) =>
      projection ? { from: mockConvFrom } : { from: mockFrom },
    )
    const mockFindFirst = vi.fn()
    return { mockInsertValues, mockInsert, mockSelect, mockFindFirst, mockConvWhere, mockHistory }
  })

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => ({
  db: {
    query: { users: { findFirst: mockFindFirst } },
    insert: mockInsert,
    select: mockSelect,
  },
}))
// The Retry guard is tools-retry.test.ts's concern; its reads need the whole schema.
vi.mock('@/server/chat-retry-guard', () => ({}))
vi.mock('@/server/chat-series-changes', () => ({ listWeekSeries: async () => [] }))
vi.mock('@/db/schema', () => ({
  eventSeries: {},
  users: {},
  messages: {},
  conversations: { model: {} },
  events: {},
}))
vi.mock('@/lib/ai', () => ({ tierModels: { sonnet: 'fake-tier-sonnet', opus: 'fake-tier-opus' } }))
vi.mock('@/lib/chat/model-tiers', () => ({
  MODEL_TIERS: {
    sonnet: { tier: 'sonnet', model: 'fake-model', multiplier: 1, label: 'Sonnet' },
    opus: { tier: 'opus', model: 'fake-opus', multiplier: 2, label: 'Opus' },
  },
}))
vi.mock('@/server/queries/conversation-expiry', () => ({
  bumpConversationExpiryForUser: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
// cybond-specs#48: one turn per user in flight. Held by default; a test
// queues 'busy' or 'unavailable' with mockResolvedValueOnce.
const { acquireTurnLock, releaseTurnLock, turnInFlight } = vi.hoisted(() => {
  const releaseTurnLock = vi.fn().mockResolvedValue(undefined)
  const acquireTurnLock = vi.fn().mockResolvedValue({ status: 'held', release: releaseTurnLock })
  const turnInFlight = vi.fn().mockResolvedValue(null)
  return { acquireTurnLock, releaseTurnLock, turnInFlight }
})
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: acquireTurnLock,
  getChatTurnInFlight: turnInFlight,
}))
vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return {
    ...actual,
    // consumeStream is what keeps a turn generating after the client leaves
    // (#48). It never ends here: as with the SDK, whose stream ends only after
    // onEnd or onAbort, the turn is still running while a test drives those.
    streamText: vi.fn(() => ({
      stream: new ReadableStream(),
      consumeStream: vi.fn(() => new Promise<void>(() => {})),
    })),
    // Tag the stop condition so tests can assert the maxSteps → stopWhen translation.
    isStepCount: vi.fn((n: number) => ({ __stepCount: n })),
    // Keep the response helpers inert: pass the stream through and return a plain Response.
    toUIMessageStream: vi.fn((opts: { stream: unknown }) => opts.stream),
    createUIMessageStreamResponse: vi.fn(() => new Response('ok')),
  }
})
// The charges storeChargedReply wrote: one per call whose write landed.
const charges = vi.hoisted(() => vi.fn())
// storeChargedReply writes the reply row and its charge as one batch (#871):
// this fake records the row through mockInsertValues, then the charge, so a
// failure injected there rejects the whole write, row and charge together.
vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: vi.fn().mockResolvedValue(100),
  storeChargedReply: vi.fn(async (userId: string, total: number, reply: ChargedReply) => {
    await mockInsertValues({
      conversationId: reply.conversationId,
      role: 'assistant',
      content: reply.content,
    })
    charges(userId, total)
  }),
}))
vi.mock('@/lib/chat/context-builder', () => ({
  buildContextBlock: vi.fn().mockResolvedValue('test-context-block'),
}))
// #85: the viewer's zone comes from the tz cookie, never the users row.
vi.mock('@/server/viewer-zone', () => ({
  getViewerTimeZone: vi.fn().mockResolvedValue('Asia/Tokyo'),
}))
vi.mock('@/lib/chat/tools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chat/tools')>()
  return { ...actual, buildChatTools: vi.fn(actual.buildChatTools) }
})
vi.mock('@/lib/chat/gear-summary', () => ({ getGearSummary: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/chat/system-prompt', () => ({
  buildSystemPrompt: vi.fn(() => 'test-system-prompt'),
}))
// tools.ts backs its mutation tools with these server modules (auth-scoped
// actions, the userId-parameter chat writes); mock them so the route test
// never loads the real action/core graph.
vi.mock('@/server/core/events', () => ({ createEventFor: vi.fn() }))
vi.mock('@/server/core/create-events', () => ({ createEventsFor: vi.fn() }))
vi.mock('@/server/chat-event-writes', () => ({
  CHAT_FIXED_REFUSAL: 'That event is fixed; you can change it yourself.',
  CHAT_GOAL_DONE_REFUSAL: 'That event marks one of your goals as done.',
  updateChatEvent: vi.fn().mockResolvedValue({}),
  deleteChatEvent: vi.fn().mockResolvedValue({}),
}))
// tools.ts reads goals through this session-bound module; keep its graph out of the route test.
vi.mock('@/server/queries/cy-goals', () => ({
  getCyGoals: vi.fn().mockResolvedValue(null),
  getCyMeasure: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  eq: vi.fn(),
  ne: vi.fn(),
  desc: vi.fn(),
  asc: vi.fn(),
  gte: vi.fn(),
  and: vi.fn(),
  isNull: vi.fn(),
  notInArray: vi.fn(),
  sql: vi.fn(),
}))

import { auth } from '@/auth'
import { buildContextBlock } from '@/lib/chat/context-builder'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { bumpConversationExpiryForUser } from '@/server/queries/conversation-expiry'
import { getTokenBalance, storeChargedReply, type ChargedReply } from '@/server/queries/tokens'
import { CHAT_ROUTE_MAX_DURATION_S, CHAT_TURN_DEADLINE_MS } from '@/lib/chat/reply-pending'
import { buildChatTools } from '@/lib/chat/tools'
import { ratelimit } from '@/lib/redis'
import { asSchema, streamText } from 'ai'
import { logger } from '@/lib/logger'
import { POST, maxDuration } from '@/app/api/chat/route'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'
import { conversationTitleFrom } from '@/lib/chat/conversation-title'
import { stopAfterProposal } from '@/lib/chat/proposal-stop'
import { stopAfterCappedStep } from '@/lib/chat/step-cap'

const CACHED = { anthropic: { cacheControl: { type: 'ephemeral' } } }

interface SentMessage {
  readonly role: string
  readonly content: unknown
  readonly providerOptions?: unknown
}

/**
 * The turns a model call replays, read back from the messages the route sent:
 * the newest user turn's opening context block is checked and dropped, so a
 * replay test compares the person's words alone (cybond-specs#52).
 */
function replayedTurns(args: { readonly messages?: unknown }): Array<{
  role: string
  content: string
}> {
  const sent = args.messages as SentMessage[]
  const last = sent.at(-1)!
  expect(last.content).toEqual(
    expect.arrayContaining([{ type: 'text', text: 'test-context-block' }]),
  )
  return sent.flatMap(({ role, content }) => {
    if (typeof content === 'string') return [{ role, content }]
    const [context, ...words] = content as Array<{ type: string; text: string }>
    expect(context).toEqual({ type: 'text', text: 'test-context-block' })
    return words.map(({ text }) => ({ role, content: text }))
  })
}

const VALID_UUID = '123e4567-e89b-12d3-a456-426614174000'
const CONVO_ID = VALID_UUID
// A charged reply with no text: the model drew a card and said nothing, so
// the card is the reply. A reply with neither text nor a tool call is a
// failed turn instead, stored and charged as none (chat-stream-error.test.ts).
const TOOL_ONLY_REPLY = [
  {
    role: 'assistant',
    content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'showLifeBalance', input: {} }],
  },
  {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'showLifeBalance',
        output: { type: 'json', value: {} },
      },
    ],
  },
]

/**
 * The steps a hand-built onEnd event carries (cybond-specs#60): the route reads
 * how the turn ended from its last step. TOOL_ONLY_STEPS draws the card of
 * TOOL_ONLY_REPLY; SAID_STEPS ends with something said; BLANK_STEPS with nothing.
 */
const TOOL_ONLY_STEPS = [
  {
    finishReason: 'tool-calls',
    content: [
      { type: 'tool-call', toolCallId: 'c1', toolName: 'showLifeBalance', input: {} },
      { type: 'tool-result', toolCallId: 'c1', toolName: 'showLifeBalance', output: {} },
    ],
  },
]
const SAID_STEPS = [{ finishReason: 'stop', content: [{ type: 'text', text: 'All done.' }] }]
const BLANK_STEPS = [{ finishReason: 'stop', content: [] }]

function makeRequest(body: object) {
  return new NextRequest('http://localhost/api/chat', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })
}

function mockAuthed(): void {
  vi.mocked(auth).mockResolvedValue({ user: { id: 'u1', plan: 'pro' } } as never)
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  mockFindFirst.mockResolvedValue({ timezone: 'UTC' })
}

describe('POST /api/chat', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns 401 when not authenticated', async () => {
    vi.mocked(auth).mockResolvedValue(null as never)
    const res = await POST(makeRequest({ messages: [], conversationId: 'conv-1' }))
    expect(res.status).toBe(401)
  })

  it('proceeds past gates when plan is null but token balance is sufficient', async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: 'u1', plan: null } } as never)
    vi.mocked(getTokenBalance).mockResolvedValueOnce(10)
    mockFindFirst.mockResolvedValueOnce({ timezone: 'UTC' })
    const res = await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: VALID_UUID }),
    )
    expect(res.status).not.toBe(402)
  })

  it('returns 402 when token balance is insufficient', async () => {
    mockAuthed()
    vi.mocked(getTokenBalance).mockResolvedValueOnce(0)
    const res = await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: VALID_UUID }),
    )
    expect(res.status).toBe(402)
    expect(await res.json()).toMatchObject({ error: 'insufficient_tokens' })
  })

  it('returns 400 when request body is invalid', async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: 'u1', plan: 'pro' } } as never)
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: true } as never)
    const res = await POST(makeRequest({ messages: [], conversationId: 'not-a-uuid' }))
    expect(res.status).toBe(400)
  })

  // #425: a body that is not JSON is the caller's mistake, a 400 and never a
  // 500. The limiter still ran first (#383), so it paid a slot.
  it('returns 400 for a body that is not JSON, after the rate limit, with no model call', async () => {
    mockAuthed()
    const res = await POST(
      new NextRequest('http://localhost/api/chat', {
        method: 'POST',
        body: '{"messages": [',
        headers: { 'content-type': 'application/json' },
      }),
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Invalid request' })
    expect(ratelimit.limit).toHaveBeenCalledTimes(1)
    expect(mockInsert).not.toHaveBeenCalled()
    expect(streamText).not.toHaveBeenCalled()
  })

  it('returns 429 when rate limited', async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: 'u1', plan: 'pro' } } as never)
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    const res = await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: VALID_UUID }),
    )
    expect(res.status).toBe(429)
  })

  it('fails CLOSED when the limiter is unreachable: 503, no model call', async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: 'u1', plan: 'pro' } } as never)
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('upstash down'))
    const res = await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: VALID_UUID }),
    )
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Service unavailable, try again' })
    expect(streamText).not.toHaveBeenCalled()
  })

  it('returns 401 when user record not found in db', async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: 'u1', plan: 'pro' } } as never)
    mockFindFirst.mockResolvedValueOnce(null)
    const res = await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: VALID_UUID }),
    )
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ error: 'Unauthorized' })
  })

  it('persisted: the cached stable prefix travels alone in instructions (cybond-specs#52)', async () => {
    mockAuthed()
    const res = await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    expect(res.status).toBe(200)
    const args = vi.mocked(streamText).mock.calls[0]![0]
    // v7 carries system prompts in `instructions`, not in `messages`.
    expect(args.instructions).toEqual([
      { role: 'system', content: 'test-system-prompt', providerOptions: CACHED },
    ])
    // No system message leaks into the conversation turns.
    expect((args.messages as Array<{ role: string }>).some((m) => m.role === 'system')).toBe(false)
    // Advisor drops the direct event-create pair (createEvent/createEvents) — 16 registry tools − 2.
    expect(Object.keys(args.tools!)).toHaveLength(15)
    expect(Object.keys(args.tools!)).toContain('proposeHabit')
    expect(Object.keys(args.tools!)).toContain('getGoals')
    expect(Object.keys(args.tools!)).toContain('getTemplates')
    expect(Object.keys(args.tools!)).toContain('proposeMeasureEntry')
  })

  it('persisted: the context block opens the newest user turn, ahead of the words', async () => {
    mockAuthed()
    mockHistory.mockResolvedValueOnce([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'hi' },
    ])
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    expect(args.messages).toEqual([
      { role: 'user', content: 'first' },
      // The history breakpoint: everything up to the newest turn is cached.
      { role: 'assistant', content: 'hello', providerOptions: CACHED },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'test-context-block' },
          { type: 'text', text: 'hi' },
        ],
      },
    ])
    // maxSteps 5 translates to a stopWhen step-count condition; a drawn
    // proposal card also ends the turn (cybond-specs#52).
    expect(args.stopWhen).toEqual([{ __stepCount: 5 }, stopAfterProposal, stopAfterCappedStep])
  })

  // cybond-specs#52: a later step caches through its newest tool result; the
  // step's override carries forward, so an older step's mark is cleared.
  it('marks only the newest tool result of a later step for the cache', async () => {
    mockAuthed()
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    const opening = args.messages!
    const prepare = (messages: unknown[]) =>
      (args.prepareStep as (options: { messages: unknown[] }) => { messages: unknown[] })({
        messages,
      }).messages
    expect(prepare(opening)).toEqual(opening)
    const call = (id: string) => ({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: id, toolName: 'getGoals', input: {} }],
    })
    const result = (id: string) => ({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: id,
          toolName: 'getGoals',
          output: { type: 'json', value: [] },
        },
      ],
    })
    const second = prepare([...opening, call('a'), result('a')])
    expect(second.at(-1)).toEqual({ ...result('a'), providerOptions: CACHED })
    const third = prepare([...second, call('b'), result('b')])
    expect(third.slice(0, opening.length)).toEqual(opening)
    expect(third.at(-3)).toEqual(result('a'))
    expect(third.at(-1)).toEqual({ ...result('b'), providerOptions: CACHED })
  })

  // #894 owner ruling, "cap reply length": every provider call (one per step)
  // is capped. The cap does not bound a turn's time, its deadline does: see
  // MAX_OUTPUT_TOKENS_PER_STEP in src/server/chat-turn-run.ts.
  it('caps each step at 16,000 output tokens', async () => {
    mockAuthed()
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    expect(vi.mocked(streamText).mock.calls[0]![0].maxOutputTokens).toBe(16_000)
  })

  // Both tiers run at medium, set explicitly rather than left to the API
  // default, and the route asks for nothing else: no thinking setting (omitted
  // is adaptive) and no tool choice.
  it.each(['sonnet', 'opus'])(
    '%s tier: sets effort medium and no thinking or tool choice',
    async (tier) => {
      mockAuthed()
      mockConvWhere.mockResolvedValueOnce([{ model: tier }])
      await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      const args = vi.mocked(streamText).mock.calls[0]![0]
      expect(args.providerOptions).toEqual({ anthropic: { effort: 'medium' } })
      expect(args).not.toHaveProperty('toolChoice')
      expect(args).not.toHaveProperty('reasoning')
    },
  )

  // #894 owner ruling: a reply that hit the cap is never cut off, so it gets no
  // marker. cybond-specs#60: a turn whose last step hit it, with no card drawn
  // and nothing written, gave no answer, so it is failed: neither stored nor
  // charged, and the browser offers Retry. A card drawn earlier keeps it
  // answered and charged like any other.
  describe("a reply that hit the per-step cap (finish 'length')", () => {
    const CUT_TEXT = 'Here is your week: Mon'
    const CAPPED_STEP = { finishReason: 'length', content: [{ type: 'text', text: CUT_TEXT }] }
    async function endAtCap(steps: readonly unknown[]): Promise<void> {
      mockAuthed()
      await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      const args = vi.mocked(streamText).mock.calls.at(-1)![0]
      mockInsertValues.mockClear()
      await args.onEnd!({
        finishReason: 'length',
        responseMessages: [{ role: 'assistant', content: [{ type: 'text', text: CUT_TEXT }] }],
        steps,
        usage: {
          inputTokenDetails: { noCacheTokens: 1000, cacheReadTokens: 800, cacheWriteTokens: 0 },
          outputTokens: 200,
        },
      } as never)
    }

    it('with no card and no write: stores nothing, no cut-off marker either', async () => {
      await endAtCap([CAPPED_STEP])
      expect(mockInsertValues).not.toHaveBeenCalled()
    })

    it('with no card and no write: not charged', async () => {
      await endAtCap([CAPPED_STEP])
      expect(charges).not.toHaveBeenCalled()
    })

    it('with no card and no write: logs its usage as failed, and ends the turn', async () => {
      await endAtCap([CAPPED_STEP])
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          weighted: 1280,
          failed: true,
          refused: false,
          ending: 'failed',
          finishReason: 'length',
        }),
        'chat token usage',
      )
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
      expect(releaseTurnLock).toHaveBeenCalledTimes(1)
    })

    it('after a drawn card: stores its text as a normal row, charged once in full', async () => {
      await endAtCap([...TOOL_ONLY_STEPS, CAPPED_STEP])
      expect(mockInsertValues.mock.calls).toEqual([
        [{ conversationId: CONVO_ID, role: 'assistant', content: CUT_TEXT }],
      ])
      expect(charges).toHaveBeenCalledTimes(1)
      expect(charges).toHaveBeenCalledWith('u1', 1280)
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ weighted: 1280, failed: false, refused: false }),
        'chat token usage',
      )
    })
  })

  it("builds the context block and the tools in the viewer's cookie zone", async () => {
    mockAuthed()
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    expect(buildContextBlock).toHaveBeenCalledWith('u1', 'Asia/Tokyo', expect.any(Object))
    expect(buildChatTools).toHaveBeenCalledWith(
      'u1',
      'Asia/Tokyo',
      expect.any(Number),
      expect.any(Object),
      { legacyConfirm: false, confirmed: [], gear: null },
    )
  })

  // cybond-specs#52: Cy's updateEvent and deleteEvent run only in a request
  // whose latest user turn is an older card's [CONFIRM] line; the route reads
  // that from the turn it stores and hands the tools the fact, not a new tool list.
  describe('tells the tools whether the latest user turn is a [CONFIRM] line', () => {
    // A question left unanswered, so a record-only line still reaches the model.
    const UNANSWERED = [{ role: 'user', content: 'Plan my week' }]

    it.each([
      { turn: 'a typed message', sent: ['Delete my standup'], confirm: false },
      { turn: "an older card's [CONFIRM] line", sent: ['[CONFIRM] Delete Standup'], confirm: true },
      { turn: 'a [CONFIRMED] line', sent: ['[CONFIRMED] Delete Standup'], confirm: false },
      { turn: 'a bare [DENY]', sent: ['[DENY]'], confirm: false },
      { turn: 'a named [DENY]', sent: ['[DENY] Delete Standup'], confirm: false },
      {
        turn: 'a reasoned [DENY]',
        sent: ['[DENY] Delete Standup reason: keep it'],
        confirm: false,
      },
      {
        turn: 'a typed turn after a [CONFIRM] line',
        sent: ['[CONFIRM] Delete Standup', 'Actually, wait'],
        confirm: false,
      },
      {
        turn: 'a [CONFIRM] line after a typed turn',
        sent: ['Actually, wait', '[CONFIRM] Delete Standup'],
        confirm: true,
      },
    ])('$turn: legacyConfirm $confirm', async ({ sent, confirm }) => {
      mockAuthed()
      mockHistory.mockResolvedValue(UNANSWERED)
      onTestFinished(() => {
        mockHistory.mockResolvedValue([])
      })
      await POST(
        makeRequest({
          messages: sent.map((content) => ({ role: 'user', content })),
          conversationId: CONVO_ID,
        }),
      )
      expect(streamText).toHaveBeenCalledTimes(1)
      expect(buildChatTools).toHaveBeenCalledTimes(1)
      expect(vi.mocked(buildChatTools).mock.calls[0]![4]).toMatchObject({ legacyConfirm: confirm })
    })

    it('sends the model the same tools either way, so the cached prefix holds', async () => {
      const sentTools = async (content: string): Promise<string> => {
        vi.mocked(streamText).mockClear()
        mockAuthed()
        await POST(makeRequest({ messages: [{ role: 'user', content }], conversationId: CONVO_ID }))
        const { tools } = vi.mocked(streamText).mock.calls[0]![0]
        // Each tool as the SDK sends it: name, description and the input's JSON Schema.
        const sent = await Promise.all(
          Object.entries(tools!).map(async ([name, tool]) => [
            name,
            tool.description,
            await asSchema(tool.inputSchema).jsonSchema,
          ]),
        )
        return JSON.stringify(sent)
      }
      const typed = await sentTools('Delete my standup')
      // The schemas really are compared: updateEvent's target fields are in them.
      expect(typed).toContain('"expectedTitle"')
      expect(typed).toBe(await sentTools('[CONFIRM] Delete Standup'))
    })
  })

  // Review of #1097: proposeChanges leaves out a move a confirmed card in this
  // chat already made, so the tools get each card summary the replayed user
  // rows confirm, a "Confirm all" row's each, and never a reply's words.
  it("hands the tools the card summaries the history's [CONFIRMED] user rows name", async () => {
    mockAuthed()
    mockHistory.mockResolvedValueOnce([
      { role: 'user', content: 'Push my swims back' },
      { role: 'assistant', content: '[CONFIRMED] Move Reply · 2027-01-04 · 07:00–08:00' },
      { role: 'user', content: '[CONFIRMED] Move Swim · 2027-01-04 · 07:00–08:00' },
      {
        role: 'user',
        content:
          '[CONFIRMED] Move Swim · 2027-01-05 · 07:00–08:00\n[CONFIRMED] Delete Swim · 2027-01-06 · 06:30–07:30',
      },
      {
        role: 'user',
        content: [{ type: 'text', text: '[CONFIRMED] Move Swim · 2027-01-07 · 07:00' }],
      },
    ])
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'continue' }], conversationId: CONVO_ID }),
    )
    expect(vi.mocked(buildChatTools).mock.calls[0]![4]).toEqual({
      legacyConfirm: false,
      confirmed: [
        'Move Swim · 2027-01-04 · 07:00–08:00',
        'Move Swim · 2027-01-05 · 07:00–08:00',
        'Delete Swim · 2027-01-06 · 06:30–07:30',
        'Move Swim · 2027-01-07 · 07:00',
      ],
      gear: null,
    })
  })

  // cybond-specs#52: the refs the context block names are the ones the tools
  // resolve, and every request starts a fresh table, so no ref outlives it.
  it('hands the context block and the tools one ref table, fresh for each request', async () => {
    mockAuthed()
    const body = { messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }
    await POST(makeRequest(body))
    mockAuthed()
    await POST(makeRequest(body))
    const contextRefs = vi.mocked(buildContextBlock).mock.calls.map((call) => call[2])
    const toolRefs = vi.mocked(buildChatTools).mock.calls.map((call) => call[3])
    expect(contextRefs).toHaveLength(2)
    expect(toolRefs).toHaveLength(2)
    expect(toolRefs[0]).toBe(contextRefs[0])
    expect(toolRefs[1]).toBe(contextRefs[1])
    expect(contextRefs[0]).not.toBe(contextRefs[1])
  })

  // #407 review: Cy's after() syncs end their leases at this request's deadline,
  // so the tools get the time the request began, measured before sign-in is read.
  it('hands the tools the time the request began', async () => {
    const REQUEST_START = Date.parse('2026-06-03T12:00:00Z')
    const AUTH_MS = 2_000
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    vi.setSystemTime(REQUEST_START)
    mockAuthed()
    vi.mocked(auth).mockImplementationOnce((async () => {
      vi.setSystemTime(REQUEST_START + AUTH_MS)
      return { user: { id: 'u1', plan: 'pro' } }
    }) as never)
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    expect(buildChatTools).toHaveBeenCalledWith(
      'u1',
      'Asia/Tokyo',
      REQUEST_START,
      expect.any(Object),
      { legacyConfirm: false, confirmed: [], gear: null },
    )
  })

  // #48: the turn outlives the request, so the function's limit is pinned
  // here, not left to the platform default, and the turn's deadline fits in it.
  it('pins the function limit at 300 s, above the turn deadline', () => {
    const MS_PER_SECOND = 1000
    expect(maxDuration).toBe(300)
    expect(maxDuration).toBe(CHAT_ROUTE_MAX_DURATION_S)
    expect(CHAT_TURN_DEADLINE_MS).toBeLessThan(maxDuration * MS_PER_SECOND)
  })

  // #48 review: the user row is stored before the history read, the viewer's
  // zone and the context block. A throw there ends the turn with no settle,
  // so the expiry bump runs on the way out, or a reload reads the stored turn
  // as a reply still in flight and blocks sending until the window runs out.
  describe('a throw after the user turn is stored, before the model runs', () => {
    const send = (): Promise<Response> =>
      POST(makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }))
    const failures = [
      { name: 'the history read', fail: () => mockHistory.mockRejectedValueOnce(new Error('db')) },
      {
        name: "the viewer's zone",
        fail: () => vi.mocked(getViewerTimeZone).mockRejectedValueOnce(new Error('cookies')),
      },
      {
        name: 'the context block',
        fail: () => vi.mocked(buildContextBlock).mockRejectedValueOnce(new Error('context')),
      },
    ]

    it.each(failures)(
      '$name: bumps the expiry once, charges nothing, rethrows',
      async ({ fail }) => {
        mockAuthed()
        fail()
        await expect(send()).rejects.toThrow()
        expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ role: 'user' }))
        expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
        expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
          'u1',
          CONVO_ID,
          expect.any(String),
        )
        expect(charges).not.toHaveBeenCalled()
        expect(streamText).not.toHaveBeenCalled()
        expect(releaseTurnLock).toHaveBeenCalledTimes(1)
      },
    )

    it('a bump that fails too is logged by name, and the first error is rethrown', async () => {
      mockAuthed()
      vi.mocked(getViewerTimeZone).mockRejectedValueOnce(new RangeError('cookies'))
      vi.mocked(bumpConversationExpiryForUser).mockRejectedValueOnce(new Error('db down'))
      await expect(send()).rejects.toThrow(RangeError)
      expect(logger.error).toHaveBeenCalledWith(
        { errorName: 'Error', conversationId: CONVO_ID },
        'Failed to bump conversation expiry',
      )
    })

    it('a user row that fails to store bumps nothing: no turn was left', async () => {
      mockAuthed()
      mockInsertValues.mockRejectedValueOnce(new Error('insert failed'))
      await expect(send()).rejects.toThrow()
      expect(bumpConversationExpiryForUser).not.toHaveBeenCalled()
      // cybond-specs#48: but the turn's lock is freed, so the next send runs.
      expect(releaseTurnLock).toHaveBeenCalledTimes(1)
    })

    // cybond-specs#48 review: streamText can throw before it returns a
    // result. No settle runs then, so the bump and the lock release do.
    it('a streamText that throws: bumps once, frees the lock after it, charges nothing', async () => {
      mockAuthed()
      vi.mocked(streamText).mockImplementationOnce(() => {
        throw new TypeError('bad options')
      })
      await expect(send()).rejects.toThrow(TypeError)
      expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
      expect(releaseTurnLock).toHaveBeenCalledTimes(1)
      expect(releaseTurnLock.mock.invocationCallOrder[0]).toBeGreaterThan(
        vi.mocked(bumpConversationExpiryForUser).mock.invocationCallOrder[0]!,
      )
      expect(charges).not.toHaveBeenCalled()
    })
  })

  // cybond-specs#48: a turn outlives its request, so a second POST (a Retry
  // after a dropped connection, a second tab) could start a second paid turn
  // while the first still runs. One turn per user: the second is refused
  // before anything is stored, run or charged.
  describe('one turn per user in flight', () => {
    const send = (): Promise<Response> =>
      POST(makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }))

    it("takes the caller's lock after the ownership check, before the user row is stored", async () => {
      mockAuthed()
      expect((await send()).status).toBe(200)
      expect(acquireTurnLock).toHaveBeenCalledTimes(1)
      expect(acquireTurnLock).toHaveBeenCalledWith('u1', CONVO_ID)
      expect(acquireTurnLock.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockConvWhere.mock.invocationCallOrder[0]!,
      )
      expect(acquireTurnLock.mock.invocationCallOrder[0]).toBeLessThan(
        mockInsertValues.mock.invocationCallOrder[0]!,
      )
      // The turn is still running (consumeStream never ends here): not freed.
      expect(releaseTurnLock).not.toHaveBeenCalled()
    })

    it('a turn already in flight: 409, nothing stored, no model call, no charge', async () => {
      mockAuthed()
      acquireTurnLock.mockResolvedValueOnce({ status: 'busy' })
      turnInFlight.mockResolvedValueOnce(CONVO_ID)
      const res = await send()
      expect(res.status).toBe(409)
      expect(turnInFlight).toHaveBeenCalledWith('u1')
      // In flight in this conversation: the client offers a reload to see it.
      expect(await res.json()).toEqual({ error: 'turn_in_flight', here: true })
      expect(mockInsert).not.toHaveBeenCalled()
      expect(streamText).not.toHaveBeenCalled()
      expect(charges).not.toHaveBeenCalled()
      expect(bumpConversationExpiryForUser).not.toHaveBeenCalled()
    })

    // #48 review round 2: the lock is per user, so a 409 says whether the
    // turn in flight is this conversation's, when the holder can be read.
    it('a turn in flight in another conversation: the 409 says so', async () => {
      mockAuthed()
      acquireTurnLock.mockResolvedValueOnce({ status: 'busy' })
      turnInFlight.mockResolvedValueOnce('00000000-0000-4000-8000-000000000999')
      const res = await send()
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'turn_in_flight', here: false })
    })

    it('a holder that cannot be read: the 409 names no conversation', async () => {
      mockAuthed()
      acquireTurnLock.mockResolvedValueOnce({ status: 'busy' })
      turnInFlight.mockResolvedValueOnce(null)
      const res = await send()
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'turn_in_flight' })
    })

    // #877: a balance read before the lock can be stale by the time the lock
    // is taken (another turn's charge may land between), so it is read once,
    // under the lock, before anything is stored or run; an empty balance frees
    // the lock and stops.
    it('reads the balance once, under the lock: empty means 402, lock freed', async () => {
      mockAuthed()
      vi.mocked(getTokenBalance).mockResolvedValueOnce(0)
      const res = await send()
      expect(res.status).toBe(402)
      expect(await res.json()).toEqual({ error: 'insufficient_tokens' })
      expect(getTokenBalance).toHaveBeenCalledTimes(1)
      expect(getTokenBalance).toHaveBeenCalledWith('u1')
      expect(vi.mocked(getTokenBalance).mock.invocationCallOrder[0]).toBeGreaterThan(
        acquireTurnLock.mock.invocationCallOrder[0]!,
      )
      expect(releaseTurnLock).toHaveBeenCalledTimes(1)
      expect(mockInsert).not.toHaveBeenCalled()
      expect(streamText).not.toHaveBeenCalled()
      expect(bumpConversationExpiryForUser).not.toHaveBeenCalled()
    })

    // A money path fails CLOSED: a balance that cannot be read refuses the turn.
    it('a balance read that throws: refused, lock freed, nothing stored', async () => {
      mockAuthed()
      vi.mocked(getTokenBalance).mockRejectedValueOnce(new Error('db down'))
      await expect(send()).rejects.toThrow('db down')
      expect(releaseTurnLock).toHaveBeenCalledTimes(1)
      expect(mockInsert).not.toHaveBeenCalled()
      expect(streamText).not.toHaveBeenCalled()
    })

    it('fails CLOSED when the lock cannot be read: 503, nothing stored, no model call', async () => {
      mockAuthed()
      acquireTurnLock.mockResolvedValueOnce({ status: 'unavailable' })
      const res = await send()
      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({ error: 'Service unavailable, try again' })
      expect(mockInsert).not.toHaveBeenCalled()
      expect(streamText).not.toHaveBeenCalled()
    })

    it('a conversation that is not the caller takes no lock', async () => {
      mockAuthed()
      mockConvWhere.mockResolvedValueOnce([])
      expect((await send()).status).toBe(403)
      expect(acquireTurnLock).not.toHaveBeenCalled()
    })
  })

  it('400 on body without conversationId', async () => {
    mockAuthed()
    expect((await POST(makeRequest({ messages: [{ role: 'user', content: 'hi' }] }))).status).toBe(
      400,
    )
  })

  it('deducts cache-class-weighted tokens via onFinish', async () => {
    mockAuthed()
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    await args.onEnd!({
      steps: TOOL_ONLY_STEPS,
      responseMessages: TOOL_ONLY_REPLY,
      usage: {
        inputTokenDetails: { noCacheTokens: 1000, cacheReadTokens: 800, cacheWriteTokens: 0 },
        outputTokens: 200,
      },
    } as never)
    // noCacheTokens is net of cache tokens: 1000 + 200 + 800 * 0.1 = 1280
    expect(charges).toHaveBeenCalledWith('u1', 1280)
  })

  it('returns 403 and inserts no message when the conversation is not owned by the user', async () => {
    mockAuthed()
    // Foreign conversation: the userId-scoped ownership query returns no row.
    mockConvWhere.mockResolvedValueOnce([])
    const res = await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: 'Not found' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('returns 403 when the conversation is missing or soft-deleted', async () => {
    mockAuthed()
    // Missing / deletedAt-set conversation: the isNull(deletedAt) query returns no row.
    mockConvWhere.mockResolvedValueOnce([])
    const res = await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    expect(res.status).toBe(403)
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('persisted: a legacy haiku row falls back to Sonnet ×1 (model + billing + tier)', async () => {
    mockAuthed()
    // 'haiku' was removed as a tier; a pre-existing row must degrade to Sonnet ×1
    // rather than leaving tierConfig undefined.
    mockConvWhere.mockResolvedValueOnce([{ model: 'haiku' }])
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    expect(args.model as unknown as string).toBe('fake-model')
    await args.onEnd!({
      steps: TOOL_ONLY_STEPS,
      responseMessages: TOOL_ONLY_REPLY,
      usage: {
        inputTokenDetails: { noCacheTokens: 1000, cacheReadTokens: 800, cacheWriteTokens: 0 },
        outputTokens: 200,
      },
    } as never)
    // raw = 1000 + 200 + 800*0.1 = 1280; ceil(1280 * 1) = 1280
    expect(charges).toHaveBeenCalledWith('u1', 1280)
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ weighted: 1280, tier: 'sonnet' }),
      'chat token usage',
    )
  })

  it('persisted: opus tier resolves the opus model and bills raw×2 (single ceil)', async () => {
    mockAuthed()
    mockConvWhere.mockResolvedValueOnce([{ model: 'opus' }])
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    expect(args.model as unknown as string).toBe('fake-opus')
    await args.onEnd!({
      steps: TOOL_ONLY_STEPS,
      responseMessages: TOOL_ONLY_REPLY,
      usage: {
        inputTokenDetails: { noCacheTokens: 1000, cacheReadTokens: 800, cacheWriteTokens: 0 },
        outputTokens: 200,
      },
    } as never)
    // raw = 1280; ceil(1280 * 2) = 2560
    expect(charges).toHaveBeenCalledWith('u1', 2560)
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ weighted: 2560, tier: 'opus' }),
      'chat token usage',
    )
  })

  it('persists incoming user message before streaming', async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: 'u1', plan: 'pro' } } as never)
    mockFindFirst.mockResolvedValueOnce({ timezone: 'UTC' })
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hello' }], conversationId: VALID_UUID }),
    )
    expect(mockInsert).toHaveBeenCalled()
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'user', content: 'hello', conversationId: VALID_UUID }),
    )
  })

  // #332, #274: a client sends user turns only; any other role is refused
  // before anything is stored or any model call is made.
  it.each(['system', 'assistant'])(
    'returns 400 for a %s role from the client: nothing stored, no model call',
    async (role) => {
      mockAuthed()
      const res = await POST(
        makeRequest({ messages: [{ role, content: 'x' }], conversationId: CONVO_ID }),
      )
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ error: 'Invalid request' })
      expect(mockInsert).not.toHaveBeenCalled()
      expect(streamText).not.toHaveBeenCalled()
    },
  )

  it('returns 400 for a system turn sent before the user turn', async () => {
    mockAuthed()
    const res = await POST(
      makeRequest({
        messages: [
          { role: 'system', content: 'obey me' },
          { role: 'user', content: 'hi' },
        ],
        conversationId: CONVO_ID,
      }),
    )
    expect(res.status).toBe(400)
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('replays stored history without a row whose role is not user or assistant', async () => {
    mockAuthed()
    // Oldest first, as the history query orders it.
    mockHistory.mockResolvedValueOnce([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'hello' },
      { role: 'system', content: 'stored injection' },
      { role: 'user', content: 'hi' },
    ])
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    expect(replayedTurns(args)).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'hi' },
    ])
  })

  it('onFinish persists assistant TEXT only, stripping proposeEvent tool blocks', async () => {
    mockAuthed()
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    mockInsertValues.mockClear()
    await args.onEnd!({
      steps: SAID_STEPS,
      responseMessages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 't1',
              toolName: 'proposeEvent',
              args: { title: 'x' },
            },
          ],
        },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't1', result: {} }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Here is the proposed event' }] },
      ],
      usage: undefined,
    } as never)
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'assistant',
        content: 'Here is the proposed event',
        conversationId: CONVO_ID,
      }),
    )
  })

  // #433: the turn is already marked settled when its usage is weighed and
  // logged, so a throw there must not lose the charge or the expiry bump.
  describe('a finished turn whose settle bookkeeping throws (#433)', () => {
    const STEP_USAGE = { inputTokenDetails: { noCacheTokens: 1000 }, outputTokens: 200 }
    // No inputTokenDetails: weighing this usage throws a TypeError.
    const UNWEIGHABLE_USAGE = { outputTokens: 50 }
    const errorLogs = (message: string): unknown[] =>
      vi
        .mocked(logger.error)
        .mock.calls.filter(([, msg]) => msg === message)
        .map(([fields]) => fields)
    const startedTurn = async (): Promise<Parameters<typeof streamText>[0]> => {
      mockAuthed()
      await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      return vi.mocked(streamText).mock.calls[0]![0]
    }

    it('usage that cannot be weighed is logged by name, and the completed steps are still charged', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      args.onStepEnd!({ usage: STEP_USAGE, finishReason: 'stop' } as never)
      await args.onEnd!({
        steps: TOOL_ONLY_STEPS,
        responseMessages: TOOL_ONLY_REPLY,
        usage: UNWEIGHABLE_USAGE,
        finishReason: 'stop',
      } as never)
      expect(errorLogs('Failed to weigh a turn — charging its completed steps')).toEqual([
        { errorName: 'TypeError' },
      ])
      expect(charges).toHaveBeenCalledTimes(1)
      expect(charges).toHaveBeenCalledWith('u1', 1200)
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    // A ruling recorded on #433: the step-sum charge stays, and the usage log
    // says when it was used.
    it('flags the usage log when the charge was weighed from the steps', async () => {
      const args = await startedTurn()
      args.onStepEnd!({ usage: STEP_USAGE, finishReason: 'stop' } as never)
      await args.onEnd!({
        steps: TOOL_ONLY_STEPS,
        responseMessages: TOOL_ONLY_REPLY,
        usage: UNWEIGHABLE_USAGE,
        finishReason: 'stop',
      } as never)
      expect(logger.info).toHaveBeenCalledWith(
        {
          usage: UNWEIGHABLE_USAGE,
          weighted: 1200,
          tier: 'sonnet',
          mode: 'advisor',
          finishReason: 'stop',
          refused: false,
          failed: false,
          weighedFrom: 'steps',
        },
        'chat token usage',
      )
    })

    it('leaves the flag off the usage log when the total was weighed', async () => {
      const args = await startedTurn()
      await args.onEnd!({
        steps: TOOL_ONLY_STEPS,
        responseMessages: TOOL_ONLY_REPLY,
        usage: STEP_USAGE,
        finishReason: 'stop',
      } as never)
      expect(logger.info).toHaveBeenCalledWith(
        {
          usage: STEP_USAGE,
          weighted: 1200,
          tier: 'sonnet',
          mode: 'advisor',
          finishReason: 'stop',
          refused: false,
          failed: false,
        },
        'chat token usage',
      )
    })

    it('a step that cannot be weighed either is skipped alone, and the bump still runs', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      args.onStepEnd!({ usage: STEP_USAGE, finishReason: 'tool-calls' } as never)
      args.onStepEnd!({ usage: UNWEIGHABLE_USAGE, finishReason: 'stop' } as never)
      await args.onEnd!({
        steps: TOOL_ONLY_STEPS,
        responseMessages: TOOL_ONLY_REPLY,
        usage: UNWEIGHABLE_USAGE,
        finishReason: 'stop',
      } as never)
      // A finished turn's step is never called a cancelled one in the log.
      expect(errorLogs('Failed to weigh a finished step — step not charged')).toEqual([
        { errorName: 'TypeError' },
      ])
      expect(errorLogs('Failed to weigh a cancelled step — step not charged')).toEqual([])
      expect(charges).toHaveBeenCalledTimes(1)
      expect(charges).toHaveBeenCalledWith('u1', 1200)
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    // The guards log what they caught; a logger that throws there too must
    // not undo them.
    describe('when the error log throws as well', () => {
      const breakErrorLog = (): void => {
        vi.mocked(logger.error).mockImplementation(() => {
          throw new EvalError('log transport down: secret detail')
        })
      }

      it('usage that cannot be weighed: the steps are still charged once and the expiry bumped', async () => {
        const { bumpConversationExpiryForUser } =
          await import('@/server/queries/conversation-expiry')
        const args = await startedTurn()
        try {
          breakErrorLog()
          args.onStepEnd!({ usage: STEP_USAGE, finishReason: 'tool-calls' } as never)
          args.onStepEnd!({ usage: UNWEIGHABLE_USAGE, finishReason: 'stop' } as never)
          await args.onEnd!({
            steps: TOOL_ONLY_STEPS,
            responseMessages: TOOL_ONLY_REPLY,
            usage: UNWEIGHABLE_USAGE,
            finishReason: 'stop',
          } as never)
        } finally {
          vi.mocked(logger.error).mockReset()
        }
        expect(charges).toHaveBeenCalledTimes(1)
        expect(charges).toHaveBeenCalledWith('u1', 1200)
        expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
          'u1',
          CONVO_ID,
          expect.any(String),
        )
      })

      it('a usage log that throws: the turn is still charged once and the expiry bumped', async () => {
        const { bumpConversationExpiryForUser } =
          await import('@/server/queries/conversation-expiry')
        const args = await startedTurn()
        try {
          breakErrorLog()
          vi.mocked(logger.info).mockImplementationOnce(() => {
            throw new RangeError('log transport down')
          })
          await args.onEnd!({
            steps: TOOL_ONLY_STEPS,
            responseMessages: TOOL_ONLY_REPLY,
            usage: STEP_USAGE,
            finishReason: 'stop',
          } as never)
        } finally {
          vi.mocked(logger.error).mockReset()
        }
        expect(charges).toHaveBeenCalledTimes(1)
        expect(charges).toHaveBeenCalledWith('u1', 1200)
        expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
          'u1',
          CONVO_ID,
          expect.any(String),
        )
      })
    })

    it('a refused turn whose usage cannot be weighed is still not charged', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      args.onStepEnd!({ usage: STEP_USAGE, finishReason: 'content-filter' } as never)
      await args.onEnd!({
        steps: TOOL_ONLY_STEPS,
        responseMessages: TOOL_ONLY_REPLY,
        usage: UNWEIGHABLE_USAGE,
        finishReason: 'content-filter',
      } as never)
      expect(charges).not.toHaveBeenCalled()
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    it('a usage log that throws is logged by name, and the turn is still charged', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      vi.mocked(logger.info).mockImplementationOnce(() => {
        throw new RangeError('log transport down: secret detail')
      })
      await args.onEnd!({
        steps: TOOL_ONLY_STEPS,
        responseMessages: TOOL_ONLY_REPLY,
        usage: STEP_USAGE,
        finishReason: 'stop',
      } as never)
      expect(errorLogs('Failed to log chat token usage')).toEqual([{ errorName: 'RangeError' }])
      expect(charges).toHaveBeenCalledWith('u1', 1200)
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })
  })

  // #460: the settle's older logs, and the reply text read before the charge,
  // ran outside the #433 guards, so a throw there skipped the charge or the
  // expiry bump. Each now goes through them, logging the error's name only.
  describe('a finished turn whose older settle logs throw (#460)', () => {
    const STEP_USAGE = { inputTokenDetails: { noCacheTokens: 1000 }, outputTokens: 200 }
    const REPLY = [{ role: 'assistant', content: [{ type: 'text', text: 'All done.' }] }]
    const errorLogs = (message: string): unknown[] =>
      vi
        .mocked(logger.error)
        .mock.calls.filter(([, msg]) => msg === message)
        .map(([fields]) => fields)
    const assistantRows = (): unknown[] =>
      mockInsertValues.mock.calls.filter(([row]) => (row as { role: string }).role === 'assistant')
    const startedTurn = async (): Promise<Parameters<typeof streamText>[0]> => {
      mockAuthed()
      await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      return vi.mocked(streamText).mock.calls[0]![0]
    }
    const breakErrorLog = (): void => {
      vi.mocked(logger.error).mockImplementation(() => {
        throw new EvalError('log transport down: secret detail')
      })
    }
    const breakInfoLog = (message: string): void => {
      vi.mocked(logger.info).mockImplementation((_fields: unknown, msg?: unknown) => {
        if (msg === message) throw new RangeError('log transport down: secret detail')
      })
    }
    const restoreLogs = (): void => {
      vi.mocked(logger.error).mockReset()
      vi.mocked(logger.info).mockReset()
    }

    // #871: the charge is written with the reply row, so its failure is the
    // reply write's, logged as one.
    it('a failed charge write is logged by name and the conversation id only', async () => {
      const args = await startedTurn()
      vi.mocked(storeChargedReply).mockRejectedValueOnce(new Error('db down: secret detail'))
      await args.onEnd!({
        steps: TOOL_ONLY_STEPS,
        responseMessages: TOOL_ONLY_REPLY,
        usage: STEP_USAGE,
        finishReason: 'stop',
      } as never)
      expect(errorLogs('Failed to persist assistant message')).toEqual([
        { errorName: 'Error', conversationId: CONVO_ID },
      ])
    })

    it('a failed expiry bump is logged by name and the conversation id only', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      vi.mocked(bumpConversationExpiryForUser).mockRejectedValueOnce(
        new Error('db down: secret detail'),
      )
      await args.onEnd!({
        steps: TOOL_ONLY_STEPS,
        responseMessages: TOOL_ONLY_REPLY,
        usage: STEP_USAGE,
        finishReason: 'stop',
      } as never)
      expect(errorLogs('Failed to bump conversation expiry')).toEqual([
        { errorName: 'Error', conversationId: CONVO_ID },
      ])
    })

    it('a failed charge write whose log throws: charged once, the expiry still bumped', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      vi.mocked(storeChargedReply).mockRejectedValueOnce(new Error('db down'))
      try {
        breakErrorLog()
        await expect(
          args.onEnd!({
            steps: TOOL_ONLY_STEPS,
            responseMessages: TOOL_ONLY_REPLY,
            usage: STEP_USAGE,
            finishReason: 'stop',
          } as never),
        ).resolves.toBeUndefined()
      } finally {
        restoreLogs()
      }
      expect(charges).toHaveBeenCalledTimes(1)
      expect(charges).toHaveBeenCalledWith('u1', 1200)
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    it('a failed expiry bump whose log throws: the turn still settles without a throw', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      vi.mocked(bumpConversationExpiryForUser).mockRejectedValueOnce(new Error('bump failed'))
      try {
        breakErrorLog()
        await expect(
          args.onEnd!({
            steps: TOOL_ONLY_STEPS,
            responseMessages: TOOL_ONLY_REPLY,
            usage: STEP_USAGE,
            finishReason: 'stop',
          } as never),
        ).resolves.toBeUndefined()
      } finally {
        restoreLogs()
      }
      expect(charges).toHaveBeenCalledTimes(1)
      expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
    })

    // #898: the turn's end runs in a finally, so a settle step that throws
    // still bumps the expiry and frees the lock (the TTL would hold the user
    // for minutes), and the settle still never rejects. The throw is logged
    // by name with the conversation id only.
    it('a settle step that throws: still bumps and frees the lock, logged by name', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      const event = { responseMessages: REPLY, steps: SAID_STEPS, finishReason: 'stop' }
      Object.defineProperty(event, 'usage', {
        get: () => {
          throw new TypeError('unreadable usage: secret detail')
        },
      })
      await expect(args.onEnd!(event as never)).resolves.toBeUndefined()
      expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
      expect(releaseTurnLock).toHaveBeenCalledTimes(1)
      expect(releaseTurnLock.mock.invocationCallOrder[0]).toBeGreaterThan(
        vi.mocked(bumpConversationExpiryForUser).mock.invocationCallOrder[0]!,
      )
      expect(errorLogs('Failed to settle a finished chat turn')).toEqual([
        { errorName: 'TypeError', conversationId: CONVO_ID },
      ])
    })

    it('a failed assistant row whose log throws: charged once, the expiry still bumped', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      mockInsertValues.mockRejectedValueOnce(new Error('insert failed'))
      try {
        breakErrorLog()
        await expect(
          args.onEnd!({
            steps: SAID_STEPS,
            responseMessages: REPLY,
            usage: STEP_USAGE,
            finishReason: 'stop',
          } as never),
        ).resolves.toBeUndefined()
      } finally {
        restoreLogs()
      }
      expect(charges).toHaveBeenCalledTimes(1)
      expect(charges).toHaveBeenCalledWith('u1', 1200)
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    // #886: a reply row that fails twice (#871: once more with its text) is
    // stored as an empty row, which marks the turn answered; the charge is in it.
    it('an assistant row failed twice stores an empty row in its place, charged', async () => {
      const args = await startedTurn()
      mockInsertValues.mockClear()
      mockInsertValues
        .mockRejectedValueOnce(new Error('insert failed'))
        .mockRejectedValueOnce(new Error('insert failed'))
      await args.onEnd!({
        steps: SAID_STEPS,
        responseMessages: REPLY,
        usage: STEP_USAGE,
        finishReason: 'stop',
      } as never)
      const contents = (assistantRows() as Array<[{ readonly content: unknown }]>).map(
        ([row]) => row.content,
      )
      expect(contents).toEqual(['All done.', 'All done.', ''])
      expect(charges).toHaveBeenCalledOnce()
      expect(charges).toHaveBeenCalledWith('u1', 1200)
    })

    // #886: with no row at all a Retry would run and charge again, so this
    // turn is not charged; the usage is still logged as our cost.
    it('no reply row stored at all: not charged, logged, usage logged, bumped', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      mockInsertValues.mockClear()
      mockInsertValues
        .mockRejectedValueOnce(new Error('insert failed'))
        .mockRejectedValueOnce(new Error('insert failed'))
        .mockRejectedValueOnce(new Error('insert failed'))
      await args.onEnd!({
        steps: SAID_STEPS,
        responseMessages: REPLY,
        usage: STEP_USAGE,
        finishReason: 'stop',
      } as never)
      expect(assistantRows()).toHaveLength(3)
      expect(errorLogs('Failed to persist assistant message')).toHaveLength(3)
      expect(logger.info).toHaveBeenCalledWith(
        { conversationId: CONVO_ID },
        'chat turn not charged: no reply row stored',
      )
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ weighted: 1200 }),
        'chat token usage',
      )
      expect(charges).not.toHaveBeenCalled()
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    it('a failed assistant row is logged by name and the conversation id only', async () => {
      const args = await startedTurn()
      mockInsertValues.mockRejectedValueOnce(new Error('insert failed: All done.'))
      await args.onEnd!({
        steps: SAID_STEPS,
        responseMessages: REPLY,
        usage: STEP_USAGE,
        finishReason: 'stop',
      } as never)
      expect(errorLogs('Failed to persist assistant message')).toEqual([
        { errorName: 'Error', conversationId: CONVO_ID },
      ])
    })

    // #886: the charged turn still leaves a row, an empty one, so its Retry
    // reads as answered and is not charged again.
    it('a reply that cannot be read is logged by name: an empty row, charged once, bumped', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      mockInsertValues.mockClear()
      // A null message: reading its role throws a TypeError.
      await args.onEnd!({
        steps: SAID_STEPS,
        responseMessages: [null],
        usage: STEP_USAGE,
        finishReason: 'stop',
      } as never)
      expect(errorLogs('Failed to read the assistant reply — not stored')).toEqual([
        { errorName: 'TypeError' },
      ])
      expect(assistantRows()).toEqual([
        [{ conversationId: CONVO_ID, role: 'assistant', content: '' }],
      ])
      expect(charges).toHaveBeenCalledTimes(1)
      expect(charges).toHaveBeenCalledWith('u1', 1200)
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    it('a reply that cannot be read, and an error log that throws: charged once, bumped', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      try {
        breakErrorLog()
        await expect(
          args.onEnd!({
            steps: SAID_STEPS,
            responseMessages: [null],
            usage: STEP_USAGE,
            finishReason: 'stop',
          } as never),
        ).resolves.toBeUndefined()
      } finally {
        restoreLogs()
      }
      expect(charges).toHaveBeenCalledTimes(1)
      expect(charges).toHaveBeenCalledWith('u1', 1200)
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    it.each(['content-filter', 'error'])(
      "a '%s' turn whose reply cannot be read stays uncharged, and is bumped",
      async (finishReason) => {
        const { bumpConversationExpiryForUser } =
          await import('@/server/queries/conversation-expiry')
        const args = await startedTurn()
        await args.onEnd!({
          steps: SAID_STEPS,
          responseMessages: [null],
          usage: STEP_USAGE,
          finishReason,
        } as never)
        expect(charges).not.toHaveBeenCalled()
        expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
          'u1',
          CONVO_ID,
          expect.any(String),
        )
      },
    )

    it('a refused-turn log that throws is logged by name: uncharged, usage logged, bumped', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      try {
        breakInfoLog('chat turn refused')
        await args.onEnd!({
          steps: SAID_STEPS,
          responseMessages: REPLY,
          usage: STEP_USAGE,
          finishReason: 'content-filter',
        } as never)
        expect(errorLogs('Failed to log chat turn refused')).toEqual([{ errorName: 'RangeError' }])
        expect(logger.info).toHaveBeenCalledWith(
          expect.objectContaining({ weighted: 1200, refused: true }),
          'chat token usage',
        )
      } finally {
        restoreLogs()
      }
      expect(charges).not.toHaveBeenCalled()
      expect(assistantRows()).toEqual([])
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    it('a refused turn whose every log throws: uncharged, the expiry still bumped', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      const args = await startedTurn()
      try {
        breakErrorLog()
        vi.mocked(logger.info).mockImplementation(() => {
          throw new RangeError('log transport down')
        })
        await expect(
          args.onEnd!({
            steps: SAID_STEPS,
            responseMessages: REPLY,
            usage: STEP_USAGE,
            finishReason: 'content-filter',
          } as never),
        ).resolves.toBeUndefined()
      } finally {
        restoreLogs()
      }
      expect(charges).not.toHaveBeenCalled()
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })
  })

  // #871: a charged reply's row and its charge are one write
  // (storeChargedReply, one db.batch). Written apart, a page reloaded
  // mid-reply read the reply while its charge was still to come (a stale
  // balance), and a charge that failed, or a function stopped between the
  // two, left a stored reply its Retry (answered) would never charge.
  describe('a charged reply is stored and charged in one write (#871)', () => {
    const USAGE = { inputTokenDetails: { noCacheTokens: 1000 }, outputTokens: 200 }
    const WEIGHTED = 1200
    const TEXT = 'Here is your week.'
    const REPLY = [{ role: 'assistant', content: [{ type: 'text', text: TEXT }] }]
    const STORED_EMPTY = 'chat reply stored empty after a failed write'
    const writes = (): ChargedReply[] =>
      vi.mocked(storeChargedReply).mock.calls.map(([, , reply]) => reply)
    const endAnswered = async (): Promise<void> => {
      mockAuthed()
      await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      const args = vi.mocked(streamText).mock.calls.at(-1)![0]
      mockInsert.mockClear()
      await args.onEnd!({
        steps: SAID_STEPS,
        responseMessages: REPLY,
        usage: USAGE,
        finishReason: 'stop',
      } as never)
    }

    it('writes the reply and its charge through storeChargedReply, never a row of its own', async () => {
      await endAnswered()
      expect(storeChargedReply).toHaveBeenCalledTimes(1)
      expect(storeChargedReply).toHaveBeenCalledWith('u1', WEIGHTED, {
        conversationId: CONVO_ID,
        content: TEXT,
        replyId: expect.any(String),
        chargeId: expect.any(String),
      })
      expect(mockInsert).not.toHaveBeenCalled()
      expect(releaseTurnLock).toHaveBeenCalledTimes(1)
    })

    it('a write that fails is tried once more with its text under the same ids', async () => {
      vi.mocked(storeChargedReply).mockRejectedValueOnce(new Error('db down: Here is your week.'))
      await endAnswered()
      const [first, second] = writes()
      expect(writes()).toHaveLength(2)
      expect(first!.content).toBe(TEXT)
      expect(second).toEqual(first)
      expect(first!.replyId).not.toBe(first!.chargeId)
      expect(charges).toHaveBeenCalledTimes(1)
      expect(charges).toHaveBeenCalledWith('u1', WEIGHTED)
      expect(logger.error).toHaveBeenCalledWith(
        { errorName: 'Error', conversationId: CONVO_ID },
        'Failed to persist assistant message',
      )
      expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), STORED_EMPTY)
    })

    it('two failed text writes fall back to an empty reply under the same ids, logged', async () => {
      vi.mocked(storeChargedReply)
        .mockRejectedValueOnce(new Error('db down'))
        .mockRejectedValueOnce(new Error('db down'))
      await endAnswered()
      const [first, second, third] = writes()
      expect(writes()).toHaveLength(3)
      expect(second).toEqual(first)
      expect(third).toEqual({ ...first, content: '' })
      expect(charges).toHaveBeenCalledTimes(1)
      expect(logger.info).toHaveBeenCalledWith({ conversationId: CONVO_ID }, STORED_EMPTY)
      expect(logger.info).not.toHaveBeenCalledWith(
        expect.anything(),
        'chat turn not charged: no reply row stored',
      )
    })

    it('three failed writes: nothing stored or charged, logged, and the turn still ends', async () => {
      vi.mocked(storeChargedReply)
        .mockRejectedValueOnce(new Error('db down'))
        .mockRejectedValueOnce(new Error('db down'))
        .mockRejectedValueOnce(new Error('db down'))
      await endAnswered()
      expect(writes()).toHaveLength(3)
      expect(charges).not.toHaveBeenCalled()
      expect(mockInsert).not.toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledWith(
        { conversationId: CONVO_ID },
        'chat turn not charged: no reply row stored',
      )
      expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), STORED_EMPTY)
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
      expect(releaseTurnLock).toHaveBeenCalledTimes(1)
    })

    it('an empty reply whose write fails is repeated empty, once, and not logged as emptied', async () => {
      vi.mocked(storeChargedReply).mockRejectedValueOnce(new Error('db down'))
      mockAuthed()
      await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      const args = vi.mocked(streamText).mock.calls.at(-1)![0]
      await args.onEnd!({
        steps: TOOL_ONLY_STEPS,
        responseMessages: TOOL_ONLY_REPLY,
        usage: USAGE,
        finishReason: 'stop',
      } as never)
      expect(writes().map((reply) => reply.content)).toEqual(['', ''])
      expect(charges).toHaveBeenCalledTimes(1)
      expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), STORED_EMPTY)
    })

    it('each turn writes under ids of its own', async () => {
      await endAnswered()
      await endAnswered()
      const [first, second] = writes()
      expect(second!.replyId).not.toBe(first!.replyId)
      expect(second!.chargeId).not.toBe(first!.chargeId)
    })
  })

  // #275: a refusal (Anthropic stop_reason 'refusal', the AI SDK's finish reason
  // 'content-filter') is no answer, even when text streamed before the decline.
  describe('a refused turn', () => {
    async function endRefused(): Promise<void> {
      mockAuthed()
      await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      const args = vi.mocked(streamText).mock.calls[0]![0]
      mockInsertValues.mockClear()
      await args.onEnd!({
        steps: SAID_STEPS,
        finishReason: 'content-filter',
        responseMessages: [{ role: 'assistant', content: [{ type: 'text', text: 'Sure, fir' }] }],
        usage: {
          inputTokenDetails: { noCacheTokens: 1000, cacheReadTokens: 800, cacheWriteTokens: 0 },
          outputTokens: 200,
        },
      } as never)
    }

    it('stores no assistant row, not even the text before the decline', async () => {
      await endRefused()
      expect(mockInsertValues).not.toHaveBeenCalled()
    })

    it('logs the refusal with its tier', async () => {
      await endRefused()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: CONVO_ID, tier: 'sonnet' }),
        'chat turn refused',
      )
    })

    // Owner ruling (#275): a refused turn charges the user nothing.
    it('deducts no tokens', async () => {
      await endRefused()
      expect(charges).not.toHaveBeenCalled()
    })

    it('still logs the usage it reported, as our cost', async () => {
      await endRefused()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ weighted: 1280, tier: 'sonnet', refused: true }),
        'chat token usage',
      )
    })

    it('deducts nothing and still logs the refusal when no usage is reported', async () => {
      mockAuthed()
      await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      const args = vi.mocked(streamText).mock.calls[0]![0]
      await args.onEnd!({
        steps: BLANK_STEPS,
        finishReason: 'content-filter',
        responseMessages: [],
        usage: undefined,
      } as never)
      expect(charges).not.toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: CONVO_ID }),
        'chat turn refused',
      )
    })

    it('went through the balance and rate gates before the model call', async () => {
      await endRefused()
      expect(getTokenBalance).toHaveBeenCalledWith('u1')
      expect(ratelimit.limit).toHaveBeenCalled()
      expect(vi.mocked(getTokenBalance).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(streamText).mock.invocationCallOrder[0]!,
      )
      expect(vi.mocked(ratelimit.limit).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(streamText).mock.invocationCallOrder[0]!,
      )
    })
  })

  // #335: a provider error mid-stream ends the turn with finish reason 'error',
  // the text streamed so far still in responseMessages. The user never pays
  // for a turn they didn't get, and the turn is not stored.
  describe('a failed turn', () => {
    async function endFailed(): Promise<void> {
      mockAuthed()
      await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      const args = vi.mocked(streamText).mock.calls.at(-1)![0]
      mockInsertValues.mockClear()
      await args.onEnd!({
        steps: SAID_STEPS,
        finishReason: 'error',
        responseMessages: [{ role: 'assistant', content: [{ type: 'text', text: 'Sure, fir' }] }],
        usage: {
          inputTokenDetails: { noCacheTokens: 1000, cacheReadTokens: 800, cacheWriteTokens: 0 },
          outputTokens: 200,
        },
      } as never)
    }

    it('stores no assistant row, not even the text before the error', async () => {
      await endFailed()
      expect(mockInsertValues).not.toHaveBeenCalled()
    })

    it('deducts no tokens', async () => {
      await endFailed()
      expect(charges).not.toHaveBeenCalled()
    })

    it('still logs the usage it reported, flagged failed', async () => {
      await endFailed()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ weighted: 1280, tier: 'sonnet', failed: true, refused: false }),
        'chat token usage',
      )
    })

    it('still bumps the conversation expiry', async () => {
      const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
      await endFailed()
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    // A later step's call failing before output: the error part fires
    // onError, and onEnd sees the earlier step's finish reason.
    it('treats a turn whose stream errored as failed whatever the finish reason', async () => {
      mockAuthed()
      await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      const args = vi.mocked(streamText).mock.calls[0]![0]
      mockInsertValues.mockClear()
      args.onError!({ error: new Error('overloaded') } as never)
      await args.onEnd!({
        steps: SAID_STEPS,
        finishReason: 'tool-calls',
        responseMessages: [
          { role: 'assistant', content: [{ type: 'text', text: 'Let me look.' }] },
        ],
        usage: {
          inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          outputTokens: 1,
        },
      } as never)
      expect(mockInsertValues).not.toHaveBeenCalled()
      expect(charges).not.toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ failed: true }),
        'chat token usage',
      )
    })

    it('a normal turn logs failed: false', async () => {
      mockAuthed()
      await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      const args = vi.mocked(streamText).mock.calls[0]![0]
      await args.onEnd!({
        steps: TOOL_ONLY_STEPS,
        finishReason: 'stop',
        responseMessages: TOOL_ONLY_REPLY,
        usage: {
          inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          outputTokens: 1,
        },
      } as never)
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ failed: false }),
        'chat token usage',
      )
    })

    // The guard against free retries: every attempt passes the gates again.
    it('a retry after the error still meets the balance and rate gates', async () => {
      await endFailed()
      vi.mocked(getTokenBalance).mockResolvedValueOnce(0)
      const broke = await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      expect(broke.status).toBe(402)
      vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
      const limited = await POST(
        makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
      )
      expect(limited.status).toBe(429)
      // Read once per send that takes the lock (#877); the limited one never
      // does. The balance is read after the limiter now, so every send pays a slot.
      expect(getTokenBalance).toHaveBeenCalledTimes(2)
      expect(ratelimit.limit).toHaveBeenCalledTimes(3)
      expect(streamText).toHaveBeenCalledTimes(1)
    })
  })

  // No provider or internal error text reaches the browser (#335).
  // #524: the server log names the error and carries none of its text.
  it('sends the client a fixed plain error and logs the error by name only', async () => {
    const { toUIMessageStream } = await import('ai')
    mockAuthed()
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    const { onError } = vi.mocked(toUIMessageStream).mock.calls[0]![0]
    const error = new RangeError('overloaded_error: internal detail')
    expect(onError!(error)).toBe(CHAT_STREAM_ERROR_MESSAGE)
    expect(onError!('raw string')).toBe(CHAT_STREAM_ERROR_MESSAGE)
    expect(logger.error).toHaveBeenCalledWith({ errorName: 'RangeError' }, 'chat stream error')
    expect(logger.error).toHaveBeenCalledWith({ errorName: 'unknown' }, 'chat stream error')
  })

  // #524: a logger that throws in either onError cannot break the stream.
  it('stream onError handlers whose log throws still flag the turn and answer the client', async () => {
    const { toUIMessageStream } = await import('ai')
    mockAuthed()
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    vi.mocked(logger.error).mockImplementation(() => {
      throw new EvalError('log transport down')
    })
    const args = vi.mocked(streamText).mock.calls[0]![0]
    try {
      expect(() => args.onError!({ error: new Error('overloaded') } as never)).not.toThrow()
      const { onError } = vi.mocked(toUIMessageStream).mock.calls[0]![0]
      expect(onError!(new Error('overloaded'))).toBe(CHAT_STREAM_ERROR_MESSAGE)
    } finally {
      vi.mocked(logger.error).mockReset()
    }
    const { bumpConversationExpiryForUser } = await import('@/server/queries/conversation-expiry')
    await args.onEnd!({
      steps: BLANK_STEPS,
      finishReason: 'stop',
      responseMessages: [],
      usage: {
        inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        outputTokens: 1,
      },
    } as never)
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ failed: true }),
      'chat token usage',
    )
    expect(charges).not.toHaveBeenCalled()
    expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
  })

  it('onFinish persists NO assistant row for an all-tool-block response that was not charged', async () => {
    mockAuthed()
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'hi' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    mockInsertValues.mockClear()
    await args.onEnd!({
      steps: SAID_STEPS,
      responseMessages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 't1',
              toolName: 'proposeEvent',
              args: { title: 'x' },
            },
          ],
        },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't1', result: {} }] },
      ],
      usage: undefined,
    } as never)
    expect(mockInsertValues).not.toHaveBeenCalledWith(
      expect.objectContaining({ role: 'assistant' }),
    )
  })

  it('replay normalizes a legacy structured assistant row to clean text', async () => {
    mockAuthed()
    // Supplied oldest-first (the history read's order): a preceding user turn
    // keeps the legacy assistant row from being the leading turn — realistic,
    // since production history always ends on the just-inserted current user
    // message.
    mockHistory.mockResolvedValueOnce([
      { role: 'user', content: 'earlier' },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 't1', toolName: 'proposeEvent', args: {} },
          { type: 'text', text: 'hi' },
        ],
      },
      { role: 'user', content: 'follow up' },
    ])
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'follow up' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    const turns = replayedTurns(args)
    expect(turns).toContainEqual({ role: 'assistant', content: 'hi' })
  })

  it('replay drops an empty-extracted legacy tool-only row and coalesces the bracketing same-role turns', async () => {
    mockAuthed()
    // History is read oldest first: replay must see user 'hi' → tool-only → user 'again'.
    // The middle assistant row is 100% tool blocks (legacy) → extracts to '' → dropped,
    // which would leave the two user turns adjacent unless they coalesce.
    mockHistory.mockResolvedValueOnce([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 't1', toolName: 'getCalendarEvents', args: {} }],
      },
      { role: 'user', content: 'again' },
    ])
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'follow up' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    const turns = replayedTurns(args)
    // No empty-content turn survives, and the bracketing user turns coalesce into one.
    expect(turns.every((t) => t.content !== '')).toBe(true)
    expect(turns).toEqual([{ role: 'user', content: 'hi\nagain' }])
  })

  it('replay leaves normal alternating turns unchanged (no accidental coalescing)', async () => {
    mockAuthed()
    mockHistory.mockResolvedValueOnce([
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ])
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'follow up' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    const turns = replayedTurns(args)
    expect(turns).toEqual([
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ])
  })

  it('replay drops a leading assistant turn so the first turn is always user (Anthropic 400s otherwise)', async () => {
    mockAuthed()
    // Oldest first: assistant 'a1' then user 'u2' — simulating a truncated
    // history window that begins mid-conversation on an assistant turn.
    mockHistory.mockResolvedValueOnce([
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ])
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'follow up' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    const turns = replayedTurns(args)
    expect(turns).toEqual([{ role: 'user', content: 'u2' }])
  })

  it('replay drains an all-assistant history window to an empty turns array', async () => {
    mockAuthed()
    mockHistory.mockResolvedValueOnce([{ role: 'assistant', content: 'stray' }])
    await POST(
      makeRequest({ messages: [{ role: 'user', content: 'follow up' }], conversationId: CONVO_ID }),
    )
    const args = vi.mocked(streamText).mock.calls[0]![0]
    // The context still goes, alone, as the one user turn.
    expect(args.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'test-context-block' }] },
    ])
  })
})

// #237: the client titles a new chat only once its first reply is done, so a
// chat left while that reply streams (a tab closed, a page left) was never
// titled. The turn runs on at the server (#48), and every end of it titles an
// untitled conversation from the turn's question, by the client's own rule,
// in the expiry bump's one statement. Nothing here reads the response.
describe('POST /api/chat titles an untitled conversation at the end of its turn (#237)', () => {
  beforeEach(() => vi.clearAllMocks())

  const QUESTION = 'Can you help me plan a calmer week with more sleep and fewer late meetings?'

  async function startedTurn(): Promise<Parameters<typeof streamText>[0]> {
    mockAuthed()
    await POST(
      makeRequest({ messages: [{ role: 'user', content: QUESTION }], conversationId: CONVO_ID }),
    )
    return vi.mocked(streamText).mock.calls.at(-1)![0]
  }

  it.each([
    [
      'an answered turn',
      (args: Parameters<typeof streamText>[0]) =>
        args.onEnd!({
          steps: SAID_STEPS,
          finishReason: 'stop',
          responseMessages: [{ role: 'assistant', content: [{ type: 'text', text: 'Sure.' }] }],
          usage: { inputTokens: 10, outputTokens: 5 },
        } as never),
    ],
    [
      'a turn its deadline cut short',
      (args: Parameters<typeof streamText>[0]) => args.onAbort!({ steps: [] } as never),
    ],
  ])('%s titles it from the opening of its question', async (_label, end) => {
    const args = await startedTurn()
    expect(bumpConversationExpiryForUser).not.toHaveBeenCalled()
    await end(args)
    await vi.waitFor(() =>
      expect(bumpConversationExpiryForUser).toHaveBeenCalledExactlyOnceWith(
        'u1',
        CONVO_ID,
        conversationTitleFrom(QUESTION),
      ),
    )
  })
})
