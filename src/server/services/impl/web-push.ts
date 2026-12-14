import { sendNotification, setVapidDetails } from 'web-push'
import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { pushSubscriptions } from '@/db/schema'
import { env } from '@/env'
import { errorName } from '@/lib/log-error'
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
 * 404 and 410 (expired or removed). Not 403: a misconfigured VAPID key or JWT
 * answers 403 for every subscription, and pruning on it would delete them all.
 */
const GONE_STATUS_CODES: ReadonlySet<number> = new Set([404, 410])

interface LoggedPushError {
  readonly name: string
  readonly message?: string
  readonly statusCode?: number
}

function statusCodeOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null || !('statusCode' in err)) return undefined
  return typeof err.statusCode === 'number' ? err.statusCode : undefined
}

/**
 * A WebPushError carries the endpoint (a capability URL) in `endpoint`, and the
 * push service's `headers` and `body` may echo it, so only these fields are logged.
 */
function loggedPushError(err: unknown, statusCode: number | undefined): LoggedPushError {
  if (!(err instanceof Error)) return { name: errorName(err) }
  return {
    name: err.name,
    message: err.message,
    ...(statusCode !== undefined && { statusCode }),
  }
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
        try {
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
        } catch (pruneErr) {
          // A failed query's text holds its bound values (the endpoint): name only.
          logger.error(
            { statusCode, err: { name: errorName(pruneErr) } },
            'Pruning a gone push subscription failed',
          )
          throw err
        }
        logger.info({ statusCode }, 'Push subscription gone; removed')
        return
      }
      logger.error({ err: loggedPushError(err, statusCode) }, 'Push notification failed')
      throw err
    }
  },
}
