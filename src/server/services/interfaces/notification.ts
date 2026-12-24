export interface PushSubscriptionData {
  endpoint: string
  p256dh: string
  auth: string
}

export interface NotificationPayload {
  title: string
  body: string
  url?: string
  /** A newer notification with the same tag replaces the older one on the device. */
  tag?: string
}

/** Delivery options, named as web-push names them. */
export interface PushSendOptions {
  /** Seconds the push service keeps an undelivered push. */
  readonly TTL: number
  readonly urgency: 'very-low' | 'low' | 'normal' | 'high'
  /** At most 32 base64url characters; an undelivered push with the same topic is replaced. */
  readonly topic: string
  /** Milliseconds of socket silence before the request is dropped. */
  readonly timeout: number
}

/** `gone`: the subscription will never deliver again, and its row was removed. */
export type PushOutcome = 'sent' | 'gone'

export interface NotificationService {
  /** Throws when the push service did not take the push; the row stays. */
  sendPush(
    subscription: PushSubscriptionData,
    payload: NotificationPayload,
    options?: PushSendOptions,
  ): Promise<PushOutcome>
}
