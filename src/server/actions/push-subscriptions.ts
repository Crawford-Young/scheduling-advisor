'use server'
import { z } from 'zod'
import { auth, stillSignedIn } from '@/auth'
import { db } from '@/db'
import { pushSubscriptions } from '@/db/schema'
import { pushSubscriptionSchema } from '@/lib/schemas/push-subscription'
import { eq, and } from 'drizzle-orm'
import { logger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/rate-limit-guard'

const ownSubscription = (userId: string, endpoint: string) =>
  and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint))

export async function subscribeToPush(input: unknown) {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  // Fail open: an unreachable limiter must not stop a person managing their own device.
  if ((await checkRateLimit(session.user.id)) === 'limited') return { error: 'Too many requests' }

  const parsed = pushSubscriptionSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  // An endpoint belongs to one browser profile, not one person: on a shared
  // device the latest signed-in subscriber takes it over, so reminders never
  // reach the previous user.
  const [sub] = await db
    .insert(pushSubscriptions)
    .values({ userId: session.user.id, ...parsed.data })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: { userId: session.user.id, p256dh: parsed.data.p256dh, auth: parsed.data.auth },
    })
    .returning()

  // A device that was signed out meanwhile gets no more of this person's reminders.
  if (!(await stillSignedIn())) {
    await db.delete(pushSubscriptions).where(ownSubscription(session.user.id, parsed.data.endpoint))
    return { error: 'Unauthorized' }
  }

  logger.info({ userId: session.user.id }, 'Push subscription created')
  return { data: sub }
}

export async function unsubscribeFromPush(endpoint: string) {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  // Fail open: an unreachable limiter must not stop a person managing their own device.
  if ((await checkRateLimit(session.user.id)) === 'limited') return { error: 'Too many requests' }

  const endpointResult = pushSubscriptionSchema.shape.endpoint.safeParse(endpoint)
  if (!endpointResult.success) return { error: z.flattenError(endpointResult.error) }

  await db.delete(pushSubscriptions).where(ownSubscription(session.user.id, endpointResult.data))

  return { data: { success: true } }
}
