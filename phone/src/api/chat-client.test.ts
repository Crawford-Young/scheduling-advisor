import type { ChatCard, StreamLine } from '@/pure/chat-types'

import { createApiClient, type FetchInit, type FetchLike, type FetchResponse } from './client'
import { SILENCE_MS } from './json-lines'
import { schemaErrors } from './testing'

const BASE = 'https://api.example/api/v1'
const CHAT = '00000000-0000-4000-8000-0000000000c1'
const MESSAGE = '00000000-0000-4000-8000-0000000000a1'
const CARD: ChatCard = {
  id: '00000000-0000-4000-8000-0000000000b1',
  kind: 'change_event',
  action: 'move',
  title: 'Yoga — evening',
  before: ['Friday, 5:00 PM'],
  lines: ['Saturday, 5:00 PM'],
  notes: [],
  proposal: { anything: { at: [1, null] } },
}
const REQUEST = { id: MESSAGE, text: 'Move yoga', timeZone: 'America/Chicago' }

type Chunk = Uint8Array | Error | 'hang'
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const lines = (...all: readonly unknown[]): string =>
  all.map((line) => `${JSON.stringify(line)}\n`).join('')

/** An answer whose body comes in these pieces. */
function streamed(chunks: readonly Chunk[], onHang?: (drop: () => void) => void): FetchResponse {
  const queue = [...chunks]
  return {
    status: 200,
    headers: { get: () => null },
    text: () => Promise.reject(new Error('the body is read as a stream')),
    body: {
      getReader: () => ({
        read: async () => {
          const next = queue.shift()
          if (next === undefined) return { done: true }
          if (next instanceof Error) throw next
          if (next === 'hang') {
            return new Promise((_, reject) => onHang?.(() => reject(new Error('aborted'))))
          }
          return { done: false, value: next }
        },
      }),
    },
  }
}

const whole = (status: number, body: unknown): FetchResponse => ({
  status,
  headers: { get: () => null },
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
})

function setup(...answers: readonly FetchResponse[]) {
  const auth: { token: string | null } = { token: 'token-1' }
  const queue = [...answers]
  const fetch = jest.fn<Promise<FetchResponse>, [string, FetchInit]>(async () => {
    const next = queue.shift()
    if (next === undefined) throw new Error('no network')
    return next
  }) satisfies FetchLike
  const onUnauthorized = jest.fn(async () => 'token-2')
  const { cy } = createApiClient({
    baseUrl: BASE,
    fetch,
    getAccessToken: async () => auth.token,
    onUnauthorized,
  })
  const seen: StreamLine[] = []
  const send = () => cy.sendMessage(CHAT, REQUEST, (line) => seen.push(line))
  return { auth, cy, fetch, seen, send, onUnauthorized }
}

const refusal = (code: string) => ({ error: { code, message: 'for logs' } })

it('asks for the chats, one chat, and a new one', async () => {
  const { cy, fetch } = setup()

  await cy.getChats()
  await cy.getChat('a/b')
  await cy.createChat(CHAT)

  expect(fetch.mock.calls.map(([url, { method, body }]) => [method, url, body])).toEqual([
    ['GET', `${BASE}/chats`, undefined],
    ['GET', `${BASE}/chats/a%2Fb`, undefined],
    ['POST', `${BASE}/chats`, JSON.stringify({ id: CHAT })],
  ])
})

it('waits for a confirmed card as long as for the first word of a reply', async () => {
  jest.useFakeTimers()
  const { cy, fetch } = setup()
  fetch.mockImplementation(
    (_, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Aborted')))
      }),
  )
  const settled = jest.fn()
  const card = { id: CARD.id, kind: 'change_event', proposal: {} } as const
  void cy.confirmCard(CHAT, card).then(settled)
  await jest.advanceTimersByTimeAsync(SILENCE_MS - 1)
  expect(settled).not.toHaveBeenCalled()
  await jest.advanceTimersByTimeAsync(1)
  expect(settled).toHaveBeenCalledWith({ ok: false, error: { kind: 'offline' } })
  jest.useRealTimers()
})

it('sends what the contract asks for', async () => {
  const { cy, fetch, send } = setup()
  const card = { id: CARD.id, kind: 'change_event', proposal: CARD.proposal! } as const

  await send()
  await cy.confirmCard(CHAT, card)
  await cy.declineCard(CHAT, { card, timeZone: 'America/Chicago' })

  const sent = fetch.mock.calls.map(([url, init]) => [url, JSON.parse(init.body!) as unknown])
  expect(sent).toEqual([
    [`${BASE}/chats/${CHAT}/messages`, REQUEST],
    [`${BASE}/chats/${CHAT}/cards/confirm`, { cards: [card] }],
    [`${BASE}/chats/${CHAT}/cards/decline`, { card, timeZone: 'America/Chicago' }],
  ])
  expect(schemaErrors('SendChatMessageRequest', sent[0]![1])).toEqual([])
  expect(schemaErrors('ConfirmChatCardsRequest', sent[1]![1])).toEqual([])
  expect(schemaErrors('DeclineChatCardRequest', sent[2]![1])).toEqual([])
})

describe('a confirmed card', () => {
  it('answers its outcome', async () => {
    const { cy } = setup(whole(200, { results: [{ id: CARD.id, outcome: 'goal' }] }))
    const card = { id: CARD.id, kind: 'change_event', proposal: {} } as const
    expect(await cy.confirmCard(CHAT, card)).toEqual({ ok: true, data: 'goal' })
  })

  it.each([
    ['an outcome of a newer server', [{ id: CARD.id, outcome: 'later' }]],
    ['nothing about this card', [{ id: MESSAGE, outcome: 'done' }]],
  ])('counts %s as not known to be saved', async (_, results) => {
    const { cy } = setup(whole(200, { results }))
    const card = { id: CARD.id, kind: 'habit', proposal: {} } as const
    expect(await cy.confirmCard(CHAT, card)).toEqual({ ok: true, data: 'failed' })
  })
})

it('answers how a declined card ended', async () => {
  const card = { id: CARD.id, kind: 'habit', proposal: {} } as const
  const { cy } = setup(streamed([bytes(lines({ type: 'waiting' }, { type: 'end', how: 'done' }))]))
  const declined = await cy.declineCard(CHAT, { card, timeZone: 'America/Chicago' })
  expect(declined).toEqual({ ok: true, data: 'done' })
})

describe('a reply', () => {
  const REPLY = lines(
    { type: 'waiting' },
    { type: 'text', text: 'Café ' },
    { type: 'text', text: '☕' },
    { type: 'card', card: CARD },
    { type: 'end', how: 'done' },
  )
  const READ = [
    { type: 'waiting' },
    { type: 'text', text: 'Café ' },
    { type: 'text', text: '☕' },
    { type: 'card', card: CARD },
  ]

  it.each([1, 3, 7, 10_000])('is read in pieces of %i bytes', async (size) => {
    const all = bytes(REPLY)
    const pieces: Uint8Array[] = []
    for (let at = 0; at < all.length; at += size) pieces.push(all.slice(at, at + size))
    const { seen, send } = setup(streamed(pieces))

    expect(await send()).toEqual({ ok: true, data: 'done' })
    expect(seen).toEqual(READ)
  })

  it('is read whole where the phone has no stream', async () => {
    const { seen, send } = setup(whole(200, REPLY))

    expect(await send()).toEqual({ ok: true, data: 'done' })
    expect(seen).toEqual(READ)
  })

  it('takes a last line without its line break', async () => {
    const { send } = setup(streamed([bytes(REPLY.trimEnd())]))
    expect(await send()).toEqual({ ok: true, data: 'done' })
  })

  it('skips lines it does not know or cannot read', async () => {
    const odd = `${lines({ type: 'later', x: 1 }, 7)}not json\n\n${lines({ type: 'card', card: 1 })}`
    const { seen, send } = setup(streamed([bytes(odd), bytes(REPLY)]))

    expect(await send()).toEqual({ ok: true, data: 'done' })
    expect(seen).toEqual(READ)
  })

  it('draws a card of a newer server without its new names', async () => {
    const card = { ...CARD, action: 'swap' }
    const other = { ...CARD, kind: 'poll', action: 'vote' }
    const text = lines({ type: 'card', card }, { type: 'card', card: other })
    const { seen, send } = setup(streamed([bytes(text)]))

    await send()

    expect(seen).toEqual([
      { type: 'card', card: { ...CARD, action: 'change' } },
      { type: 'card', card: { ...CARD, kind: 'other', action: 'change' } },
    ])
  })

  it.each([
    ['breaks off', new Error('gone')],
    ['ends in the middle of a line', bytes('{"type":"en')],
  ])('is lost when the connection %s, with what came before it', async (_, chunk) => {
    const { seen, send } = setup(streamed([bytes(lines({ type: 'text', text: 'So' })), chunk]))

    expect(await send()).toEqual({ ok: true, data: 'lost' })
    expect(seen).toEqual([{ type: 'text', text: 'So' }])
  })

  it('is lost when it ends in a way nobody here knows', async () => {
    const { send } = setup(streamed([bytes(lines({ type: 'end', how: 'later' }))]))
    expect(await send()).toEqual({ ok: true, data: 'lost' })
  })

  it('reads nothing after its end', async () => {
    const after = lines({ type: 'end', how: 'refused' }, { type: 'text', text: 'late' })
    const { seen, send } = setup(streamed([bytes(after)]))

    expect(await send()).toEqual({ ok: true, data: 'refused' })
    expect(seen).toEqual([])
  })

  it('stays open however long it takes, while something comes in time', async () => {
    jest.useFakeTimers()
    const slow = (text: string, ms: number) =>
      new Promise<Uint8Array>((done) => setTimeout(() => done(bytes(text)), ms))
    const answer = streamed([])
    const waits = [1, 2, 3].map(() => lines({ type: 'waiting' }))
    const body = {
      getReader: () => ({
        read: async () => {
          const next = [...waits, lines({ type: 'end', how: 'done' })][at]!
          at += 1
          return { done: false, value: await slow(next, SILENCE_MS - 1) }
        },
      }),
    }
    let at = 0
    const { fetch, send } = setup({ ...answer, body })
    const sent = send()
    await jest.advanceTimersByTimeAsync(SILENCE_MS * 4 - 5)
    expect(fetch.mock.calls[0]![1].signal.aborted).toBe(false)
    await jest.advanceTimersByTimeAsync(5)

    expect(await sent).toEqual({ ok: true, data: 'done' })
    jest.useRealTimers()
  })

  it('is lost once nothing came for longer than the server is ever silent', async () => {
    jest.useFakeTimers()
    let drop = (): void => undefined
    const answer = streamed([bytes(lines({ type: 'waiting' })), 'hang'], (it) => {
      drop = it
    })
    const { fetch, send } = setup(answer)
    const sent = send()
    await jest.advanceTimersByTimeAsync(0)
    const { signal } = fetch.mock.calls[0]![1]
    signal.addEventListener('abort', () => drop())

    await jest.advanceTimersByTimeAsync(SILENCE_MS - 1)
    expect(signal.aborted).toBe(false)
    await jest.advanceTimersByTimeAsync(1)

    expect(await sent).toEqual({ ok: true, data: 'lost' })
    jest.useRealTimers()
  })
})

describe('a message that is not taken', () => {
  it.each([
    [402, 'out_of_tokens', 'refused'],
    [409, 'turn_in_flight', 'refused'],
    [409, 'already_stored', 'refused'],
    [429, 'too_many_requests', 'rate_limited'],
    [503, 'unavailable', 'server'],
  ])('says %i %s', async (status, code, kind) => {
    const { seen, send } = setup(whole(status, refusal(code)))

    expect(await send()).toEqual({ ok: false, error: { kind, status, code } })
    expect(seen).toEqual([])
  })

  it('is offline when no answer comes at all', async () => {
    const { send } = setup()
    expect(await send()).toEqual({ ok: false, error: { kind: 'offline' } })
  })

  it('does not go out without a sign-in', async () => {
    const { auth, fetch, send } = setup()
    auth.token = null

    expect(await send()).toEqual({ ok: false, error: { kind: 'unauthorized' } })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('goes out once more with a renewed sign-in', async () => {
    const reply = streamed([bytes(lines({ type: 'end', how: 'done' }))])
    const { fetch, send, onUnauthorized } = setup(whole(401, refusal('unauthorized')), reply)

    expect(await send()).toEqual({ ok: true, data: 'done' })
    expect(onUnauthorized).toHaveBeenCalledWith('token-1')
    expect(fetch.mock.calls[1]![1].headers.Authorization).toBe('Bearer token-2')
  })
})
