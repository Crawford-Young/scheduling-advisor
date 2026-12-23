import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { pushSubscriptions, users } from '@/db/schema'
import { env } from '@/env'
import { CANCEL_RESET_PATH } from '@/lib/login-callback'
import type { OpenSession } from '@/server/auth/session'
import { emailIsOn, sendEmail, type Email } from '@/server/email/send'
import { getNotificationService } from '@/server/services'
import { withdrawEmailCode, type EmailCodePurpose, type IssuedCode } from './email-code'
import type { Reset } from './reset'
import {
  cancelledEmail,
  codeEmail,
  finishedEmail,
  resetPush,
  warningEmail,
  type Addressee,
  type CancelledBy,
} from './reset-emails'

// Telling someone about their reset (docs/agents/mfa.md). A plain server-only
// module: it writes to whoever the user id names, so it is never `'use server'`.

/** A reset rests on the account's email, so it needs one that was proven and a way to write to it. */
export const canReset = ({ user }: OpenSession): boolean => emailIsOn() && user.emailVerified

export async function addresseeOf(userId: string): Promise<Addressee> {
  const [row] = await db
    .select({ email: users.email, timeZone: users.timezone })
    .from(users)
    .where(eq(users.id, userId))
  return row!
}

/** Sends a code. One the provider did not take is withdrawn, since nobody will read it. */
export async function sendCode(
  to: string,
  purpose: EmailCodePurpose,
  issued: IssuedCode,
): Promise<boolean> {
  if (await sendEmail(codeEmail(to, purpose, issued))) return true
  await withdrawEmailCode(issued.id)
  return false
}

/** Warns of a reset about to start. The secret sits after the `#`, which no server is sent. */
export async function warnOfReset(
  to: Addressee,
  id: string,
  readyAt: Date,
  cancelToken: string,
): Promise<boolean> {
  const link = new URL(`${CANCEL_RESET_PATH}#${cancelToken}`, env.NEXT_PUBLIC_APP_URL).href
  return sendEmail(warningEmail(to, id, readyAt, link))
}

export async function tellCancelled(userId: string, id: string, by: CancelledBy): Promise<void> {
  await mustSend(cancelledEmail((await addresseeOf(userId)).email, id, by))
}

export async function tellFinished(to: string, id: string): Promise<void> {
  await mustSend(finishedEmail(to, id))
}

/** Throws when it did not go out, so whoever asked can log whose it was. */
async function mustSend(email: Email): Promise<void> {
  if (!(await sendEmail(email))) throw new Error('The email did not go out')
}

/** To every device that takes notifications. The email has already gone, so a failure stops nothing. */
export async function pushReset(userId: string, reset: Reset, timeZone: string): Promise<void> {
  const devices = await db
    .select({
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
    })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId))
  if (devices.length === 0) return
  const service = await getNotificationService()
  const words = resetPush(reset, timeZone)
  await Promise.allSettled(devices.map((device) => service.sendPush(device, words)))
}
