'use server'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { calendarPrefs, pushSubscriptions, users } from '@/db/schema'
import {
  isAllowedPushEndpoint,
  pushEndpointHost,
  UNSUPPORTED_PUSH_SERVICE,
} from '@/lib/push-endpoint'
import { MAX_PUSH_DEVICES, pushSubscriptionSchema } from '@/lib/schemas/push-subscription'
import { and, desc, eq, inArray, ne } from 'drizzle-orm'
import { logger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/rate-limit-guard'

// Module-private: a 'use server' file may export ONLY async functions.
interface Refused {
  readonly error: string | z.core.$ZodFlattenedError<string>
}
interface DeviceStatus {
  readonly data: { readonly saved: boolean; readonly remindersEnabled: boolean }
}

export async function subscribeToPush(input: unknown) {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id
  // Fail open: an unreachable limiter must not stop a person managing their own device.
  if ((await checkRateLimit(userId)) === 'limited') return { error: 'Too many requests' }

  const parsed = pushSubscriptionSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { endpoint, p256dh, auth: authSecret } = parsed.data
  if (!isAllowedPushEndpoint(endpoint)) {
    logger.warn({ userId, pushHost: pushEndpointHost(endpoint) }, 'Push service not supported')
    return { error: UNSUPPORTED_PUSH_SERVICE }
  }

  const otherDevices = and(
    eq(pushSubscriptions.userId, userId),
    ne(pushSubscriptions.endpoint, endpoint),
  )
  // One batch (one transaction on neon-http). The lock on the person's row makes
  // their saves take turns, so each eviction sees every device saved before it.
  const [, [sub]] = await db.batch([
    db.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update'),
    // An endpoint belongs to one browser profile, not one person: on a shared
    // device the latest signed-in subscriber takes it over, so reminders never
    // reach the previous user.
    db
      .insert(pushSubscriptions)
      .values({ userId, ...parsed.data })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: { userId, p256dh, auth: authSecret },
      })
      .returning(),
    // The saved device is left out of the count by its endpoint, not its age: an
    // upsert keeps the row's old created_at.
    db.delete(pushSubscriptions).where(
      and(
        // Checked again on the locked row, so a device another person has just
        // taken over is not deleted from them.
        otherDevices,
        inArray(
          pushSubscriptions.id,
          db
            .select({ id: pushSubscriptions.id })
            .from(pushSubscriptions)
            .where(otherDevices)
            .orderBy(desc(pushSubscriptions.createdAt), desc(pushSubscriptions.id))
            .offset(MAX_PUSH_DEVICES - 1),
        ),
      ),
    ),
  ])

  logger.info({ userId }, 'Push subscription created')
  return { data: sub }
}

export async function unsubscribeFromPush(endpoint: string) {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  // Fail open: an unreachable limiter must not stop a person managing their own device.
  if ((await checkRateLimit(session.user.id)) === 'limited') return { error: 'Too many requests' }

  const endpointResult = pushSubscriptionSchema.shape.endpoint.safeParse(endpoint)
  if (!endpointResult.success) return { error: z.flattenError(endpointResult.error) }

  await db
    .delete(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.userId, session.user.id),
        eq(pushSubscriptions.endpoint, endpointResult.data),
      ),
    )

  return { data: { success: true } }
}

/**
 * Whether `endpoint` is saved for the session user, and whether their reminders
 * are on. Any endpoint that is not theirs answers `saved: false`, whoever holds it.
 */
export async function pushDeviceStatus(endpoint: unknown): Promise<Refused | DeviceStatus> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id
  // Fail open: an unreachable limiter must not stop a person managing their own device.
  if ((await checkRateLimit(userId)) === 'limited') return { error: 'Too many requests' }

  const endpointResult = pushSubscriptionSchema.shape.endpoint.safeParse(endpoint)
  if (!endpointResult.success) return { error: z.flattenError(endpointResult.error) }

  const [row] = await db
    .select({
      deviceId: pushSubscriptions.id,
      remindersEnabled: calendarPrefs.remindersEnabled,
    })
    .from(users)
    .leftJoin(calendarPrefs, eq(calendarPrefs.userId, users.id))
    .leftJoin(
      pushSubscriptions,
      and(
        eq(pushSubscriptions.userId, users.id),
        eq(pushSubscriptions.endpoint, endpointResult.data),
      ),
    )
    .where(eq(users.id, userId))

  return { data: { saved: !!row?.deviceId, remindersEnabled: !!row?.remindersEnabled } }
}
