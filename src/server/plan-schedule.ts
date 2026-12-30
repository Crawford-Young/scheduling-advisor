import 'server-only'
import { cache } from 'react'
import type Stripe from 'stripe'
import { inTime } from '@/lib/in-time'
import { reportError } from '@/lib/report-error'
import { chargeableSubscriptions } from '@/server/stripe-account'
import { isLive, periodEndDate } from '@/server/stripe-plan'

// A plain module (never 'use server'): what comes next for a paid plan and
// whether a payment is late, read from Stripe because no row says either. The
// caller takes the customer id from the signed-in person's own row.

export interface PlanSchedule {
  /** `tokens`: the plan renews and brings its tokens. `end`: it ends. */
  readonly next: 'tokens' | 'end'
  readonly on: Date
}

export interface LatePayment {
  /** The price of the late subscription, undefined when Stripe names none. */
  readonly priceId: string | undefined
}

/** The statuses of a subscription that started and whose last payment is still owed. */
const LATE_STATUSES: readonly string[] = [
  'past_due',
  'unpaid',
] satisfies Stripe.Subscription.Status[]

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

/**
 * The customer's subscriptions that have not ended. Null when Stripe fails
 * (reported) or takes too long. It never throws. One page asks Stripe once,
 * however many of its lines read this.
 */
const subscriptionsNow = cache(
  async (customerId: string): Promise<readonly Stripe.Subscription[] | null> => {
    try {
      return await inTime(chargeableSubscriptions([customerId]), STRIPE_TIME_LIMIT_MS)
    } catch (error) {
      reportError(error)
      return null
    }
  },
)

/**
 * What comes next for this customer's plan. Null when Stripe names no date
 * ahead or gives no answer.
 */
export async function planSchedule(customerId: string): Promise<PlanSchedule | null> {
  const live = ((await subscriptionsNow(customerId)) ?? []).filter(isLive)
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
 * The payment this customer still owes for a subscription, of the newest one
 * when there are several. Null when there is none or Stripe gives no answer.
 */
export async function latePayment(customerId: string): Promise<LatePayment | null> {
  const [late] = ((await subscriptionsNow(customerId)) ?? [])
    .filter(({ status }) => LATE_STATUSES.includes(status))
    .sort((a, b) => b.created - a.created)
  return late ? { priceId: late.items.data[0]?.price?.id } : null
}
