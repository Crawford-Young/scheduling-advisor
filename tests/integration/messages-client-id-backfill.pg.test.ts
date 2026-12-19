import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Migration 0056's backfill (#878): a user row stored before it kept the
// client's own turn id as its primary key (#885), so the migration copies that
// id into `client_message_id` before the unique index is built. A stale tab's
// resend of such a turn then meets the index and stores (and charges) nothing,
// as the primary key refused it before. Reply rows keep NULL. The schema is
// taken back to before 0056 here (its column and index dropped), the legacy
// rows are written as the old code wrote them, and the migration's own
// statements are then sent as the neon-http migrator sends them.

vi.mock('server-only', () => ({}))
// getConversationMessages' own module reads auth() for its list; never called here.
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { randomUUID } from 'node:crypto'
import { asc, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { conversations, messages, users } from '@/db/schema'
import { storeUserTurn } from '@/server/queries/chat-turns'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/gear-backfill'

const STATEMENTS = migrationStatements('0056_messages_client_message_id')

const OWNER = '4c000000-0000-4000-8000-00000000004c'
const CONVERSATION = '4c000000-0000-4000-8000-0000000000c1'
const LEGACY_TURN = '4c000000-0000-4000-8000-0000000000a1'
const LEGACY_REPLY = '4c000000-0000-4000-8000-0000000000a2'
const TEXT = 'Plan my week'

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'client-id-backfill@example.com' })
  await db.insert(conversations).values({ id: CONVERSATION, userId: OWNER })
  // Back to before 0056: the column and its index are gone.
  await db.execute(sql.raw('DROP INDEX "messages_conversation_client_message_id_idx"'))
  await db.execute(sql.raw('ALTER TABLE "messages" DROP COLUMN "client_message_id"'))
  // As the #885 code stored a turn and its reply: the turn under its client id.
  await db.execute(sql`
    INSERT INTO "messages" ("id", "conversation_id", "role", "content", "created_at") VALUES
      (${LEGACY_TURN}, ${CONVERSATION}, 'user', ${JSON.stringify(TEXT)}, '2026-12-01T09:00:00Z'),
      (${LEGACY_REPLY}, ${CONVERSATION}, 'assistant', '"Saturday works."', '2026-12-01T09:00:01Z')
  `)
  await runStatements(STATEMENTS)
})

afterAll(async () => {
  await db.delete(conversations).where(eq(conversations.id, CONVERSATION))
})

it('copies a stored user turn id into client_message_id; a reply keeps NULL', async () => {
  const rows = await db
    .select({ id: messages.id, clientMessageId: messages.clientMessageId })
    .from(messages)
    .where(eq(messages.conversationId, CONVERSATION))
    .orderBy(asc(messages.createdAt))
  expect(rows).toEqual([
    { id: LEGACY_TURN, clientMessageId: LEGACY_TURN },
    { id: LEGACY_REPLY, clientMessageId: null },
  ])
})

it('a resend of a turn stored before 0056 stores nothing', async () => {
  expect(await storeUserTurn(CONVERSATION, TEXT, LEGACY_TURN)).toBe(false)
  expect(await storeUserTurn(CONVERSATION, TEXT, randomUUID())).toBe(true)
  const turns = await db
    .select({ id: messages.id })
    .from(messages)
    .where(eq(messages.conversationId, CONVERSATION))
  expect(turns).toHaveLength(3)
})
