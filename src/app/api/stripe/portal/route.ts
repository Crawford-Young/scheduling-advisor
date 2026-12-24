import { NextResponse } from 'next/server'
import { auth } from '@/auth'
import { stripe } from '@/lib/stripe'
import { checkRateLimit, UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'
import {
  chargeableSubscriptions,
  isMissingAtStripe,
  stripeCustomerIds,
} from '@/server/stripe-account'
import { loadStripePerson, stripeIdOf } from '@/server/stripe-person'
import { env } from '@/env'

export async function POST(): Promise<NextResponse> {
  const session = await auth()
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Fail CLOSED: this route opens Stripe sessions, so no limiter means no run.
  const limit = await checkRateLimit(session.user.id, { failClosed: true })
  if (limit === 'unavailable') {
    return NextResponse.json({ error: UNAVAILABLE_MESSAGE }, { status: 503 })
  }
  if (limit === 'limited') {
    return NextResponse.json({ error: 'Rate limited' }, { status: 429 })
  }

  const person = await loadStripePerson(session.user.id)
  if (!person) return NextResponse.json({ error: 'No subscription found' }, { status: 400 })

  try {
    // The customer that has the subscription, which may be an older one of this
    // person; the row's own comes first, and serves when there is none.
    const [subscription] = await chargeableSubscriptions(await stripeCustomerIds(person))
    const customer = subscription ? stripeIdOf(subscription.customer) : person.stripeCustomerId
    if (customer === null) {
      return NextResponse.json({ error: 'No subscription found' }, { status: 400 })
    }
    const portalSession = await stripe.billingPortal.sessions.create({
      customer,
      return_url: `${env.NEXT_PUBLIC_APP_URL}/tokens`,
    })
    return NextResponse.json({ url: portalSession.url })
  } catch (error) {
    if (isMissingAtStripe(error) && error.param === 'customer') {
      return NextResponse.json({ error: 'No subscription found' }, { status: 400 })
    }
    reportError(error)
    return NextResponse.json({ error: UNAVAILABLE_MESSAGE }, { status: 503 })
  }
}
