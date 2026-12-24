import { auth } from '@/auth'
import { HTTP_UNAUTHORIZED } from '@/lib/login-callback'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'
import type { DueReminder } from '@/lib/session-reminders'
import { getDueReminders } from '@/server/queries/reminders'

const NO_STORE = { 'Cache-Control': 'no-store' } as const

/** The due list, or an empty one when rate limited or when the read fails. */
async function readFailingSoft(userId: string): Promise<readonly DueReminder[]> {
  if ((await checkRateLimit(userId)) === 'limited') return []
  try {
    return await getDueReminders()
  } catch (error) {
    reportError(error)
    return []
  }
}

/**
 * The session user's due in-app reminders, for the app shell (cybond-specs#5).
 * Takes no input: identity comes only from `auth()`. A route handler and not a
 * server action (#822): Next sends a page's actions one at a time, so this
 * background read sent as one would hold back a save made while it is in the air.
 */
export async function GET(): Promise<Response> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) {
    return Response.json(
      { error: 'Unauthorized' },
      { status: HTTP_UNAUTHORIZED, headers: NO_STORE },
    )
  }
  return Response.json(await readFailingSoft(userId), { headers: NO_STORE })
}
