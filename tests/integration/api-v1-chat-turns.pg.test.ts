// @vitest-environment node
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The phone app's turns of Cy on real Postgres, with a fake model
// (docs/agents/api-v1.md, "Chats"): what is streamed, stored and charged.

const fake = vi.hoisted(() => ({
  plan: [] as unknown[][],
  calls: [] as { prompt: unknown; tools?: { name: string }[] }[],
  tasks: [] as Promise<unknown>[],
}))
vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => ({ value: 'Europe/Paris' }) }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: unknown) =>
    void fake.tasks.push(Promise.resolve(typeof task === 'function' ? task() : task)),
}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }))
vi.mock('@/lib/redis', async (importOriginal) => {
  const open = {
    limit: () => Promise.resolve({ success: true }),
    getRemaining: () => Promise.resolve({ remaining: 1 }),
  }
  return {
    ...(await importOriginal<typeof import('@/lib/redis')>()),
    ratelimit: open,
    apiIpRatelimit: open,
    apiBearerRatelimit: open,
    apiReadRatelimit: open,
    apiWriteRatelimit: open,
  }
})
vi.mock('@/lib/chat/model-tiers', async () => {
  const { MockLanguageModelV4, convertArrayToReadableStream } = await import('ai/test')
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      fake.calls.push(options as never)
      const parts = fake.plan.shift()
      if (parts === undefined) throw new Error('no model call planned')
      return { stream: convertArrayToReadableStream(parts as never[]) }
    },
  })
  return { MODEL_TIERS: { sonnet: { tier: 'sonnet', model, multiplier: 1, label: 'Sonnet' } } }
})
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: async () => ({ status: 'held', release: async () => undefined }),
  getChatTurnInFlight: async () => null,
}))

import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { POST as confirm } from '@/app/api/v1/chats/[chatId]/cards/confirm/route'
import {
  GET as postIsAllThereIs,
  POST as decline,
} from '@/app/api/v1/chats/[chatId]/cards/decline/route'
import { POST as send } from '@/app/api/v1/chats/[chatId]/messages/route'
import { POST as sendOnWebsite } from '@/app/api/chat/route'
import { auth } from '@/auth'
import { db } from '@/db'
import { conversations, measures, messages, tokenLedger, users } from '@/db/schema'
import { chatStreamLineSchema, type ApiChatStreamLine } from '@/lib/api-v1/contract'
import { getAppChatFor } from '@/server/core/app-chats'
import { resetDatabase } from '../e2e/support/database'
import { NOT_THE_APPS, seedTokenClients, tokenFor } from './support/app-token'

const OWNER = '6d100000-0000-4000-8000-0000000006d1'
const OTHER = '6d200000-0000-4000-8000-0000000006d2'
const ZONE = 'Europe/Paris'
const GRANT = 1_000
const ASKED = 'Plan my week'
const EVENT = { title: 'Row', date: '2031-03-24', start: '09:00', end: '10:00' }
const PROPOSAL = { ...EVENT, timeZone: ZONE }
const USAGE = {
  inputTokens: { total: 4_000, noCache: 4_000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 900, text: 900, reasoning: 0 },
}
const finish = (unified: string) => ({
  type: 'finish',
  finishReason: { unified, raw: unified },
  usage: USAGE,
})
const START = { type: 'stream-start', warnings: [] }
const say = (text: string) => [
  START,
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: text },
  { type: 'text-end', id: 't' },
  finish('stop'),
]
const call = (toolName: string, input: unknown) => [
  START,
  { type: 'tool-call', toolCallId: 'c1', toolName, input: JSON.stringify(input) },
  finish('tool-calls'),
]
const END = { type: 'end', how: 'done' }

let token = ''
let chatId = ''

type Route = typeof send
interface Sent {
  readonly chat?: string
  readonly as?: string
}
function post(route: Route, body: object, { chat = chatId, as = token }: Sent = {}) {
  return route(
    new Request('https://cybond.test/api/v1/chats/x', {
      method: 'POST',
      headers: { authorization: `Bearer ${as}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ chatId: chat }) },
  )
}
/** The whole reply, each line held to the contract, once its turn has settled. */
async function linesOf(response: Response): Promise<ApiChatStreamLine[]> {
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('application/x-ndjson')
  const text = await response.text()
  await Promise.all(fake.tasks)
  return text
    .trimEnd()
    .split('\n')
    .map((line) => chatStreamLineSchema.parse(JSON.parse(line)))
}
const codeOf = async (response: Response) =>
  ((await response.json()) as { error: { code: string } }).error.code
const rowsOf = async (chat = chatId) =>
  (
    await db
      .select({ role: messages.role, content: messages.content })
      .from(messages)
      .where(eq(messages.conversationId, chat))
      .orderBy(asc(messages.createdAt))
  ).map(({ role, content }) => `${role}: ${String(content)}`)
const chargesOf = async (userId = OWNER) =>
  (await db.select().from(tokenLedger).where(eq(tokenLedger.userId, userId)))
    .map(({ type, amount }) => ({ type, amount }))
    .filter(({ type }) => type !== 'monthly_grant')
async function newChat(userId = OWNER, extra: object = {}): Promise<string> {
  const id = randomUUID()
  await db.insert(conversations).values({ id, userId, ...extra })
  return id
}
const newCard = () => ({ id: randomUUID(), kind: 'add_event', proposal: PROPOSAL })

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values(
    [OWNER, OTHER].map((id, index) => ({
      id,
      name: 'Ann',
      email: `turn-${index}@example.com`,
      timezone: ZONE,
    })),
  )
  await seedTokenClients()
})
beforeEach(async () => {
  fake.plan = []
  fake.calls = []
  fake.tasks = []
  vi.mocked(auth).mockRejectedValue(new Error('no session here'))
  await db.delete(tokenLedger)
  await db
    .insert(tokenLedger)
    .values(
      [OWNER, OTHER].map((userId) => ({ userId, type: 'monthly_grant' as const, amount: GRANT })),
    )
  chatId = await newChat()
  token = (await tokenFor(OWNER)).token
})

describe('POST /chats/{chatId}/messages', () => {
  it('streams the text and the card, and runs, stores and charges as the website does', async () => {
    // A proposal ends the turn, so its words come with it.
    const plan = () => [
      [...say('Shall I add it?').slice(0, -1), ...call('proposeEvent', EVENT).slice(1)],
    ]
    fake.plan = plan()
    const lines = await linesOf(await post(send, { id: randomUUID(), text: ASKED }))

    expect(lines[0]).toEqual({ type: 'waiting' })
    expect(lines.filter(({ type }) => type !== 'waiting')).toEqual([
      { type: 'text', text: 'Shall I add it?' },
      {
        type: 'card',
        card: expect.objectContaining({ kind: 'add_event', title: 'Row', action: 'add' }),
      },
      END,
    ])
    const appCalls = fake.calls
    const webChat = await newChat(OTHER)
    fake.calls = []
    fake.plan = plan()
    vi.mocked(auth).mockResolvedValue({ user: { id: OTHER } } as never)
    const website = await sendOnWebsite(
      new Request('https://cybond.test/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          conversationId: webChat,
          messages: [{ id: randomUUID(), role: 'user', content: ASKED }],
        }),
      }) as never,
    )
    expect(website.status).toBe(200)
    await website.text()
    await Promise.all(fake.tasks)

    const timeless = (value: unknown) => JSON.stringify(value).replace(/\d/g, '0')
    expect(appCalls).toHaveLength(1)
    expect(timeless(appCalls.map(({ prompt }) => prompt))).toBe(
      timeless(fake.calls.map(({ prompt }) => prompt)),
    )
    expect(appCalls[0]?.tools).toEqual(fake.calls[0]?.tools)
    expect(await rowsOf()).toEqual(await rowsOf(webChat))
    expect(await rowsOf()).toHaveLength(2)
    expect(await chargesOf()).toEqual(await chargesOf(OTHER))
    expect(await chargesOf()).toHaveLength(1)
  })

  it('a repeat, in any case of its id, stores, runs and charges nothing', async () => {
    const id = randomUUID()
    fake.plan = [say('Done.')]
    await linesOf(await post(send, { id, text: ASKED }))
    const before = [await rowsOf(), await chargesOf()]

    expect(await codeOf(await post(send, { id: id.toUpperCase(), text: ASKED }))).toBe(
      'already_stored',
    )
    // The stored text is the message, whatever the app read it back as.
    expect(await codeOf(await post(send, { id, text: 'Other words', retry: true }))).toBe(
      'already_answered',
    )
    expect([await rowsOf(), await chargesOf()]).toEqual(before)
    expect(fake.calls).toHaveLength(1)
  })

  it('a reader that leaves: the reply is stored and charged once', async () => {
    const id = randomUUID()
    fake.plan = [say('Done.')]
    const response = await post(send, { id, text: ASKED })
    const reader = response.body!.getReader()
    await reader.read()
    await reader.cancel()
    await Promise.all(fake.tasks)

    expect(await rowsOf()).toEqual([`user: ${ASKED}`, 'assistant: Done.'])
    expect(await chargesOf()).toHaveLength(1)
    expect(await codeOf(await post(send, { id, text: ASKED, retry: true }))).toBe(
      'already_answered',
    )
  })

  it.each<[string, () => Promise<unknown>]>([
    ['confirms', () => post(confirm, { cards: [newCard()] })],
    ['declines', () => post(decline, { card: newCard() }).then(linesOf)],
  ])('answers a cut-off question sent again after the person %s a card', async (_, answer) => {
    const id = randomUUID()
    fake.plan = [[START, { type: 'error', error: new Error('down') }]]
    expect((await linesOf(await post(send, { id, text: ASKED }))).at(-1)).toEqual({
      type: 'end',
      how: 'failed',
    })
    await db.insert(messages).values({ conversationId: chatId, role: 'cut_off', content: '' })
    const charged = (await chargesOf()).length
    await answer()
    expect(await getAppChatFor(OWNER, chatId)).toMatchObject({
      data: { messages: [{ role: 'user', text: ASKED }, { role: 'cut_off' }] },
    })
    expect(await chargesOf()).toHaveLength(charged)

    fake.plan = [say('Here it is.')]
    expect((await linesOf(await post(send, { id, text: ASKED, retry: true }))).at(-1)).toEqual(END)

    const rows = await rowsOf()
    expect(rows.filter((row) => row === `user: ${ASKED}`)).toHaveLength(1)
    expect(rows.at(-1)).toBe('assistant: Here it is.')
    expect(await chargesOf()).toHaveLength(charged + 1)
  })

  it('refuses with no tokens left, storing nothing', async () => {
    await db.delete(tokenLedger)
    expect(await codeOf(await post(send, { id: randomUUID(), text: ASKED }))).toBe('out_of_tokens')
    expect(await rowsOf()).toEqual([])
  })
})

describe('POST /chats/{chatId}/cards/decline', () => {
  it('without a reason only stores the line, once, with no charge', async () => {
    await db.delete(tokenLedger)
    const card = newCard()
    expect(await linesOf(await post(decline, { card }))).toEqual([END])
    const rows = await rowsOf()
    expect(rows).toEqual([expect.stringMatching(/^user: \[DENY\] Row/)])

    const again = { card: { ...card, id: card.id.toUpperCase() } }
    expect(await codeOf(await post(decline, again))).toBe('already_stored')
    expect(await linesOf(await post(decline, { ...again, retry: true }))).toEqual([END])
    expect(await rowsOf()).toEqual(rows)
    expect([fake.calls, await chargesOf()]).toEqual([[], []])
  })

  it('of a measure entry names the measure as it is stored, and nothing is charged', async () => {
    const measureId = randomUUID()
    const measure = { id: measureId, userId: OWNER, name: 'Reading reason: fun', dimension: 'free' }
    await db.insert(measures).values({ ...measure, freeUnit: 'pages' } as const)
    const proposal = { measureId, value: 5, date: '2031-03-24', timeZone: ZONE }
    const card = { id: randomUUID(), kind: 'measure_entry', proposal }
    expect(await linesOf(await post(decline, { card }))).toEqual([END])
    expect(await rowsOf()).toEqual([
      'user: [DENY] Log 5 pages for Reading reason fun on 2031-03-24',
    ])
    expect(fake.calls).toEqual([])
  })

  it('with a reason is answered and charged once', async () => {
    const card = newCard()
    fake.plan = [say('Another day then.')]
    const lines = await linesOf(await post(decline, { card, reason: 'Too early' }))
    expect(lines.slice(-2)).toEqual([{ type: 'text', text: 'Another day then.' }, END])
    expect(await rowsOf()).toEqual([
      expect.stringMatching(/^user: \[DENY\] Row.* reason: Too early$/),
      'assistant: Another day then.',
    ])
    expect(await codeOf(await post(decline, { card, retry: true }))).toBe('already_answered')
    expect(await chargesOf()).toHaveLength(1)
  })

  it('a card that was confirmed is not declined', async () => {
    const card = newCard()
    expect((await post(confirm, { cards: [card] })).status).toBe(200)
    const rows = await rowsOf()
    expect(await codeOf(await post(decline, { card, retry: true }))).toBe('already_stored')
    expect(await rowsOf()).toEqual(rows)
  })
})

describe.each<[string, Route, () => object]>([
  ['messages', send, () => ({ id: randomUUID(), text: ASKED, retry: true })],
  ['decline', decline, () => ({ card: newCard(), reason: 'No', retry: true })],
])('%s: whose chat', (_, route, body) => {
  it('gives one 404 for a chat that is not there for the caller, and stores nothing', async () => {
    const others = await newChat(OTHER)
    const deleted = await newChat(OWNER, { deletedAt: new Date() })
    const answers = await Promise.all(
      [others, deleted, randomUUID(), 'nope'].map((chat) => post(route, body(), { chat })),
    )
    expect(answers.map(({ status }) => status)).toEqual([404, 404, 404, 404])
    expect(new Set(await Promise.all(answers.map((answer) => answer.text()))).size).toBe(1)
    expect([await rowsOf(others), await rowsOf(deleted)]).toEqual([[], []])
    expect(fake.calls).toEqual([])
  })

  it.each(NOT_THE_APPS)('refuses %s', async (_name, kind) => {
    const as = (await tokenFor(OWNER, kind)).token
    expect((await post(route, body(), { as })).status).toBe(401)
    expect(await rowsOf()).toEqual([])
  })
})

it('answers POST alone', () => {
  expect(postIsAllThereIs().status).toBe(405)
})
