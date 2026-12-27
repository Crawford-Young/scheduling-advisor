// "Walk me through it" (cybond-specs#5): the chat route on a conversation opened
// for one session, against the REAL AI SDK streamText and an offline mock model.
// The queries are stood in for; their SQL runs on Postgres in
// tests/integration/session-walk.pg.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import type { MockLanguageModelV4 } from 'ai/test'

type StreamResult = Awaited<ReturnType<MockLanguageModelV4['doStream']>>
type StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never
type CallOptions = Parameters<MockLanguageModelV4['doStream']>[0]

const { conversation, model, history } = vi.hoisted(() => ({
  conversation: { row: {} as Record<string, unknown> },
  model: { plan: [] as unknown[][], calls: [] as unknown[] },
  history: { rows: [] as unknown[] },
}))

vi.mock('@/db', () => ({
  db: {
    query: { users: { findFirst: vi.fn().mockResolvedValue({ timezone: 'UTC' }) } },
    select: () => ({ from: () => ({ where: async () => [conversation.row] }) }),
    insert: () => ({ values: async () => [] }),
  },
}))
vi.mock('@/lib/ai', () => ({ tierModels: { sonnet: 'unused', opus: 'unused' } }))
vi.mock('@/lib/chat/model-tiers', async () => {
  const { MockLanguageModelV4, convertArrayToReadableStream } = await import('ai/test')
  const mockModel = new MockLanguageModelV4({
    doStream: async (options) => {
      const parts = model.plan[model.calls.length]
      model.calls.push(options)
      if (parts === undefined) throw new Error('no model call planned')
      return { stream: convertArrayToReadableStream(parts as StreamPart[]) }
    },
  })
  const tier = { tier: 'sonnet', model: mockModel, multiplier: 1, label: 'Sonnet' }
  return { MODEL_TIERS: { sonnet: tier, opus: tier } }
})
vi.mock('next/server', async () => {
  const actual = await vi.importActual<typeof import('next/server')>('next/server')
  return { ...actual, after: vi.fn() }
})
vi.mock('@/auth', () => ({ auth: vi.fn(async () => ({ user: { id: 'u1' } })) }))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: vi.fn(async () => ({ status: 'held', release: async () => {} })),
  getChatTurnInFlight: vi.fn(async () => null),
}))
vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: vi.fn().mockResolvedValue(100),
  storeChargedReply: vi.fn(),
}))
vi.mock('@/server/queries/chat-turns', () => ({
  readReplayHistory: vi.fn(async () => history.rows),
  readResentTurn: vi.fn(async () => 'unstored'),
  storeUserTurn: vi.fn(async () => true),
}))
vi.mock('@/server/queries/conversation-expiry', () => ({
  bumpConversationExpiryForUser: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/server/session-walk', () => ({
  readSessionWalk: vi.fn(),
  sessionLinkOf: vi.fn(() => 'link'),
}))
vi.mock('@/lib/chat/context-builder', () => ({
  buildContextBlock: vi.fn(async () => 'ordinary-context-block'),
}))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn(async () => 'UTC') }))
vi.mock('@/lib/chat/gear-summary', () => ({ getGearSummary: vi.fn(async () => null) }))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/queries/cy-goals', () => ({ getCyGoals: vi.fn(), getCyMeasure: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))

import { POST } from '@/app/api/chat/route'
import { buildContextBlock } from '@/lib/chat/context-builder'
import { SESSION_MODE } from '@/lib/chat/modes/session'
import { WALK_REFUSALS, type SessionWalk } from '@/lib/chat/session-walk'
import { buildSystemPrompt } from '@/lib/chat/system-prompt'
import { storeChargedReply } from '@/server/queries/tokens'
import { readSessionWalk } from '@/server/session-walk'

const CONVO = '9b2e4c6a-3d5f-4a7b-8c9d-0e1f2a3b4c5d'
const EVENT = '11111111-1111-4111-8111-111111111111'
const USAGE = {
  inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 20, text: 20, reasoning: 0 },
}
const WALK: SessionWalk = {
  eventId: EVENT,
  title: 'Strength',
  startAt: new Date('2026-12-26T09:00:00.000Z'),
  endAt: new Date('2026-12-26T10:00:00.000Z'),
  allDay: false,
  plan: {
    routes: [
      {
        id: 'main',
        name: 'Main',
        items: [
          {
            id: 'squat',
            name: 'Squat',
            dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 8, restSec: 90 },
            cues: [],
          },
          { id: 'jog', name: 'Jog', dose: { kind: 'duration', minutes: 20 }, cues: [] },
        ],
      },
    ],
  },
  planVersion: 'v1',
  ownPlan: true,
  inSeries: false,
  checkedIn: false,
}

const says = (text: string): unknown[] => [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: text },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: USAGE },
]
const calls = (toolName: string, input: unknown): unknown[] => [
  { type: 'tool-call', toolCallId: 'c1', toolName, input: JSON.stringify(input) },
  { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage: USAGE },
]

async function send(text: string, earlier: readonly unknown[] = []): Promise<string> {
  history.rows = [{ role: 'session', content: EVENT }, ...earlier, { role: 'user', content: text }]
  const response = await POST(
    new NextRequest('http://localhost/api/chat', {
      method: 'POST',
      body: JSON.stringify({ conversationId: CONVO, messages: [{ role: 'user', content: text }] }),
    }),
  )
  expect(response.status).toBe(200)
  return response.text()
}

const call = (index: number): CallOptions => model.calls[index] as CallOptions
const toolNames = (index: number): string[] => (call(index).tools ?? []).map(({ name }) => name)
const systemText = (index: number): string => {
  const [first] = call(index).prompt
  return first?.role === 'system' ? first.content : ''
}

beforeEach(() => {
  vi.clearAllMocks()
  model.plan = []
  model.calls = []
  conversation.row = { model: 'sonnet', sessionEventId: EVENT }
  vi.mocked(readSessionWalk).mockResolvedValue(WALK)
})

describe('a chat opened for a session', () => {
  it('runs on the session prompt, its own tools and the caller’s session', async () => {
    model.plan = [says('First up: squats, 3 sets of 8.')]
    await send('Walk me through it')
    expect(readSessionWalk).toHaveBeenCalledWith('u1', EVENT)
    expect(systemText(0)).toBe(SESSION_MODE.buildSystem())
    expect(toolNames(0)).toEqual(['proposeCheckIn', 'proposePlanChange'])
    expect(buildContextBlock).not.toHaveBeenCalled()
    // The marker row is no turn: the one message holds the session and the words.
    const [, ...turns] = call(0).prompt
    expect(turns).toHaveLength(1)
    const sent = JSON.stringify(turns)
    expect(sent).toContain('[i1] \\"Squat\\"')
    expect(sent).toContain('Walk me through it')
    expect(sent).not.toContain(EVENT)
  })

  it('ends the turn on the check-in card and keeps a line of what it proposed', async () => {
    model.plan = [
      calls('proposeCheckIn', {
        items: [
          { item: 'i1', status: 'partial', values: [8, 8, 3], note: 'last one hard' },
          { item: 'i2', status: 'skipped' },
        ],
      }),
    ]
    const body = await send('did 3 of 8 on the last set, skipped the jog')
    expect(model.calls).toHaveLength(1)
    expect(body).toContain('"planVersion":"v1"')
    expect(storeChargedReply).toHaveBeenCalledTimes(1)
    const [, , reply] = vi.mocked(storeChargedReply).mock.calls[0]!
    // With the numbers, so a later turn still sees what a declined card held.
    expect(reply.content).toBe(
      'Proposed: Check in Strength: 1 partly, 1 skipped. Squat: partly, Reps per set: 8, 8, 3, note: last one hard; Jog: skipped',
    )
  })

  // A walk may go on days later: a turn never uses the plan an earlier one saw.
  it('reads the plan as it is now on every turn', async () => {
    model.plan = [says('First up: squats.')]
    await send('Walk me through it')
    const [route] = WALK.plan!.routes
    const items = route!.items.map((item, index) => ({ ...item, name: `Edited ${index}` }))
    vi.mocked(readSessionWalk).mockResolvedValue({
      ...WALK,
      plan: { routes: [{ ...route!, items }] },
    })
    model.plan = [says('Now the new one.')]
    await send('Next')
    expect(readSessionWalk).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(call(0).prompt)).toContain('[i1] \\"Squat\\"')
    expect(JSON.stringify(call(1).prompt)).toContain('[i1] \\"Edited 0\\"')
    expect(JSON.stringify(call(1).prompt)).not.toContain('Squat')
  })

  describe('with a long history', () => {
    const exchange = (said: string, reply: string): unknown[] => [
      { role: 'user', content: said },
      { role: 'assistant', content: reply },
    ]
    const promptOf = (): string => JSON.stringify(call(0).prompt)

    // 200 exchanges, a few hundred characters each: nothing said is left out.
    it('replays all of a 50-item walk', async () => {
      const talk = Array.from({ length: 200 }, (_, n) =>
        exchange(`answer ${n}. ${'w'.repeat(150)}`, `reply ${n}. ${'w'.repeat(300)}`),
      )
      model.plan = [says('All set.')]
      await send("that's everything", talk.flat())
      expect(call(0).prompt.filter(({ role }) => role !== 'system')).toHaveLength(401)
      expect(promptOf()).toContain('answer 0.')
    })

    it('leaves the oldest pastes out before they outgrow the model, never the new message', async () => {
      const talk = Array.from({ length: 30 }, (_, n) =>
        exchange(`paste ${n}. ${'w'.repeat(49_000)}`, `reply ${n}.`),
      )
      model.plan = [says('Got it.')]
      await send('and that is all of it', talk.flat())
      expect(promptOf().length).toBeLessThan(200_000)
      expect(promptOf()).not.toContain('paste 0.')
      expect(promptOf()).toContain('paste 29.')
      expect(promptOf()).toContain('and that is all of it')
    })
  })

  it('gives the model a refusal to act on, and stores no proposal', async () => {
    model.plan = [
      calls('proposeCheckIn', {
        items: [
          { item: 'i1', status: 'partial' },
          { item: 'i2', status: 'done' },
        ],
      }),
      says('How many reps did you get?'),
    ]
    await send('did some of the squats')
    expect(model.calls).toHaveLength(2)
    expect(JSON.stringify(call(1).prompt)).toContain('needs its numbers')
    const [, , reply] = vi.mocked(storeChargedReply).mock.calls[0]!
    expect(reply.content).toBe('How many reps did you get?')
  })

  it.each([
    ['gone or not theirs', null, WALK_REFUSALS.gone],
    ['checked in', { ...WALK, checkedIn: true }, WALK_REFUSALS.checkedIn],
  ])('stays a session chat when the session is %s, and says so', async (_, walk, reason) => {
    vi.mocked(readSessionWalk).mockResolvedValue(walk)
    model.plan = [says('Nothing to do.')]
    await send('Walk me through it')
    expect(toolNames(0)).toEqual(['proposeCheckIn', 'proposePlanChange'])
    expect(JSON.stringify(call(0).prompt)).toContain(reason)
  })
})

describe('an ordinary chat', () => {
  // Its window is counted in rows alone, as it always was.
  it('replays every row it read, however long', async () => {
    conversation.row = { model: 'sonnet', sessionEventId: null }
    model.plan = [says('Hi.')]
    const talk = Array.from({ length: 5 }, (_, n) => [
      { role: 'user', content: `paste ${n}. ${'w'.repeat(49_000)}` },
      { role: 'assistant', content: `reply ${n}.` },
    ])
    await send('Plan my week', talk.flat())
    expect(JSON.stringify(call(0).prompt)).toContain('paste 0.')
  })

  it.each([
    ['with no session marker', { model: 'sonnet', sessionEventId: null }],
    ['read without the marker', { model: 'sonnet' }],
  ])('%s keeps its own prompt, context and tools', async (_, row) => {
    conversation.row = row
    model.plan = [says('Hi.')]
    await send('Plan my week')
    expect(readSessionWalk).not.toHaveBeenCalled()
    expect(systemText(0)).toBe(buildSystemPrompt())
    expect(JSON.stringify(call(0).prompt)).toContain('ordinary-context-block')
    expect(toolNames(0)).toContain('proposeEvent')
    expect(toolNames(0)).not.toContain('proposeCheckIn')
    expect(toolNames(0)).not.toContain('proposePlanChange')
  })
})
