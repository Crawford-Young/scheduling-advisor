'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { calendarPrefs } from '@/db/schema'
import { ratelimit } from '@/lib/redis'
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

type SharingSetupResult = { data: SharingSetupAnswer } | { error: string }

/**
 * Records the answer to the one-time sharing setup step: sets
 * `shareDetailsByDefault` (and, on accept only, `defaultVisibility`), and
 * stamps `sharingSetupAt` so the step never shows again (server truth).
 * Upserts the prefs row, since a user who never saved Settings has none.
 */
export async function answerSharingSetup(input: unknown): Promise<SharingSetupResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id

  // An unreachable limiter (Upstash) must read as an error result, not an unhandled throw.
  let allowed: boolean
  try {
    allowed = (await ratelimit.limit(userId)).success
  } catch (error) {
    reportError(error)
    return { error: 'Failed to check the rate limit' }
  }
  if (!allowed) return { error: 'Too many requests' }

  const parsed = sharingSetupSchema.safeParse(input)
  if (!parsed.success) return { error: 'Invalid answer' }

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
    return { error: 'Failed to save your answer' }
  }

  revalidatePath('/', 'layout')
  return { data: { accepted: accept, sharingSetupAt } }
}
