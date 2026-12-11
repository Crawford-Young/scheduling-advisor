'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { calendarPrefs } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { DEFAULT_SLEEP_MINUTES, DEFAULT_WAKE_MINUTES } from '@/lib/calendar-windows'
import { reportError } from '@/lib/report-error'
import type { Visibility } from '@/lib/schemas/visibility'

// Threat model: every export of a 'use server' file is a client-callable POST
// endpoint. Identity comes ONLY from auth() inside the function; the input is
// the answer alone, strictly parsed, so a client can never name a user.

const sharingSetupSchema = z.strictObject({ accept: z.boolean() })

// Accepting shares events and their details with friends (cybond-specs#8).
// Declining only keeps details hidden: it never resets a default visibility
// the person already chose (a new prefs row gets the column default,
// 'private').
const ACCEPTED_VISIBILITY: Visibility = 'friends'

interface SharingSetupAnswer {
  readonly accepted: boolean
  readonly sharingSetupAt: Date
}

/**
 * Why an answer failed, so the dialog can tell them apart: `failed` is the
 * database write, `invalid` the input. A rate limiter outage is NOT a failure
 * here: the limiter fails open (`@/lib/rate-limit-guard`).
 */
export type SharingSetupErrorCode = 'unauthorized' | 'rate_limited' | 'failed' | 'invalid'

interface SharingSetupAnswered {
  readonly data: SharingSetupAnswer
}
interface SharingSetupFailure {
  readonly error: string
  readonly code: SharingSetupErrorCode
}
export type SharingSetupResult = SharingSetupAnswered | SharingSetupFailure

/**
 * Records the answer to the one-time sharing setup step: sets
 * `shareDetailsByDefault` (and, on accept only, `defaultVisibility`), and
 * stamps `sharingSetupAt` so the step never shows again (server truth).
 * Upserts the prefs row, since a user who never saved Settings has none.
 */
export async function answerSharingSetup(input: unknown): Promise<SharingSetupResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized', code: 'unauthorized' }
  const userId = session.user.id

  // Fails open: an unreachable limiter (Upstash) must not block saving an answer.
  if ((await checkRateLimit(userId)) === 'limited') {
    return { error: 'Too many requests', code: 'rate_limited' }
  }

  const parsed = sharingSetupSchema.safeParse(input)
  if (!parsed.success) return { error: 'Invalid answer', code: 'invalid' }

  const { accept } = parsed.data
  const sharingSetupAt = new Date()
  const answer = {
    ...(accept ? { defaultVisibility: ACCEPTED_VISIBILITY } : {}),
    shareDetailsByDefault: accept,
    sharingSetupAt,
  }

  try {
    await db
      .insert(calendarPrefs)
      // A NEW row takes the app's default awake hours, not the stale column
      // default (09:00-17:00); an existing row keeps its own hours.
      .values({
        userId,
        workingHoursStart: DEFAULT_WAKE_MINUTES,
        workingHoursEnd: DEFAULT_SLEEP_MINUTES,
        ...answer,
      })
      .onConflictDoUpdate({
        target: calendarPrefs.userId,
        set: { ...answer, updatedAt: sharingSetupAt },
      })
      .returning()
  } catch (error) {
    reportError(error)
    return { error: 'Failed to save your answer', code: 'failed' }
  }

  revalidatePath('/', 'layout')
  return { data: { accepted: accept, sharingSetupAt } }
}
