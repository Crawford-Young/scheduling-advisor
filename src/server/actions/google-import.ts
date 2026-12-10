'use server'
import { revalidatePath } from 'next/cache'
import { auth } from '@/auth'
import {
  restoreImportSchema,
  type GoogleImportActionError,
  type RestoreImportResult,
  type SyncNowResult,
} from '@/lib/google-import'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { restoreImport } from '@/server/google-import/manage'
import { syncUserCalendars } from '@/server/google-import/runs'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function and no export takes a userId;
// the client supplies at most a calendar id, parsed by a strict schema, so an
// extra key such as a user id is refused. The cores (src/server/google-import,
// plain server-only) scope every statement to the session user, so another
// person's calendar id matches nothing. Rate-limited, failing OPEN: not a Cy,
// AI or money path. Logs carry the user id and an error's class name only,
// never the calendar id (the primary calendar's is the person's address) and
// never an error message (a statement's message holds its bound values).

/** The session user's id, or the refusal: signed out or over the rate limit. */
async function caller(): Promise<{ readonly userId: string } | GoogleImportActionError> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return { error: 'Sign in to continue', code: 'unauthorized' }
  if ((await checkRateLimit(userId)) === 'limited') {
    return { error: 'Too many requests, try again shortly', code: 'rate_limited' }
  }
  return { userId }
}

/** "Sync now": syncs the caller's selected calendars, one at a time, and returns the tally. */
export async function syncGoogleImportNow(): Promise<SyncNowResult> {
  const who = await caller()
  if ('error' in who) return who
  try {
    const tally = await syncUserCalendars(who.userId)
    revalidatePath('/', 'layout')
    return { data: tally }
  } catch (err) {
    logger.error({ userId: who.userId, errorName: errorName(err) }, 'Google import sync now failed')
    return { error: 'Sync failed, try again', code: 'failed' }
  }
}

/**
 * Restore for one of the caller's calendars: clears its suppressions, so the
 * next sync (a full list) imports those items again.
 */
export async function restoreGoogleImport(input: unknown): Promise<RestoreImportResult> {
  const who = await caller()
  if ('error' in who) return who
  const parsed = restoreImportSchema.safeParse(input)
  if (!parsed.success) return { error: 'Choose a calendar', code: 'invalid' }
  try {
    await restoreImport(who.userId, parsed.data.calendarId, new Date())
  } catch (err) {
    logger.error({ userId: who.userId, errorName: errorName(err) }, 'Google import restore failed')
    return { error: 'Restore failed, try again', code: 'failed' }
  }
  revalidatePath('/settings')
  return { data: null }
}
