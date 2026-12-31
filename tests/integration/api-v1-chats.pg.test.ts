import { beforeAll, describe, expect, it, vi } from 'vitest'

// The chat list, start and read of the phone app's API on a real Postgres
// (docs/agents/api-v1.md): whose chats each answers, and what an id does.

const inFlight = vi.hoisted(() => vi.fn<() => Promise<string | null>>())
vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: vi.fn(),
}))
vi.mock('@/server/chat-turn-lock', () => ({ getChatTurnInFlight: inFlight }))
vi.mock('@/lib/redis', async (importOriginal) => {
  const open = {
    limit: () => Promise.resolve({ success: true }),
    getRemaining: () => Promise.resolve({ remaining: 1 }),
  }
  return {
    ...(await importOriginal<typeof import('@/lib/redis')>()),
    apiIpRatelimit: open,
    apiBearerRatelimit: open,
    apiReadRatelimit: open,
    apiWriteRatelimit: open,
  }
})

import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { conversations, messages, users } from '@/db/schema'
import { GET as getChat } from '@/app/api/v1/chats/[chatId]/route'
import { GET as getChats, POST as postChat } from '@/app/api/v1/chats/route'
import { SESSION_LINK_ROLE } from '@/lib/chat/session-link'
import { resetDatabase } from '../e2e/support/database'
import { NOT_THE_APPS, seedTokenClients, tokenFor } from './support/app-token'

const OWNER = '6cc00000-0000-4000-8000-000000000001'
const OTHER = '6cc00000-0000-4000-8000-000000000002'
const MS_PER_DAY = 86_400_000
const FIRST_USED = Date.parse('2027-05-10T08:00:00.000Z')
let token: string

type Seed = Partial<typeof conversations.$inferInsert>

/** A chat of `userId` with these messages, a second apart. */
async function chatOf(
  userId: string,
  lines: readonly (readonly [string, string])[],
  values: Seed = {},
): Promise<string> {
  const [row] = await db
    .insert(conversations)
    .values({
      userId,
      type: 'general',
      expiresAt: new Date(Date.now() + MS_PER_DAY),
      ...values,
    })
    .returning({ id: conversations.id })
  for (const [at, [role, content]] of lines.entries()) {
    await db.insert(messages).values({
      conversationId: row!.id,
      role: role as (typeof messages.$inferInsert)['role'],
      content,
      createdAt: new Date(FIRST_USED + at * 1_000),
    })
  }
  return row!.id
}

function request(path: string, bearer: string, body?: unknown): Request {
  return new Request(`http://localhost/api/v1${path}`, {
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  })
}
function read(chatId: string, bearer = token): Promise<Response> {
  return getChat(request(`/chats/${chatId}`, bearer), { params: Promise.resolve({ chatId }) })
}
function create(id: string, bearer = token): Promise<Response> {
  return postChat(request('/chats', bearer, { id }))
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-chats-owner@example.test', name: 'Owner' },
    { id: OTHER, email: 'pg-chats-other@example.test', name: 'Other' },
  ])
  await seedTokenClients()
  token = (await tokenFor(OWNER)).token
  inFlight.mockResolvedValue(null)
})

describe('GET /chats', () => {
  it('lists the caller’s own used, live chats, last used first', async () => {
    const said = [['user', 'Hello']] as const
    const older = await chatOf(OWNER, said, { updatedAt: new Date(FIRST_USED) })
    const newer = await chatOf(OWNER, said, { updatedAt: new Date(FIRST_USED + 1), title: 'Runs' })
    await chatOf(OWNER, [])
    await chatOf(OWNER, said, { deletedAt: new Date() })
    await chatOf(OWNER, said, { expiresAt: new Date(Date.now() - MS_PER_DAY) })
    await chatOf(OTHER, said)

    expect(await (await getChats(request('/chats', token))).json()).toEqual({
      chats: [
        { id: newer, title: 'Runs', updatedAt: '2027-05-10T08:00:00.001Z' },
        { id: older, title: null, updatedAt: '2027-05-10T08:00:00.000Z' },
      ],
    })
  })
})

describe('POST /chats', () => {
  it('makes one chat of repeats, also at once', async () => {
    const id = randomUUID()
    const answers = await Promise.all([create(id), create(id)])
    answers.push(await create(id))

    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200])
    const [first, ...rest] = await Promise.all(answers.map((answer) => answer.json()))
    expect(first).toMatchObject({ chat: { id, title: null } })
    expect(rest).toEqual([first, first])
    const rows = await db.select().from(conversations).where(eq(conversations.id, id))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ userId: OWNER, type: 'general' })
  })

  it('answers not_saved alike for another person’s id and an own deleted chat’s', async () => {
    const theirs = await chatOf(OTHER, [], { title: 'Theirs' })
    const deleted = await chatOf(OWNER, [], { deletedAt: new Date() })
    const [a, b] = [await create(theirs), await create(deleted)]

    expect([a.status, b.status]).toEqual([409, 409])
    const body = await a.json()
    expect(body).toMatchObject({ error: { code: 'not_saved' } })
    expect(await b.json()).toEqual(body)
    const [row] = await db.select().from(conversations).where(eq(conversations.id, theirs))
    expect(row).toMatchObject({ userId: OTHER, title: 'Theirs' })
  })
})

describe('GET /chats/{chatId}', () => {
  it('answers the messages, and a pending reply only while this chat’s turn runs', async () => {
    const id = await chatOf(OWNER, [
      ['user', 'Hello'],
      ['assistant', 'Hi.'],
      ['user', 'And Monday?'],
    ])
    inFlight.mockResolvedValueOnce(id).mockResolvedValueOnce(id)
    expect(await (await read(id.toUpperCase())).json()).toMatchObject({ id, replyPending: true })
    expect(await (await read(id)).json()).toMatchObject({
      canSend: true,
      replyPending: true,
      messages: [
        { role: 'user', text: 'Hello' },
        { role: 'assistant', text: 'Hi.' },
        { role: 'user', text: 'And Monday?' },
      ],
    })
  })

  it('opens a chat past its expiry, which the list leaves out, as the website does', async () => {
    const id = await chatOf(OWNER, [['user', 'Hello']], {
      expiresAt: new Date(Date.now() - MS_PER_DAY),
    })
    const listed = await (await getChats(request('/chats', token))).json()
    expect(JSON.stringify(listed)).not.toContain(id)
    expect(await (await read(id)).json()).toMatchObject({
      id,
      canSend: true,
      messages: [{ role: 'user', text: 'Hello' }],
    })
  })

  it('opens the walk-through of a session to read only', async () => {
    const id = await chatOf(OWNER, [
      [SESSION_LINK_ROLE, randomUUID()],
      ['assistant', 'First set.'],
    ])
    expect(await (await read(id)).json()).toMatchObject({
      canSend: false,
      messages: [{ role: 'assistant', text: 'First set.' }],
    })
  })

  it('answers one same 404 for foreign, deleted, missing and malformed', async () => {
    const said = [['user', 'Hello']] as const
    const ids = [
      randomUUID(),
      await chatOf(OTHER, said),
      await chatOf(OWNER, said, { deletedAt: new Date() }),
      'not-an-id',
    ]
    const answers = await Promise.all(ids.map((id) => read(id)))
    const seen = await Promise.all(
      answers.map(async (a) => [a.status, await a.text(), [...a.headers]]),
    )
    expect(seen[0]?.[0]).toBe(404)
    for (const one of seen) expect(one).toEqual(seen[0])
  })
})

it.each(NOT_THE_APPS)('refuses %s on all three', async (_name, kind) => {
  const other = (await tokenFor(OWNER, kind)).token
  const id = randomUUID()
  const answers = [
    await getChats(request('/chats', other)),
    await create(id, other),
    await read(id, other),
  ]
  expect(answers.map(({ status }) => status)).toEqual([401, 401, 401])
  expect(await db.select().from(conversations).where(eq(conversations.id, id))).toEqual([])
})
