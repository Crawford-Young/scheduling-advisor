import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Deleting an account on a real Postgres. The proof compares the whole
// database, table by table from its own catalog, before the person existed and
// after they left: nothing of theirs stays, and no other row changes. A table
// added to the schema fails here until support/seed-person.ts fills it, or
// until SHARED_TABLES says why it holds no person's rows.

const holder = vi.hoisted(() => ({ client: undefined as unknown as Stripe }))
const { clearAccountRedis, revokeGoogleGrant } = vi.hoisted(() => ({
  clearAccountRedis: vi.fn(),
  revokeGoogleGrant: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/stripe', () => ({
  get stripe() {
    return holder.client
  },
}))
vi.mock('@/server/account-delete/redis', () => ({ clearAccountRedis }))
// The request itself: no test here talks to Google.
vi.mock('@/server/google-revoke', async (original) => ({
  ...(await original<object>()),
  revokeGoogleGrant,
}))

import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db } from '@/db'
import {
  accounts,
  conversations,
  events,
  messages,
  oauthTokens,
  tokenLedger,
  verificationTokens,
} from '@/db/schema'
import { CALENDAR_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import { deleteAccount } from '@/server/account-delete/delete-account'
import { GOOGLE_REVOKE_TIMEOUT_MS } from '@/server/account-delete/google'
import { deleteAccountRows } from '@/server/account-delete/rows'
import { resetDatabase } from '../e2e/support/database'
import { FakeStripe } from '../mocks/fake-stripe'
import { recordSql, restoreFetch } from './support/race'
import {
  seedFriendship,
  seedPerson,
  seedSharedRows,
  type PersonSeed,
  type SharedRows,
} from './support/seed-person'
import {
  addedRows,
  identifyingColumns,
  readDatabase,
  type DatabaseRows,
} from './support/table-rows'

const SHARED_TABLES: Readonly<Record<string, string>> = {
  'drizzle.__drizzle_migrations': 'the list of applied migrations',
  oauth_clients: 'an app registers itself here before anyone connects it; it names no person',
  promotions: 'a deal offered to everyone; who was granted it is in promotion_grants',
}

const FOREIGN_KEY_VIOLATION = '23503'

function person(name: string): PersonSeed {
  return {
    id: randomUUID(),
    // Mixed case, as a provider may send it.
    email: `${name}.Proof@Example.test`,
    username: `${name.toLowerCase()}_proof`,
    stripeCustomerId: `cus_${name.toLowerCase()}`,
  }
}

const leaving = person('Ada')
const friend = person('Ben')
const bystander = person('Cleo')

/** Tables that hold a person's rows in general, but none among `rows`. */
function tablesWithout(all: DatabaseRows, rows: DatabaseRows): string[] {
  return [...all.keys()].filter((name) => !(name in SHARED_TABLES) && !rows.get(name)?.length)
}

/**
 * Everything that names the person or one of their rows: their id, email and
 * username, and each identifying value of `rows` that no `other` row holds.
 */
async function identifiersOf(
  who: PersonSeed,
  rows: DatabaseRows,
  others: DatabaseRows,
): Promise<string[]> {
  const columns = await identifyingColumns()
  const elsewhere = [...others.values()].flat().join('\n').toLowerCase()
  const values = [...rows].flatMap(([name, list]) =>
    list.flatMap((row) => {
      const record = JSON.parse(row) as Record<string, unknown>
      return (columns.get(name) ?? []).map((column) => record[column])
    }),
  )
  const own = values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.toLowerCase())
    .filter((value) => !elsewhere.includes(value))
  const named = [who.id, who.email, who.username ?? who.id].map((value) => value.toLowerCase())
  return [...new Set([...named, ...own])]
}

/** Each place one of `identifiers` still appears, as `table: identifier`. */
function mentions(rows: DatabaseRows, identifiers: readonly string[]): string[] {
  return [...rows].flatMap(([name, list]) => {
    const text = list.join('\n').toLowerCase()
    return identifiers.filter((value) => text.includes(value)).map((value) => `${name}: ${value}`)
  })
}

async function sqlStateOfFailure(write: Promise<unknown>): Promise<unknown> {
  const error: unknown = await write.then(
    () => null,
    (reason: unknown) => reason,
  )
  return (error as { cause?: { code?: unknown } } | null)?.cause?.code
}

let shared: SharedRows
let fake: FakeStripe

/** The person's own customer at Stripe, with a subscription that would renew. */
function subscribe(who: PersonSeed): void {
  const id = who.stripeCustomerId!
  fake.customers.set(id, { id, object: 'customer', email: who.email, metadata: {} })
  fake.addSubscription(id)
}

describe('deleting an account', () => {
  beforeAll(async () => {
    await resetDatabase()
    shared = await seedSharedRows()
    await seedPerson(friend, shared)
    await seedPerson(bystander, shared)
    await seedFriendship(friend.id, bystander.id, 'accepted')
  })
  beforeEach(async () => {
    fake = new FakeStripe()
    holder.client = fake.client
    clearAccountRedis.mockReset()
    revokeGoogleGrant.mockReset().mockResolvedValue(true)
    await db.execute(sql`DELETE FROM users WHERE id = ${leaving.id}`)
    await db.execute(
      sql`DELETE FROM verification_tokens WHERE lower(identifier) = ${leaving.email.toLowerCase()}`,
    )
  })
  afterEach(restoreFetch)

  it('leaves nothing of the person in any table, and every other row as it was', async () => {
    const without = await readDatabase()
    await seedPerson(leaving, shared)
    await seedFriendship(leaving.id, friend.id, 'accepted')
    await seedFriendship(bystander.id, leaving.id, 'pending')
    const joined = await readDatabase()
    const theirs = addedRows(without, joined)

    // The proof covers every table: both people have a row in each.
    expect(tablesWithout(joined, theirs)).toEqual([])
    expect(tablesWithout(without, without)).toEqual([])
    // The shared list names only tables that exist.
    expect(Object.keys(SHARED_TABLES).filter((name) => !joined.has(name))).toEqual([])

    const identifiers = await identifiersOf(leaving, theirs, without)
    expect(mentions(without, identifiers)).toEqual([])
    // Their id alone is in most tables, so the scan does see them beforehand.
    expect(mentions(joined, [leaving.id]).length).toBeGreaterThan(20)

    subscribe(leaving)
    subscribe(friend)
    const accessTokens = await db
      .select({ id: oauthTokens.id })
      .from(oauthTokens)
      .where(and(eq(oauthTokens.userId, leaving.id), eq(oauthTokens.kind, 'access')))
    expect(accessTokens).not.toEqual([])

    await expect(deleteAccount(leaving.id, leaving.username!)).resolves.toEqual({
      status: 'deleted',
    })

    expect(fake.subscriptions.map((s) => s.status)).toEqual(['canceled', 'active'])
    expect(revokeGoogleGrant).toHaveBeenCalledExactlyOnceWith(leaving.id, `refresh-${leaving.id}`, {
      timeoutMs: GOOGLE_REVOKE_TIMEOUT_MS,
    })
    expect(clearAccountRedis).toHaveBeenCalledWith(
      leaving.id,
      accessTokens.map((row) => row.id),
    )
    const after = await readDatabase()
    expect(mentions(after, identifiers)).toEqual([])
    for (const [name, rows] of after) expect(rows, name).toEqual(without.get(name))
  })

  it('changes nothing while the billing cannot be ended or the text does not match', async () => {
    await seedPerson(leaving, shared)
    subscribe(leaving)
    const before = await readDatabase()
    await expect(deleteAccount(leaving.id, friend.username!)).resolves.toEqual({
      status: 'mismatch',
    })
    fake.before = () => {
      throw new Error('socket hang up')
    }
    await expect(deleteAccount(leaving.id, leaving.username!)).resolves.toEqual({
      status: 'billing_failed',
      ended: 'none',
    })
    expect(revokeGoogleGrant).not.toHaveBeenCalled()
    expect(await readDatabase()).toEqual(before)
  })

  it.each([
    ['throws', () => revokeGoogleGrant.mockRejectedValue(new Error('unexpected'))],
    ['is refused', () => revokeGoogleGrant.mockResolvedValue(false)],
  ])('asks Google once the person is gone, and stays deleted when that %s', async (_, fail) => {
    await seedPerson(leaving, shared)
    await db
      .update(accounts)
      .set({ scope: CALENDAR_CONNECT_SCOPE })
      .where(eq(accounts.userId, leaving.id))
    fail()
    const left: number[] = []
    const refuse = revokeGoogleGrant.getMockImplementation()!
    revokeGoogleGrant.mockImplementation(async () => {
      left.push(await db.$count(accounts, eq(accounts.userId, leaving.id)))
      return refuse() as unknown
    })
    await expect(deleteAccount(leaving.id, leaving.username!)).resolves.toEqual({
      status: 'deleted',
      notice: expect.stringContaining('To remove it at Google too') as string,
    })
    expect(left).toEqual([0])
  })

  it('is one statement, and says when there was no such account', async () => {
    await seedPerson(leaving, shared)
    const sent = recordSql()
    await expect(deleteAccountRows(leaving.id)).resolves.toBe(true)
    expect(sent).toHaveLength(1)
    const before = await readDatabase()
    await expect(deleteAccountRows(leaving.id)).resolves.toBe(false)
    await expect(deleteAccountRows(randomUUID())).resolves.toBe(false)
    expect(await readDatabase()).toEqual(before)
  })

  it('removes only the sign-in tokens of that address, whatever their case', async () => {
    await seedPerson(leaving, shared)
    const lookalike = leaving.email.toLowerCase().replace('.', '_')
    await db
      .insert(verificationTokens)
      .values({ identifier: lookalike, token: 'lookalike', expires: new Date() })
    await deleteAccountRows(leaving.id)
    const left = await db.select().from(verificationTokens)
    expect(left.map((row) => row.identifier).sort()).toEqual(
      [friend.email.toUpperCase(), bystander.email.toUpperCase(), lookalike].sort(),
    )
    await db.execute(sql`DELETE FROM verification_tokens WHERE identifier = ${lookalike}`)
  })

  it('refuses a write that was still running for the person, so nothing comes back', async () => {
    await seedPerson(leaving, shared)
    const [chat] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(sql`${conversations.userId} = ${leaving.id}`)
    await deleteAccount(leaving.id, leaving.username!)
    const before = await readDatabase()

    const late = [
      db.insert(messages).values({ conversationId: chat!.id, role: 'assistant', content: 'Late' }),
      db.insert(tokenLedger).values({ userId: leaving.id, type: 'usage', amount: -1 }),
      db.insert(events).values({ userId: leaving.id, title: 'Late import' }),
    ]
    for (const write of late) {
      expect(await sqlStateOfFailure(write)).toBe(FOREIGN_KEY_VIOLATION)
    }
    expect(await readDatabase()).toEqual(before)
  })
})
