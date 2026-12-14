import { z } from 'zod'

// VAPID_EMAIL is stored as the bare address; src/server/services/impl/web-push.ts
// adds the one `mailto:` the VAPID subject needs (#832).

const MAILTO_PREFIX = /^mailto:/i

/** Trims the value and strips one leading `mailto:` (any case), so a common slip still boots. */
export function normaliseVapidEmail(value: unknown): unknown {
  return typeof value === 'string' ? value.trim().replace(MAILTO_PREFIX, '').trim() : value
}

const SINGLE_ADDRESS = 'VAPID_EMAIL must be a single email address'

export const vapidEmailSchema = z.preprocess(
  normaliseVapidEmail,
  z
    .string()
    .refine((value) => !value.includes(','), { message: SINGLE_ADDRESS })
    .pipe(z.email()),
)
