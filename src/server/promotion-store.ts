import { and, asc, count, eq, gt, isNull, lte, notExists, or, sql } from 'drizzle-orm'
import { db } from '@/db'
import { promotionGrants, promotions, tokenLedger } from '@/db/schema'
import type { SignupDeal } from '@/lib/signup-deal'

// A plain module (never 'use server'): the SQL behind the promotion service
// (`@/server/promotions`). neon-http has no transactions, so every method is
// ONE statement and atomic on its own; the service orders them so that no
// interleaving of concurrent callers can over-grant or double-credit.

/** Whether a user's grant has its ledger credit yet. */
export type GrantState = 'credited' | 'uncredited'

export interface PromotionStore {
  /**
   * Inserts the user's grant, carrying the id its credit will be written
   * with, if the promotion exists, is inside its window and was under its cap
   * as this statement saw it. False when nothing was inserted (already
   * granted, unknown, outside its window, or full).
   */
  claim(userId: string, promotionId: string, ledgerEntryId: string): Promise<boolean>
  /** True while the promotion's grant count, every unreleased claim included, is within its cap. */
  withinCap(promotionId: string): Promise<boolean>
  /** Deletes the user's grant, unless it already has its credit. */
  release(userId: string, promotionId: string): Promise<void>
  /** Writes the grant's credit under its pre-chosen ledger id; a no-op once it exists. */
  credit(userId: string, promotionId: string): Promise<void>
  /** The user's grant of this promotion, or null when there is none. */
  grantState(userId: string, promotionId: string): Promise<GrantState | null>
  /** The promotions this user holds a grant of with no credit yet. */
  uncreditedPromotionIds(userId: string): Promise<string[]>
  /** Signup promotions inside their window now. */
  activeSignupPromotionIds(): Promise<string[]>
  /** The code promotion whose code matches case-insensitively, active or not. */
  findCodePromotionId(code: string): Promise<string | null>
  /** The soonest-ending signup promotion inside its window and under its cap, or null. */
  activeSignupDeal(): Promise<SignupDeal | null>
}

const NOW = sql`now()`
const isActive = and(lte(promotions.startsAt, NOW), gt(promotions.endsAt, NOW))

function grantKey(userId: string, promotionId: string) {
  return and(eq(promotionGrants.userId, userId), eq(promotionGrants.promotionId, promotionId))
}

function grantCount() {
  return db
    .select({ n: count() })
    .from(promotionGrants)
    .where(eq(promotionGrants.promotionId, promotions.id))
}

export const dbPromotionStore: PromotionStore = {
  async claim(userId, promotionId, ledgerEntryId) {
    // The cap condition here only saves a doomed insert: concurrent claims
    // read the same snapshot and can all pass it. `withinCap`, run after the
    // insert committed, is the check that holds (docs/agents/promotions.md).
    const rows = await db
      .insert(promotionGrants)
      .select((qb) =>
        qb
          .select({
            userId: sql<string>`${userId}`.as('user_id'),
            promotionId: promotions.id,
            grantedAt: sql<Date>`now()`.as('granted_at'),
            ledgerEntryId: sql<string>`${ledgerEntryId}::uuid`.as('ledger_entry_id'),
          })
          .from(promotions)
          .where(
            and(
              eq(promotions.id, promotionId),
              isActive,
              or(isNull(promotions.maxGrants), sql`(${grantCount()}) < ${promotions.maxGrants}`),
            ),
          ),
      )
      .onConflictDoNothing()
      .returning({ ledgerEntryId: promotionGrants.ledgerEntryId })
    return rows.length > 0
  },

  async withinCap(promotionId) {
    const [row] = await db
      .select({
        ok: sql<boolean>`${promotions.maxGrants} IS NULL OR (${grantCount()}) <= ${promotions.maxGrants}`,
      })
      .from(promotions)
      .where(eq(promotions.id, promotionId))
    return row?.ok === true
  },

  async release(userId, promotionId) {
    await db
      .delete(promotionGrants)
      .where(
        and(
          grantKey(userId, promotionId),
          notExists(
            db
              .select({ id: tokenLedger.id })
              .from(tokenLedger)
              .where(eq(tokenLedger.id, promotionGrants.ledgerEntryId)),
          ),
        ),
      )
  },

  async credit(userId, promotionId) {
    // The normal ledger credit (balances sum token_ledger unchanged), written
    // with the grant's pre-chosen id so a retry can never credit twice, and
    // only while the grant row still exists.
    await db
      .insert(tokenLedger)
      .select((qb) =>
        qb
          .select({
            id: promotionGrants.ledgerEntryId,
            userId: promotionGrants.userId,
            type: sql<'promotion'>`'promotion'`.as('type'),
            amount: promotions.tokens,
            createdAt: sql<Date>`now()`.as('created_at'),
          })
          .from(promotionGrants)
          .innerJoin(promotions, eq(promotions.id, promotionGrants.promotionId))
          .where(grantKey(userId, promotionId)),
      )
      .onConflictDoNothing({ target: tokenLedger.id })
  },

  async grantState(userId, promotionId) {
    const [row] = await db
      .select({ creditId: tokenLedger.id })
      .from(promotionGrants)
      .leftJoin(tokenLedger, eq(tokenLedger.id, promotionGrants.ledgerEntryId))
      .where(grantKey(userId, promotionId))
      .limit(1)
    if (!row) return null
    return row.creditId === null ? 'uncredited' : 'credited'
  },

  async uncreditedPromotionIds(userId) {
    const rows = await db
      .select({ promotionId: promotionGrants.promotionId })
      .from(promotionGrants)
      .leftJoin(tokenLedger, eq(tokenLedger.id, promotionGrants.ledgerEntryId))
      .where(and(eq(promotionGrants.userId, userId), isNull(tokenLedger.id)))
    return rows.map((row) => row.promotionId)
  },

  async activeSignupPromotionIds() {
    const rows = await db
      .select({ id: promotions.id })
      .from(promotions)
      .where(and(eq(promotions.kind, 'signup'), isActive))
      .orderBy(asc(promotions.startsAt))
    return rows.map((row) => row.id)
  },

  async findCodePromotionId(code) {
    const [row] = await db
      .select({ id: promotions.id })
      .from(promotions)
      .where(and(eq(promotions.kind, 'code'), sql`lower(${promotions.code}) = lower(${code})`))
      .limit(1)
    return row?.id ?? null
  },

  async activeSignupDeal() {
    const [row] = await db
      .select({ label: promotions.label, tokens: promotions.tokens })
      .from(promotions)
      .where(
        and(
          eq(promotions.kind, 'signup'),
          isActive,
          or(isNull(promotions.maxGrants), sql`(${grantCount()}) < ${promotions.maxGrants}`),
        ),
      )
      .orderBy(asc(promotions.endsAt))
      .limit(1)
    return row ?? null
  },
}
