import { sendNotification, setVapidDetails } from 'web-push'
import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { pushSubscriptions } from '@/db/schema'
import { env } from '@/env'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import {
  isAllowedPushEndpoint,
  pushEndpointHost,
  UNSUPPORTED_PUSH_SERVICE,
} from '@/lib/push-endpoint'
import type {
  NotificationService,
  PushSubscriptionData,
  NotificationPayload,
  PushOutcome,
  PushSendOptions,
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

function statusCodeOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null || !('statusCode' in err)) return undefined
  return typeof err.statusCode === 'number' ? err.statusCode : undefined
}

/**
 * A WebPushError carries the endpoint (a capability URL) in `endpoint`, and the
 * push service's `headers` and `body` may echo it. An Error goes to the logger
 * whole: the global `err` serializer (src/lib/log-error.ts) keeps only name,
 * message, stack, code and cause. A thrown non-Error skips that serializer, so
 * only its kind is logged.
 */
function loggedPushError(err: unknown): unknown {
  return err instanceof Error ? err : { name: errorName(err) }
}

/**
 * Deletes the row a send used, matched on all three columns, so a device that
 * re-subscribed the same endpoint with fresh keys keeps its new row. Says
 * whether it did; a failure is logged with `context`.
 */
async function removeSubscription(
  subscription: PushSubscriptionData,
  context: Readonly<Record<string, unknown>>,
  failureMessage: string,
): Promise<boolean> {
  try {
    await db
      .delete(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.endpoint, subscription.endpoint),
          eq(pushSubscriptions.p256dh, subscription.p256dh),
          eq(pushSubscriptions.auth, subscription.auth),
        ),
      )
    return true
  } catch (err) {
    // A failed query's text holds its bound values (the endpoint): name only.
    logger.error({ ...context, err: { name: errorName(err) } }, failureMessage)
    return false
  }
}

export const webPushService: NotificationService = {
  async sendPush(
    subscription: PushSubscriptionData,
    payload: NotificationPayload,
    options?: PushSendOptions,
  ): Promise<PushOutcome> {
    if (!isAllowedPushEndpoint(subscription.endpoint)) {
      const context = { pushHost: pushEndpointHost(subscription.endpoint) }
      const removed = await removeSubscription(
        subscription,
        context,
        'Removing an unsupported push subscription failed',
      )
      if (!removed) throw new Error(UNSUPPORTED_PUSH_SERVICE)
      logger.warn(context, 'Push subscription is not on a supported push service; removed')
      return 'gone'
    }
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
          tag: payload.tag,
        }),
        ...(options ? [options] : []),
      )
      return 'sent'
    } catch (err) {
      const statusCode = statusCodeOf(err)
      if (statusCode !== undefined && GONE_STATUS_CODES.has(statusCode)) {
        const removed = await removeSubscription(
          subscription,
          { statusCode },
          'Pruning a gone push subscription failed',
        )
        if (!removed) throw err
        logger.info({ statusCode }, 'Push subscription gone; removed')
        return 'gone'
      }
      logger.error({ err: loggedPushError(err), statusCode }, 'Push notification failed')
      throw err
    }
  },
}
