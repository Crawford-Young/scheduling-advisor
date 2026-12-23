import { env } from '@/env'
import { logger } from '@/lib/logger'
import { errorName } from '@/lib/log-error'

// The one place that sends an email (docs/agents/account-email.md). A plain
// server-only module, never `'use server'`: an endpoint that sends to a given
// address would be anyone's to use. Neither the address nor the text is logged.

export interface Email {
  readonly to: string
  readonly subject: string
  readonly text: string
  /**
   * The same for every try at the same email, so the provider sends it once.
   * It is remembered for a day; another text under the same key is refused.
   */
  readonly idempotencyKey: string
}

const RESEND_ROOT = 'https://api.resend.com/'
const SEND_TIMEOUT_MS = 8_000
const MAX_TRIES = 2
const SERVER_ERROR = 500
const TOO_MANY_REQUESTS = 429

/** `http://127.0.0.1:<port>/`, nothing else. */
const LOOPBACK_ROOT = /^http:\/\/127\.0\.0\.1:\d{1,5}\/$/

/** The e2e fake's root when overridden: never in production, and only on loopback. */
function apiRoot(): string {
  const value = process.env.E2E_RESEND_ROOT
  if (process.env.NODE_ENV === 'production' || !value || !LOOPBACK_ROOT.test(value)) {
    return RESEND_ROOT
  }
  return value
}

/** Whether email is set up here. Whatever cannot work without one is not offered. */
export function emailIsOn(): boolean {
  return Boolean(env.RESEND_API_KEY) && Boolean(env.EMAIL_FROM)
}

/** True once the provider has taken the email over; false when it did not, or did not answer. */
export async function sendEmail(email: Email): Promise<boolean> {
  if (!emailIsOn()) return false
  for (let tries = 1; tries <= MAX_TRIES; tries += 1) {
    const outcome = await trySend(email)
    if (outcome !== 'again') return outcome === 'accepted'
  }
  return false
}

type Outcome = 'accepted' | 'refused' | 'again'

async function trySend({ to, subject, text, idempotencyKey }: Email): Promise<Outcome> {
  try {
    const response = await fetch(`${apiRoot()}emails`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, text }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    if (response.ok) return 'accepted'
    logger.error({ status: response.status }, 'The email provider refused an email')
    return response.status >= SERVER_ERROR || response.status === TOO_MANY_REQUESTS
      ? 'again'
      : 'refused'
  } catch (error) {
    // Its name only: a message may quote what was sent.
    logger.error({ err: { name: errorName(error) } }, 'The email provider did not answer')
    return 'again'
  }
}
