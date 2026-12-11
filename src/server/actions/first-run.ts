'use server'
import { and, eq, isNull } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { users } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'

// Threat model: every export of a 'use server' file is a client-callable POST
// endpoint. Identity comes ONLY from auth() inside the function; it takes no
// input, so a client can never name a user (any argument sent is ignored).

/** `failed` is the database write. A limiter outage is not a failure: it fails open. */
export type FirstRunErrorCode = 'unauthorized' | 'rate_limited' | 'failed'

interface FirstRunDone {
  readonly data: { readonly firstRunDoneAt: Date }
}
interface FirstRunFailure {
  readonly error: string
  readonly code: FirstRunErrorCode
}
export type CompleteFirstRunResult = FirstRunDone | FirstRunFailure

/**
 * Finishing or skipping the first run (cybond-specs#16) stamps
 * `users.first_run_done_at`, so it never shows again on any device. Only a
 * null stamp is written: a repeat call never moves the first one. It
 * revalidates nothing: a revalidation re-renders the current page, which would
 * swap /calendar's first run out before Connect's redirect to Google. The
 * caller `router.refresh()`es instead when it leaves the first run in place.
 */
export async function completeFirstRun(): Promise<CompleteFirstRunResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized', code: 'unauthorized' }
  const userId = session.user.id

  if ((await checkRateLimit(userId)) === 'limited') {
    return { error: 'Too many requests', code: 'rate_limited' }
  }

  const firstRunDoneAt = new Date()
  try {
    await db
      .update(users)
      .set({ firstRunDoneAt })
      .where(and(eq(users.id, userId), isNull(users.firstRunDoneAt)))
  } catch (error) {
    reportError(error)
    return { error: 'Failed to save', code: 'failed' }
  }

  return { data: { firstRunDoneAt } }
}
