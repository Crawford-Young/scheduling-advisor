import { sendNotification, setVapidDetails } from 'web-push'
import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { pushSubscriptions } from '@/db/schema'
import { env } from '@/env'
import { logger } from '@/lib/logger'
import type {
  NotificationService,
  PushSubscriptionData,
  NotificationPayload,
} from '../interfaces/notification'

setVapidDetails(
  `mailto:${env.VAPID_EMAIL}`,
  env.NEXT_PUBLIC_VAPID_PUBLIC_KEY,
  env.VAPID_PRIVATE_KEY,
)

/**
 * Push-service answers that mean this subscription will never deliver again:
 * 404 and 410 (expired or removed), 403 (bound to another VAPID key, e.g. after
 * the key pair is rotated).
 */
const GONE_STATUS_CODES: ReadonlySet<number> = new Set([404, 410, 403])

function statusCodeOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null || !('statusCode' in err)) return undefined
  return typeof err.statusCode === 'number' ? err.statusCode : undefined
}

export const webPushService: NotificationService = {
  async sendPush(subscription: PushSubscriptionData, payload: NotificationPayload) {
    try {
      await sendNotification(
        {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        },
        JSON.stringify({
          title: payload.title,
          body: payload.body,
          url: payload.url ?? '/',
        }),
      )
    } catch (err) {
      const statusCode = statusCodeOf(err)
      if (statusCode !== undefined && GONE_STATUS_CODES.has(statusCode)) {
        // Matches the row this send used on all three columns, so a device that
        // re-subscribed the same endpoint with fresh keys keeps its new row.
        await db
          .delete(pushSubscriptions)
          .where(
            and(
              eq(pushSubscriptions.endpoint, subscription.endpoint),
              eq(pushSubscriptions.p256dh, subscription.p256dh),
              eq(pushSubscriptions.auth, subscription.auth),
            ),
          )
        // The error carries the endpoint URL, so only the status is logged.
        logger.info({ statusCode }, 'Push subscription gone; removed')
        return
      }
      logger.error({ err, endpoint: subscription.endpoint }, 'Push notification failed')
      throw err
    }
  },
}
