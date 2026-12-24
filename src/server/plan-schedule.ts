import 'server-only'
import { cache } from 'react'
import type Stripe from 'stripe'
import { inTime } from '@/lib/in-time'
import { reportError } from '@/lib/report-error'
import { chargeableSubscriptions } from '@/server/stripe-account'
import { isLive, periodEndDate } from '@/server/stripe-plan'

// A plain module (never 'use server'): what comes next for a paid plan, read
// from Stripe because no row says whether a subscription is set to end. The
// caller takes the customer id from the signed-in person's own row.

export interface PlanSchedule {
  /** `tokens`: the plan renews and brings its tokens. `end`: it ends. */
  readonly next: 'tokens' | 'end'
  readonly on: Date
}

/** A page waits this long at most, and says less without an answer. */
const STRIPE_TIME_LIMIT_MS = 3_000

/** Whether a subscription is set to end: on a day of its own, or with its period. */
function isEnding({ cancel_at, cancel_at_period_end }: Stripe.Subscription): boolean {
  return cancel_at !== null || cancel_at_period_end
}

/** The day an ending subscription ends. */
function endDate({ cancel_at, items }: Stripe.Subscription): Date | null {
  return periodEndDate(cancel_at === null ? items.data[0] : { current_period_end: cancel_at })
}

/** The dates after now, earliest first. */
function upcoming(dates: readonly (Date | null)[]): Date[] {
  return dates
    .filter((date) => date !== null)
    .filter((date) => date.getTime() > Date.now())
    .sort((a, b) => a.getTime() - b.getTime())
}

async function readSchedule(customerId: string): Promise<PlanSchedule | null> {
  const live = (await chargeableSubscriptions([customerId])).filter(isLive)
  const renewing = live.filter((subscription) => !isEnding(subscription))
  // One that renews keeps the plan, whatever the others do.
  if (renewing.length > 0) {
    const [on] = upcoming(renewing.map(({ items }) => periodEndDate(items.data[0])))
    return on ? { next: 'tokens', on } : null
  }
  const on = upcoming(live.map(endDate)).at(-1)
  return on ? { next: 'end', on } : null
}

/**
 * What comes next for this customer's plan. Null when Stripe names no date
 * ahead, fails (reported) or takes too long. It never throws. One page asks
 * Stripe once, however many of its lines read this.
 */
export const planSchedule = cache(async (customerId: string): Promise<PlanSchedule | null> => {
  try {
    return await inTime(readSchedule(customerId), STRIPE_TIME_LIMIT_MS)
  } catch (error) {
    reportError(error)
    return null
  }
})
