import { Redis } from '@upstash/redis'
import { Ratelimit } from '@upstash/ratelimit'
import { env } from '@/env'

export const redis = new Redis({
  url: env.UPSTASH_REDIS_REST_URL,
  token: env.UPSTASH_REDIS_REST_TOKEN,
})

export const ratelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(20, '10 s'),
  analytics: true,
})

// Promotion code redemption (cybond-specs#21): a few tries per user per
// quarter hour, so codes cannot be guessed at the shared limiter's pace. Its
// own key prefix keeps its windows apart from the shared limiter's.
export const redeemRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(5, '15 m'),
  prefix: 'ratelimit:promo-redeem',
  analytics: true,
})
