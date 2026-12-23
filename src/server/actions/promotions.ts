'use server'
import { revalidatePath } from 'next/cache'
import { auth } from '@/auth'
import { redeemRatelimit } from '@/lib/redis'
import { checkRateLimit, UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { redeemPromotionSchema } from '@/lib/schemas/promotion-code'
import { redeemPromotionCode } from '@/server/promotions'

// Threat model: every export of a 'use server' file is a client-callable POST
// endpoint, and this one creates money-valued credit (cybond-specs#21).
// Identity comes ONLY from auth() inside the function; the input names a code,
// never a user. The dedicated redeem limiter (a few tries per user per quarter
// hour) runs before any parsing or DB read and fails CLOSED. An unknown code,
// a malformed one and one outside its window or over its cap all get the same
// message, and all but the malformed one run the same database statements (two
// rare cases at the cap run more: docs/agents/promotions.md, Redeem timing), so
// neither the answer nor its timing is meant to tell
// which codes exist. A malformed code reads no database; the format is
// public, so that tells nothing.

const NOT_VALID_MESSAGE = 'That code is not valid'
const ALREADY_REDEEMED_MESSAGE = 'You already redeemed this code'
const FAILED_MESSAGE = 'Could not redeem the code, try again'

// Module-private: a 'use server' file may export ONLY async functions.
interface Redeemed {
  readonly data: { readonly redeemed: true }
}
interface Refused {
  readonly error: string
}
type RedeemPromotionResult = Redeemed | Refused

export async function redeemPromotion(raw: unknown): Promise<RedeemPromotionResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id

  const limit = await checkRateLimit(`promo-redeem:${userId}`, {
    failClosed: true,
    limiter: redeemRatelimit,
  })
  if (limit === 'limited') return { error: 'Too many requests' }
  if (limit === 'unavailable') return { error: UNAVAILABLE_MESSAGE }

  const parsed = redeemPromotionSchema.safeParse(raw)
  if (!parsed.success) return { error: NOT_VALID_MESSAGE }

  const outcome = await redeemPromotionCode(userId, parsed.data.code)
  if (outcome === 'granted') {
    revalidatePath('/tokens')
    return { data: { redeemed: true } }
  }
  if (outcome === 'already_granted') return { error: ALREADY_REDEEMED_MESSAGE }
  if (outcome === 'failed') return { error: FAILED_MESSAGE }
  return { error: NOT_VALID_MESSAGE }
}
