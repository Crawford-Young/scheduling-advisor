import { eq } from 'drizzle-orm'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// Chats that were opened and never used (#1167): search leaves them out, and
// "New conversation" keeps the model of one first used in another tab meanwhile.

const session = vi.hoisted(() => ({ user: { id: '5b000000-0000-4000-8000-00000000005b' } }))

vi.mock('server-only', () => ({}))
vi.mock('@/auth', () => ({ auth: vi.fn(async () => session) }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn(async () => 'ok') }))

import { db } from '@/db'
import { conversations, messages, users } from '@/db/schema'
import { openNewConversation } from '@/server/actions/conversations'
import { globalSearch } from '@/server/actions/search'
import { resetDatabase } from '../e2e/support/database'
import { justBefore } from './support/race'

const userId = session.user.id
const DAY_MS = 24 * 60 * 60 * 1000
const send = globalThis.fetch

async function chat(type: 'general' | 'check_in', title: string | null): Promise<string> {
  const [row] = await db
    .insert(conversations)
    .values({ userId, type, title, expiresAt: new Date(Date.now() + DAY_MS) })
    .returning({ id: conversations.id })
  return row!.id
}

const write = (conversationId: string): Promise<unknown> =>
  db.insert(messages).values({ conversationId, role: 'user', content: 'hello' })

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: userId, email: 'unused@example.com' })
})
afterEach(async () => {
  globalThis.fetch = send
  await db.delete(conversations)
})

describe('global search over chats', () => {
  it('leaves out a chat nobody wrote in, though it has a title', async () => {
    await chat('check_in', 'Monday daily check-in')
    const used = await chat('check_in', 'Tuesday daily check-in')
    await write(used)
    const found = await globalSearch({ query: 'check-in' })
    expect('data' in found && found.data.reflections.map(({ id }) => id)).toEqual([used])
  })
})

describe('openNewConversation as another tab first uses the empty chat', () => {
  it('leaves that chat its model and opens another', async () => {
    const empty = await chat('general', null)
    const ran = justBefore('update "conversations"', async () => {
      await write(empty)
      await db.update(conversations).set({ model: 'opus' }).where(eq(conversations.id, empty))
    })
    const { id } = await openNewConversation()
    expect(ran()).toBe(true)
    const [kept] = await db.select().from(conversations).where(eq(conversations.id, empty))
    expect(kept!.model).toBe('opus')
    expect(id).not.toBe(empty)
  })
})
