import { z } from 'zod'

/** The longest promotion code the Redeem field accepts (cybond-specs#21). */
export const PROMOTION_CODE_MAX_LENGTH = 64

/** The redeem action's input: one trimmed, non-empty code, no other keys. */
export const redeemPromotionSchema = z.strictObject({
  code: z.string().trim().min(1).max(PROMOTION_CODE_MAX_LENGTH),
})
