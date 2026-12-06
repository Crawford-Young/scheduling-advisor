import { NextResponse } from 'next/server'
import { eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { stripe } from '@/lib/stripe'
import { checkRateLimit, UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { db } from '@/db'
import { users } from '@/db/schema'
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

  const [user] = await db
    .select({ stripeCustomerId: users.stripeCustomerId })
    .from(users)
    .where(eq(users.id, session.user.id))

  if (!user?.stripeCustomerId) {
    return NextResponse.json({ error: 'No subscription found' }, { status: 400 })
  }

  const portalSession = await stripe.billingPortal.sessions.create({
    customer: user.stripeCustomerId,
    return_url: `${env.NEXT_PUBLIC_APP_URL}/tokens`,
  })

  return NextResponse.json({ url: portalSession.url })
}
