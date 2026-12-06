'use server'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { pushSubscriptions } from '@/db/schema'
import { pushSubscriptionSchema } from '@/lib/schemas/push-subscription'
import { eq, and } from 'drizzle-orm'
import { logger } from '@/lib/logger'

export async function subscribeToPush(input: unknown) {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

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

  logger.info({ userId: session.user.id }, 'Push subscription created')
  return { data: sub }
}

export async function unsubscribeFromPush(endpoint: string) {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  await db
    .delete(pushSubscriptions)
    .where(
      and(eq(pushSubscriptions.userId, session.user.id), eq(pushSubscriptions.endpoint, endpoint)),
    )

  return { data: { success: true } }
}
