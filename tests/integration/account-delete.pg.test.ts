import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Deleting an account on a real Postgres. The proof compares the whole
// database, table by table from its own catalog, before the person existed and
// after they left: nothing that names them stays, no other row changes, and one
// row by a hash stays for the deal they had (deal-limit.pg.test.ts). A table
// added to the schema fails here until support/seed-person.ts fills it, or
// until SHARED_TABLES says why it holds no person's rows.

const holder = vi.hoisted(() => ({ client: undefined as unknown as Stripe }))
const { clearAccountRedis, endStoredGrant } = vi.hoisted(() => ({
  clearAccountRedis: vi.fn(),
  endStoredGrant: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/stripe', () => ({
  get stripe() {
    return holder.client
  },
}))
vi.mock('@/server/account-delete/redis', () => ({ clearAccountRedis }))
// The lock and the request: no test here talks to Redis or Google.
vi.mock('@/server/connections/google-revoke', () => ({ endStoredGrant }))

import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db } from '@/db'
import {
  accounts,
  connections,
  conversations,
  deletedAccountGrants,
  events,
  messages,
  oauthTokens,
  tokenLedger,
  verificationTokens,
} from '@/db/schema'
import { CALENDAR_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import { decryptToken } from '@/lib/token-crypto'
import { deleteAccount } from '@/server/account-delete/delete-account'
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
  deleted_account_grants: 'which deals went to an account now gone, by a hash; it names no person',
  'drizzle.__drizzle_migrations': 'the list of applied migrations',
  oauth_clients: 'an app registers itself here before anyone connects it; it names no person',
  promotions: 'a deal offered to everyone; who was granted it is in promotion_grants',
}

const KEPT_TABLE = 'deleted_account_grants'
/** What the caller passes for the person's email. */
const EMAIL_HASH = 'a'.repeat(64)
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
    endStoredGrant.mockReset().mockResolvedValue('ended')
    await db.execute(sql`DELETE FROM users WHERE id = ${leaving.id}`)
    await db.delete(deletedAccountGrants)
    await db.execute(
      sql`DELETE FROM verification_tokens WHERE lower(identifier) = ${leaving.email.toLowerCase()}`,
    )
  })
  afterEach(restoreFetch)

  it('leaves nothing that names the person, one kept deal, and every other row as it was', async () => {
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
    const ended = endStoredGrant.mock.calls.map(([userId, { providerAccountId, tokens }]) => [
      userId,
      providerAccountId,
      decryptToken(tokens[0]!.token),
    ])
    expect(ended).toEqual([
      [leaving.id, `calendar-${leaving.id}`, `calendar-refresh-${leaving.id}`],
      [leaving.id, `google-${leaving.id}`, `refresh-${leaving.id}`],
    ])
    expect(clearAccountRedis).toHaveBeenCalledWith(
      leaving.id,
      accessTokens.map((row) => row.id),
    )
    const after = await readDatabase()
    expect(mentions(after, identifiers)).toEqual([])
    for (const [name, rows] of after) {
      if (name !== KEPT_TABLE) expect(rows, name).toEqual(without.get(name))
    }
    expect(without.get(KEPT_TABLE)).toEqual([])
    const kept = after.get(KEPT_TABLE)!.map((row) => JSON.parse(row) as Record<string, unknown>)
    expect(kept).toEqual([
      {
        email_hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
        promotion_id: shared.promotionId,
        deleted_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) as string,
      },
    ])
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
    expect(endStoredGrant).not.toHaveBeenCalled()
    expect(await readDatabase()).toEqual(before)
  })

  it.each([
    ['a sign-in', accounts, `google-${leaving.id}`],
    ['its own connection', connections, `calendar-${leaving.id}`],
  ])(
    'asks Google once the rows are gone, and tells of a calendar left there by %s',
    async (_, table, account) => {
      await seedPerson(leaving, shared)
      await db
        .update(accounts)
        .set({ scope: CALENDAR_CONNECT_SCOPE })
        .where(eq(accounts.userId, leaving.id))
      const left: number[] = []
      endStoredGrant.mockImplementation(async (_userId, { providerAccountId }) => {
        if (providerAccountId !== account) return 'ended'
        left.push(await db.$count(table, eq(table.userId, leaving.id)))
        return 'left'
      })
      await expect(deleteAccount(leaving.id, leaving.username!)).resolves.toEqual({
        status: 'deleted',
        notice: expect.stringContaining('To remove it, open') as string,
      })
      expect(left).toEqual([0])
    },
  )

  it('locks the person first, and says when there was no such account', async () => {
    await seedPerson(leaving, shared)
    const sent = recordSql()
    await expect(deleteAccountRows(leaving.id, EMAIL_HASH)).resolves.toBe(true)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatch(/FOR UPDATE$/)
    const before = await readDatabase()
    await expect(deleteAccountRows(leaving.id, EMAIL_HASH)).resolves.toBe(false)
    await expect(deleteAccountRows(randomUUID(), EMAIL_HASH)).resolves.toBe(false)
    expect(await readDatabase()).toEqual(before)
  })

  it('keeps no deal without a hash of the email', async () => {
    const without = await readDatabase()
    await seedPerson(leaving, shared)
    await expect(deleteAccountRows(leaving.id, null)).resolves.toBe(true)
    expect(await readDatabase()).toEqual(without)
  })

  it('writes the same deal once for one email', async () => {
    await seedPerson(leaving, shared)
    await deleteAccountRows(leaving.id, EMAIL_HASH)
    const before = await readDatabase()
    await seedPerson(leaving, shared)
    await expect(deleteAccountRows(leaving.id, EMAIL_HASH)).resolves.toBe(true)
    expect(await readDatabase()).toEqual(before)
  })

  it('removes only the sign-in tokens of that address, whatever their case', async () => {
    await seedPerson(leaving, shared)
    const lookalike = leaving.email.toLowerCase().replace('.', '_')
    await db
      .insert(verificationTokens)
      .values({ identifier: lookalike, token: 'lookalike', expires: new Date() })
    await deleteAccountRows(leaving.id, EMAIL_HASH)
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
