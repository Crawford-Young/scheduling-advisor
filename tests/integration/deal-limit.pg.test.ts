import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { eq, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// One signup deal per sign-in email, and a deal's limit that counts every grant
// given, on a real Postgres: what stays when an account goes, what a claim makes
// of it, how both race a redeem, when it is cleaned up, and what the owner's
// script says of such a deal.

const holder = vi.hoisted(() => ({ client: undefined as unknown as Stripe }))
const reportError = vi.hoisted(() => vi.fn())
vi.mock('server-only', () => ({}))
vi.mock('@/lib/stripe', () => ({
  get stripe() {
    return holder.client
  },
}))
vi.mock('@/lib/report-error', () => ({ reportError }))
vi.mock('@/server/account-delete/redis', () => ({ clearAccountRedis: vi.fn() }))

import { db } from '@/db'
import { deletedAccountGrants, promotionGrants, promotions, tokenLedger, users } from '@/db/schema'
import { deleteAccount } from '@/server/account-delete/delete-account'
import * as deals from '@/server/promotions'
import { resetDatabase } from '../e2e/support/database'
import { FakeStripe } from '../mocks/fake-stripe'
import { holdAfter, justBefore, restoreFetch } from './support/race'

type DealInsert = (typeof promotions)['$inferInsert']

const DAY_MS = 86_400_000
const HASH = /^[0-9a-f]{64}$/
const EMAIL = 'ada@example.test'

const daysFromNow = (days: number): Date => new Date(Date.now() + days * DAY_MS)

async function addDeal(values: Partial<DealInsert> = {}): Promise<string> {
  const [row] = await db
    .insert(promotions)
    .values({
      kind: values.code == null ? 'signup' : 'code',
      label: 'Launch week',
      tokens: 50,
      startsAt: daysFromNow(-1),
      endsAt: daysFromNow(1),
      ...values,
    })
    .returning({ id: promotions.id })
  return row!.id
}

async function addAccount(email = EMAIL): Promise<string> {
  const id = randomUUID()
  await db.insert(users).values({ id, email })
  return id
}

/** A new account, as sign-up makes it: the row, then every signup deal. */
async function signUp(email = EMAIL): Promise<string> {
  const id = await addAccount(email)
  await deals.grantSignupPromotions(id)
  return id
}

/** The person's own request, start to end. */
async function leave(userId: string): Promise<void> {
  await expect(deleteAccount(userId, 'delete')).resolves.toEqual({ status: 'deleted' })
}

/** The deals an account holds, each with its credit. */
async function dealsOf(userId: string): Promise<string[]> {
  const rows = await db
    .select({ id: promotionGrants.promotionId })
    .from(promotionGrants)
    .innerJoin(tokenLedger, eq(tokenLedger.id, promotionGrants.ledgerEntryId))
    .where(eq(promotionGrants.userId, userId))
  return rows.map((row) => row.id).sort()
}

const keptDeals = async (): Promise<string[]> =>
  (await db.select().from(deletedAccountGrants)).map((row) => row.promotionId).sort()

interface ScriptRun {
  readonly status: number | null
  readonly out: string
  readonly err: string
}

/** Runs the owner's script on this database, its requests sent on to the shim. */
function runScript(...args: string[]): ScriptRun {
  const preload = new URL('../e2e/support/neon-fetch-redirect.mjs', import.meta.url).href
  const script = fileURLToPath(new URL('../../scripts/db/promotions.mjs', import.meta.url))
  const { PATH, DATABASE_URL, E2E_NEON_ENDPOINT, E2E_NEON_SHIM_URL } = process.env
  const result = spawnSync(process.execPath, ['--import', preload, script, ...args], {
    encoding: 'utf8',
    env: { PATH, DATABASE_URL, E2E_NEON_ENDPOINT, E2E_NEON_SHIM_URL, NODE_ENV: 'test' },
  })
  return { status: result.status, out: result.stdout, err: result.stderr }
}

beforeAll(resetDatabase)
beforeEach(async () => {
  holder.client = new FakeStripe().client
  reportError.mockReset()
  await db.delete(users)
  await db.delete(deletedAccountGrants)
  await db.delete(promotions)
})
afterEach(restoreFetch)

describe('what stays when an account is deleted', () => {
  it('is a hash, the deal and the day, for each deal it was credited with', async () => {
    const signup = await addDeal()
    const code = await addDeal({ code: 'LAUNCH-2027' })
    const ada = await signUp()
    await expect(deals.redeemPromotionCode(ada, 'launch-2027')).resolves.toBe('granted')
    await leave(ada)

    const rows = await db.select().from(deletedAccountGrants)
    expect(rows.map((row) => row.promotionId).sort()).toEqual([signup, code].sort())
    const { rows: today } = await db.execute(sql`SELECT (now() AT TIME ZONE 'UTC')::date::text d`)
    for (const row of rows) {
      expect(row).toEqual({
        emailHash: expect.stringMatching(HASH) as string,
        promotionId: row.promotionId,
        deletedOn: today[0]!.d,
      })
    }
    expect(new Set(rows.map((row) => row.emailHash)).size).toBe(1)
    await expect(db.$count(promotionGrants)).resolves.toBe(0)
    await expect(db.$count(tokenLedger)).resolves.toBe(0)
  })

  it('is nothing for an account without a deal, or with a grant not yet credited', async () => {
    const deal = await addDeal()
    const ben = await addAccount('ben@example.test')
    await db
      .insert(promotionGrants)
      .values({ userId: ben, promotionId: deal, ledgerEntryId: randomUUID() })
    await leave(ben)
    await leave(await addAccount())
    await expect(keptDeals()).resolves.toEqual([])
  })

  it('takes a second deletion of the same email after another code', async () => {
    const signup = await addDeal()
    const code = await addDeal({ code: 'LAUNCH-2027' })
    await leave(await signUp())
    const again = await signUp()
    await expect(deals.redeemPromotionCode(again, 'LAUNCH-2027')).resolves.toBe('granted')
    await leave(again)
    await expect(keptDeals()).resolves.toEqual([signup, code].sort())
  })
})

describe('one signup deal per sign-in email', () => {
  it('gives an email that had a signup deal neither the same nor a later one', async () => {
    const first = await addDeal()
    const ada = await signUp()
    await expect(dealsOf(ada)).resolves.toEqual([first])
    await leave(ada)
    const later = await addDeal({ label: 'Spring' })

    const again = await signUp()
    await expect(dealsOf(again)).resolves.toEqual([])
    await expect(deals.getGrantedSignupDeal(again)).resolves.toBeNull()
    const ben = await signUp('ben@example.test')
    await expect(dealsOf(ben)).resolves.toEqual([first, later].sort())
    expect(reportError).not.toHaveBeenCalled()

    // The next sign-in has nothing to finish.
    await deals.healPromotionGrants(again)
    await expect(db.$count(tokenLedger, eq(tokenLedger.userId, again))).resolves.toBe(0)
  })

  it('refuses the same code again, and takes another one', async () => {
    await addDeal({ code: 'LAUNCH-2027' })
    const other = await addDeal({ code: 'SPRING-2027' })
    const ada = await signUp()
    await expect(deals.redeemPromotionCode(ada, 'LAUNCH-2027')).resolves.toBe('granted')
    await leave(ada)

    const again = await signUp()
    await expect(deals.redeemPromotionCode(again, 'LAUNCH-2027')).resolves.toBe('not_available')
    await expect(deals.redeemPromotionCode(again, 'no-such-code')).resolves.toBe('not_available')
    await expect(deals.redeemPromotionCode(again, 'SPRING-2027')).resolves.toBe('granted')
    await expect(dealsOf(again)).resolves.toEqual([other])
  })

  it('gives the signup deal to an email that only ever used a code', async () => {
    await addDeal({ code: 'LAUNCH-2027' })
    const ada = await signUp()
    await deals.redeemPromotionCode(ada, 'LAUNCH-2027')
    await leave(ada)
    const signup = await addDeal()
    await expect(dealsOf(await signUp())).resolves.toEqual([signup])
  })

  it('reads two spellings of one Gmail address as one', async () => {
    await addDeal()
    await leave(await signUp('ada.lovelace@gmail.com'))
    await expect(dealsOf(await signUp('AdaLovelace+new@googlemail.com'))).resolves.toEqual([])
  })
})

describe('the limit counts every grant given', () => {
  it('holds after deletions', async () => {
    const deal = await addDeal({ maxGrants: 2 })
    await leave(await signUp())
    await expect(deals.getActiveSignupDeal()).resolves.toEqual({ label: 'Launch week', tokens: 50 })
    const ben = await signUp('ben@example.test')
    await expect(dealsOf(ben)).resolves.toEqual([deal])

    await expect(deals.getActiveSignupDeal()).resolves.toBeNull()
    await expect(dealsOf(await signUp('cleo@example.test'))).resolves.toEqual([])
    // Ben took the last one: his own line stays.
    await expect(deals.getGrantedSignupDeal(ben)).resolves.toEqual({
      label: 'Launch week',
      tokens: 50,
    })
  })

  it('is checked again once a claim is in', async () => {
    const deal = await addDeal({ maxGrants: 1 })
    await leave(await signUp())
    // Claimed before the limit was reached, credited after.
    const ben = await addAccount('ben@example.test')
    await db
      .insert(promotionGrants)
      .values({ userId: ben, promotionId: deal, ledgerEntryId: randomUUID() })
    await deals.healPromotionGrants(ben)
    await expect(db.$count(promotionGrants)).resolves.toBe(0)
    await expect(db.$count(tokenLedger)).resolves.toBe(0)
  })
})

describe('a redeem racing the deletion', () => {
  const CODE = 'LAUNCH-2027'

  it('keeps the deal when the credit landed just before the rows go', async () => {
    const deal = await addDeal({ code: CODE })
    const ada = await signUp()
    const raced = justBefore('SELECT id FROM users', () => deals.redeemPromotionCode(ada, CODE))
    await leave(ada)
    expect(raced()).toBe(true)
    await expect(keptDeals()).resolves.toEqual([deal])
  })

  it('waits for a credit still being written, and keeps the deal', async () => {
    const deal = await addDeal({ code: CODE })
    const ada = await signUp()
    const credit = 'insert into "token_ledger"'
    const held = holdAfter(credit, (statement) => statement.startsWith(credit))
    const redeem = deals.redeemPromotionCode(ada, CODE)
    await vi.waitFor(() => expect(held.sent()).toBe(true))
    await Promise.all([leave(ada), expect(redeem).resolves.toBe('granted')])
    await expect(keptDeals()).resolves.toEqual([deal])
    expect(held.refused).toEqual([])
  })

  it('gives nothing to a redeem that reaches an account being deleted', async () => {
    await addDeal({ code: CODE })
    const ada = await signUp()
    const lock = 'SELECT id FROM users'
    const held = holdAfter(lock, (statement) => statement.startsWith(lock))
    const gone = leave(ada)
    await vi.waitFor(() => expect(held.sent()).toBe(true))
    await expect(deals.redeemPromotionCode(ada, CODE)).resolves.toBe('failed')
    await gone
    await expect(keptDeals()).resolves.toEqual([])
    await expect(db.$count(promotionGrants)).resolves.toBe(0)
    await expect(db.$count(tokenLedger)).resolves.toBe(0)
  })
})

describe('the daily clean-up', () => {
  const HASHES = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(64))
  /** A UTC day counted back from today, as the clean-up counts it. */
  const back = (interval: string) =>
    sql<string>`((now() AT TIME ZONE 'UTC')::date - ${interval}::interval)::date`

  it('deletes a row after 12 months, or when its deal ends if that is later', async () => {
    const { sweepKeptGrants } = await import('@/server/cron/kept-grants')
    const ended = await addDeal({ startsAt: daysFromNow(-500), endsAt: daysFromNow(-1) })
    const running = await addDeal({ startsAt: daysFromNow(-500) })
    await db.insert(deletedAccountGrants).values([
      { emailHash: HASHES[0]!, promotionId: ended, deletedOn: back('12 months 1 day') },
      { emailHash: HASHES[1]!, promotionId: ended, deletedOn: back('12 months') },
      { emailHash: HASHES[2]!, promotionId: ended, deletedOn: back('0 days') },
      { emailHash: HASHES[3]!, promotionId: running, deletedOn: back('13 months') },
    ])

    await expect(sweepKeptGrants()).resolves.toBe(1)
    const left = await db.select().from(deletedAccountGrants)
    expect(left.map((row) => row.emailHash).sort()).toEqual(HASHES.slice(1))

    await db
      .update(promotions)
      .set({ endsAt: sql`now()` })
      .where(eq(promotions.id, running))
    await expect(sweepKeptGrants()).resolves.toBe(1)
    await expect(sweepKeptGrants()).resolves.toBe(0)
    await expect(keptDeals()).resolves.toEqual([ended, ended])
  })
})

describe('scripts/db/promotions.mjs on a deal with deleted accounts', () => {
  it('counts them in list and end, and end keeps the deal and its rows', async () => {
    const deal = await addDeal({ maxGrants: 2 })
    await leave(await signUp())
    const ben = await signUp('ben@example.test')

    const listed = runScript('list')
    expect(listed).toMatchObject({ status: 0, err: '' })
    expect(listed.out).toContain(`${deal}  full`)
    expect(listed.out).toContain('grants 2 of 2')

    const ended = runScript('end', deal, '--apply')
    expect(ended).toMatchObject({ status: 0, err: '' })
    expect(ended.out).toContain('grants 2 of 2')

    const [row] = await db.select().from(promotions).where(eq(promotions.id, deal))
    expect(row!.endsAt.getTime()).toBeLessThanOrEqual(Date.now())
    await expect(keptDeals()).resolves.toEqual([deal])
    await expect(dealsOf(ben)).resolves.toEqual([deal])
  })
})
