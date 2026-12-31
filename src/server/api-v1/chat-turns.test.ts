// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// What the app's turn routes ask of the shared turn, and each refusal before
// the stream. Whole turns: tests/integration/api-v1-chat-turns.pg.test.ts.

vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
vi.mock('@/server/chat-turn', () => ({ runChatTurn: vi.fn() }))
vi.mock('@/server/chat-turn-answer', () => ({ readTurnEvents: vi.fn() }))
vi.mock('@/server/core/read-rows', () => ({
  readsOn24hClock: vi.fn(async () => true),
  storedTimeZone: vi.fn(async () => 'Europe/Paris'),
}))
vi.mock('@/server/queries/chat-turns', () => ({ readStoredTurnText: vi.fn() }))
vi.mock('@/server/api-v1/chat-confirm', async () => ({
  busyRefusal: (inFlight: string | null, chatId: string) =>
    inFlight === chatId ? 'turn_in_flight' : 'turn_in_flight_elsewhere',
  wordedEntry: vi.fn(),
}))
vi.mock('@/server/api-v1/chat-overlaps', () => ({
  withOverlapNote: vi.fn(async (_userId: string, card: { notes: readonly string[] }) => ({
    ...card,
    notes: [...card.notes, 'Overlaps Work'],
  })),
}))
vi.mock('@/server/api-v1/endpoint', async () => {
  const { NextResponse } = await import('next/server')
  return {
    apiError: (code: string) => NextResponse.json({ error: { code } }),
    invalidRequest: () => NextResponse.json({ error: { code: 'invalid_request' } }),
    // The real one is tested in endpoint.test.ts: the limit, then the body, then the write.
    serveWrite: async (
      req: Request,
      schema: { parse: (body: unknown) => unknown },
      write: (userId: string, body: unknown) => Promise<Response>,
      limit: (userId: string) => Promise<string>,
    ) => {
      await limit('user-1')
      return write('user-1', schema.parse(await req.json()))
    },
  }
})

import { checkRateLimit } from '@/lib/rate-limit-guard'
import { wordedEntry } from '@/server/api-v1/chat-confirm'
import { withOverlapNote } from '@/server/api-v1/chat-overlaps'
import { declineChatCard, sendChatMessage } from '@/server/api-v1/chat-turns'
import { runChatTurn, type ChatTurnOutcome } from '@/server/chat-turn'
import { readTurnEvents, type TurnEvent } from '@/server/chat-turn-answer'
import { readsOn24hClock, storedTimeZone } from '@/server/core/read-rows'
import { readStoredTurnText } from '@/server/queries/chat-turns'

const CHAT = '6e100000-0000-4000-8000-0000000006e1'
const ID = '6e200000-0000-4000-8000-0000000006e2'
const EVENT = { title: 'Row', date: '2031-03-24', start: '09:00', end: '10:00' }
const EVENT_CARD = { id: ID, kind: 'add_event', proposal: { ...EVENT, timeZone: 'Europe/Paris' } }
const CHANGE_CARD = {
  id: ID,
  kind: 'change_event',
  proposal: {
    operation: 'delete',
    entityId: CHAT,
    version: 'a'.repeat(64),
    timeZone: 'Europe/Paris',
    shown: { action: 'Delete Row' },
  },
}
const MEASURE_CARD = {
  id: ID,
  kind: 'measure_entry',
  proposal: { measureId: CHAT, value: 5, date: '2031-03-24', timeZone: 'Europe/Paris' },
}

const request = (body: object) =>
  new Request('https://cybond.test/x', { method: 'POST', body: JSON.stringify(body) })
const say = (extra: object = {}, chat = CHAT) =>
  sendChatMessage(request({ id: ID, text: 'Plan my week', ...extra }), chat)
const decline = (card: object, extra: object = {}, chat = CHAT) =>
  declineChatCard(request({ card, ...extra }), chat)
const asked = () => vi.mocked(runChatTurn).mock.calls[0]![0]
const askedText = () => asked().request.messages[0]!.content
const codeOf = async (response: Response) =>
  ((await response.json()) as { error: { code: string } }).error.code
const outcome = (value: unknown) =>
  vi.mocked(runChatTurn).mockResolvedValue(value as ChatTurnOutcome)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(readStoredTurnText).mockResolvedValue(null)
  outcome({ kind: 'recorded' })
})

describe('a message', () => {
  it('runs the shared turn as the caller, behind the chat limit that fails closed', async () => {
    const response = await say({ id: ID.toUpperCase() }, CHAT.toUpperCase())

    expect(await response.text()).toBe('{"type":"end","how":"done"}\n')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(checkRateLimit).toHaveBeenCalledExactlyOnceWith('user-1', { failClosed: true })
    expect(asked()).toMatchObject({
      userId: 'user-1',
      request: {
        messages: [{ role: 'user', content: 'Plan my week', id: ID }],
        conversationId: CHAT,
      },
      refuseWalkThrough: true,
      recordsCardLines: true,
    })
    expect(asked().request).not.toHaveProperty('trigger')
    expect(readStoredTurnText).not.toHaveBeenCalled()
    expect(await asked().readTimeZone()).toBe('Europe/Paris')
  })

  it('takes the zone it is sent', async () => {
    await say({ timeZone: 'Asia/Tokyo' })
    expect(await asked().readTimeZone()).toBe('Asia/Tokyo')
    expect(storedTimeZone).not.toHaveBeenCalled()
  })

  it.each([
    ['the text stored under its id', '[DENY] Row reason: Late', '[DENY] Row reason: Late'],
    ['the text sent when none is stored', null, 'Plan my week'],
  ])('a retry answers %s', async (_, stored, text) => {
    vi.mocked(readStoredTurnText).mockResolvedValue(stored)
    await say({ retry: true })
    expect(readStoredTurnText).toHaveBeenCalledExactlyOnceWith('user-1', CHAT, ID)
    expect(asked().request.trigger).toBe('regenerate-message')
    expect(askedText()).toBe(text)
  })

  it('a chat id of another shape is not found, and nothing is read', async () => {
    expect(await codeOf(await say({ retry: true }, 'nope'))).toBe('not_found')
    expect(readStoredTurnText).not.toHaveBeenCalled()
    expect(runChatTurn).not.toHaveBeenCalled()
  })

  it.each([
    [{ kind: 'no_user' }, 'unauthorized'],
    [{ kind: 'not_found' }, 'not_found'],
    [{ kind: 'walk_through' }, 'website_only'],
    [{ kind: 'busy', inFlight: CHAT }, 'turn_in_flight'],
    [{ kind: 'busy', inFlight: ID }, 'turn_in_flight_elsewhere'],
    [{ kind: 'unavailable' }, 'unavailable'],
    [{ kind: 'out_of_tokens' }, 'out_of_tokens'],
    [{ kind: 'already_answered' }, 'already_answered'],
    [{ kind: 'already_stored' }, 'already_stored'],
  ])('%j is refused as %s', async (kind, code) => {
    outcome(kind)
    expect(await codeOf(await say())).toBe(code)
    expect(readTurnEvents).not.toHaveBeenCalled()
  })

  it('draws the cards of a running turn, with the zone and the clock read once', async () => {
    outcome({ kind: 'running', turn: {} })
    const tool: TurnEvent = {
      type: 'tool',
      toolCallId: 'c',
      toolName: 'proposeEvent',
      input: {},
      output: EVENT,
    }
    vi.mocked(readTurnEvents).mockReturnValue(
      new ReadableStream<TurnEvent>({
        start(controller) {
          for (const event of [tool, tool, { type: 'end', how: 'done' } as const]) {
            controller.enqueue(event)
          }
        },
      }),
    )
    const text = await (await say()).text()
    const lines = text
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; card?: { notes: string[] } })
    expect(lines.map(({ type }) => type)).toEqual(['waiting', 'card', 'card', 'end'])
    expect(lines[1]!.card!.notes).toContain('Overlaps Work')
    expect(withOverlapNote).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ kind: 'add_event' }),
    )
    expect(readsOn24hClock).toHaveBeenCalledExactlyOnceWith('user-1')
    expect(storedTimeZone).toHaveBeenCalledExactlyOnceWith('user-1')
  })

  it('a clock that cannot be read does not end a turn that is already paid for', async () => {
    outcome({ kind: 'running', turn: {} })
    vi.mocked(readsOn24hClock).mockRejectedValueOnce(new Error('down'))
    vi.mocked(readTurnEvents).mockReturnValue(
      new ReadableStream<TurnEvent>({
        start(controller) {
          controller.enqueue({
            type: 'tool',
            toolCallId: 'c',
            toolName: 'proposeEvent',
            input: {},
            output: EVENT,
          })
          controller.enqueue({ type: 'end', how: 'done' })
        },
      }),
    )
    const text = await (await say()).text()
    expect(text).toContain('"type":"card"')
    expect(text).toMatch(/"how":"done"}\n$/)
  })
})

describe('a decline', () => {
  it.each<[string, object, object, RegExp]>([
    ['an event', EVENT_CARD, {}, /^\[DENY\] Row(?!.*reason)/],
    ['an event, with a reason', EVENT_CARD, { reason: 'Late' }, /^\[DENY\] Row.* reason: Late$/],
    [
      'an event at a time its day skips',
      { ...EVENT_CARD, proposal: { ...EVENT_CARD.proposal, date: '2031-03-30', start: '02:30' } },
      {},
      /^\[DENY\] Row/,
    ],
    ['a change', CHANGE_CARD, {}, /^\[DENY\] Delete Row$/],
  ])('stores the line of %s', async (_, card, extra, line) => {
    await decline(card, extra)
    expect(askedText()).toMatch(line)
    expect(asked().request.messages[0]!.id).toBe(ID)
  })

  it('words an entry by its measure, and one that is gone by nothing', async () => {
    vi.mocked(wordedEntry).mockResolvedValueOnce({
      measureName: 'Weight',
      amount: '5 kg',
      date: '2031-01-06',
    } as never)
    await decline(MEASURE_CARD)
    expect(askedText()).toBe('[DENY] Log 5 kg for Weight on 2031-01-06')
    vi.mocked(runChatTurn).mockClear()
    vi.mocked(wordedEntry).mockResolvedValueOnce('missing')
    await decline(MEASURE_CARD)
    expect(askedText()).toBe('[DENY]')
  })

  it.each([[{ ...EVENT_CARD, proposal: { title: 'Row' } }], [{ ...CHANGE_CARD, proposal: {} }]])(
    'refuses what is no such card',
    async (card) => {
      expect(await codeOf(await decline(card))).toBe('invalid_request')
      expect(runChatTurn).not.toHaveBeenCalled()
    },
  )

  it('a retry sends the stored line, unless the card was confirmed', async () => {
    vi.mocked(readStoredTurnText).mockResolvedValueOnce('[DENY] Row reason: Late')
    await decline(EVENT_CARD, { retry: true })
    expect(askedText()).toBe('[DENY] Row reason: Late')
    vi.mocked(runChatTurn).mockClear()
    vi.mocked(readStoredTurnText).mockResolvedValueOnce('[CONFIRMED] Row')
    expect(await codeOf(await decline(EVENT_CARD, { retry: true }))).toBe('already_stored')
    expect(runChatTurn).not.toHaveBeenCalled()
  })
})
