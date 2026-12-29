import { reportError } from '@/lib/report-error'
import type { SignupDeal } from '@/lib/signup-deal'
import { uuidV5 } from '@/lib/uuid-v5'
import { dealEmailHash } from '@/server/deal-email-hash'
import { dbPromotionStore, type PromotionStore } from '@/server/promotion-store'

// A plain module (never 'use server'): grants dated token deals
// (cybond-specs#21). Callers pass an id from auth() or the Auth.js sign-in
// events, never one a client sent. Order of a grant, one statement each
// (neon-http has no transactions):
//   0. read the account's sign-in email, for its hash (`dealEmailHash`);
//   1. claim: insert the grant row (unique per user and promotion) with the id
//      its ledger credit will carry, unless a deleted account with that email
//      had the promotion or, for a signup deal, any signup deal;
//   2. verify: count the promotion's grants, this one and those of deleted
//      accounts included; over the cap, release (delete) the row and refuse;
//   3. credit: insert the ledger row under the pre-chosen id.
// The id is derived from (user, promotion) (`promotionLedgerId`), so a user is
// credited at most once per promotion under any interleaving: every claim of
// the pair carries the same id and the ledger's primary key refuses a second.
// The cap is NOT exact. Concurrent claims can all be released (under-grant).
// And `release` (a DELETE guarded by "no ledger row yet", READ COMMITTED)
// does not see a `credit` still in flight for the same grant: when two settles
// for ONE user (two sign-ins at once, a heal and a redeem) get different cap
// answers, both can commit, leaving a credit with no grant row. That slot is
// then free for another user, so credits can exceed the cap by one per such
// race (docs/agents/promotions.md, known gaps). A grant with no ledger row is
// a failed step 2 or 3: the next sign-in (or redeeming the code again) re-runs
// 2 and 3.
// Redeeming a code that is not valid runs the same statements whatever the
// reason (unknown, outside its window, at its cap, given to that email before),
// so the time it takes does not tell which codes exist: see
// UNKNOWN_CODE_PROMOTION_ID. Two rare cases at the cap run more
// (docs/agents/promotions.md, Redeem timing).

// Fixed forever: a new namespace would let a re-claim carry a second id.
const PROMOTION_LEDGER_NAMESPACE = '3f6c1d2e-8b47-4a9e-9c51-7d2a0e6b4f13'

// Stands in for the promotion an unknown code does not have, so `claim` and
// `grantState` still run and match nothing. The nil UUID: promotions take their
// id from gen_random_uuid(), which sets version bits the nil UUID lacks.
const UNKNOWN_CODE_PROMOTION_ID = '00000000-0000-0000-0000-000000000000'

/**
 * The ledger id of a user's credit for a promotion, fixed by the pair: every
 * claim of it (a retry, or a re-claim after a release) carries the same id, so
 * `credit`'s ON CONFLICT (id) makes a second credit a no-op.
 */
export function promotionLedgerId(userId: string, promotionId: string): string {
  return uuidV5(PROMOTION_LEDGER_NAMESPACE, `promotion:${promotionId}:${userId}`)
}

export type GrantOutcome = 'granted' | 'already_granted' | 'not_available' | 'failed'

export interface PromotionService {
  grant(userId: string, promotionId: string): Promise<GrantOutcome>
  /** New accounts: every active signup deal, once. Never throws. */
  grantSignupPromotions(userId: string): Promise<void>
  /** Every sign-in: finishes grants left without their credit. Never throws. */
  healPromotionGrants(userId: string): Promise<void>
  /** A code typed on the Tokens page (already trimmed). */
  redeemPromotionCode(userId: string, code: string): Promise<GrantOutcome>
  /** The signup deal on offer now (chat top-up note), or null. Never throws. */
  getActiveSignupDeal(): Promise<SignupDeal | null>
  /** The current signup deal this account was given (first run), or null. Never throws. */
  getGrantedSignupDeal(userId: string): Promise<SignupDeal | null>
}

export function createPromotionService(
  store: PromotionStore,
  ledgerIdFor: (userId: string, promotionId: string) => string = promotionLedgerId,
  hashEmail: (email: string) => string = dealEmailHash,
): PromotionService {
  /** Steps 2 and 3 for a grant row that exists. */
  async function settle(userId: string, promotionId: string): Promise<GrantOutcome> {
    if (!(await store.withinCap(promotionId))) {
      await store.release(userId, promotionId)
      return 'not_available'
    }
    await store.credit(userId, promotionId)
    return 'granted'
  }

  async function grantOrThrow(userId: string, promotionId: string): Promise<GrantOutcome> {
    const emailHash = hashEmail(await store.signInEmail(userId))
    if (await store.claim(userId, promotionId, ledgerIdFor(userId, promotionId), emailHash))
      return settle(userId, promotionId)
    const state = await store.grantState(userId, promotionId)
    if (state === 'uncredited') return settle(userId, promotionId)
    return state === 'credited' ? 'already_granted' : 'not_available'
  }

  async function grant(userId: string, promotionId: string): Promise<GrantOutcome> {
    try {
      return await grantOrThrow(userId, promotionId)
    } catch (error) {
      reportError(error)
      return 'failed'
    }
  }

  async function grantSignupPromotions(userId: string): Promise<void> {
    try {
      for (const id of await store.activeSignupPromotionIds()) await grant(userId, id)
    } catch (error) {
      reportError(error)
    }
  }

  async function healPromotionGrants(userId: string): Promise<void> {
    try {
      for (const id of await store.uncreditedPromotionIds(userId)) await settle(userId, id)
    } catch (error) {
      reportError(error)
    }
  }

  async function redeemPromotionCode(userId: string, code: string): Promise<GrantOutcome> {
    let promotionId: string | null
    try {
      promotionId = await store.findCodePromotionId(code)
    } catch (error) {
      reportError(error)
      return 'failed'
    }
    return grant(userId, promotionId ?? UNKNOWN_CODE_PROMOTION_ID)
  }

  async function getActiveSignupDeal(): Promise<SignupDeal | null> {
    try {
      return await store.activeSignupDeal()
    } catch (error) {
      reportError(error)
      return null
    }
  }

  async function getGrantedSignupDeal(userId: string): Promise<SignupDeal | null> {
    try {
      return await store.grantedSignupDeal(userId)
    } catch (error) {
      reportError(error)
      return null
    }
  }

  return {
    grant,
    grantSignupPromotions,
    healPromotionGrants,
    redeemPromotionCode,
    getActiveSignupDeal,
    getGrantedSignupDeal,
  }
}

const service = createPromotionService(dbPromotionStore)

export const {
  grantSignupPromotions,
  healPromotionGrants,
  redeemPromotionCode,
  getActiveSignupDeal,
  getGrantedSignupDeal,
} = service
