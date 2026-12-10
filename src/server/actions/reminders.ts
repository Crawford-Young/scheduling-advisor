'use server'
import { auth } from '@/auth'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'
import type { DueReminder } from '@/lib/session-reminders'
import { getDueReminders } from '@/server/queries/reminders'

/**
 * The session user's due in-app reminders, for the app shell (cybond-specs#5).
 * Takes no input: identity comes only from `auth()`. Fails soft: signed out,
 * rate limited or a failed read all answer an empty list.
 */
export async function fetchDueReminders(): Promise<readonly DueReminder[]> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return []
  if ((await checkRateLimit(userId)) === 'limited') return []
  try {
    return await getDueReminders()
  } catch (error) {
    reportError(error)
    return []
  }
}
