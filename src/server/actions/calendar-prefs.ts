'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { calendarPrefs } from '@/db/schema'
import { ratelimit } from '@/lib/redis'
import { reportError } from '@/lib/report-error'
import { updateCalendarPrefsSchema, updateWakeSleepSchema } from '@/lib/schemas/calendar-prefs'

// Threat model: every export of a 'use server' file is a client-callable POST
// endpoint. Identity comes ONLY from auth() inside each function; inputs are
// strictly parsed, so a client can never name a user.

const remindersEnabledSchema = z.strictObject({ enabled: z.boolean() })

type RemindersEnabledResult = { data: { remindersEnabled: boolean } } | { error: string }

export async function upsertCalendarPrefs(input: unknown) {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  const parsed = updateCalendarPrefsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const [prefs] = await db
    .insert(calendarPrefs)
    .values({ userId: session.user.id, ...parsed.data })
    .onConflictDoUpdate({
      target: calendarPrefs.userId,
      set: { ...parsed.data, updatedAt: new Date() },
    })
    .returning()

  return { data: prefs }
}

export async function setCalendarWindow(input: unknown) {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  const parsed = updateWakeSleepSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const [prefs] = await db
    .insert(calendarPrefs)
    .values({
      userId: session.user.id,
      workingHoursStart: parsed.data.workingHoursStart,
      workingHoursEnd: parsed.data.workingHoursEnd,
      ...(parsed.data.dayOverrides !== undefined && { dayOverrides: parsed.data.dayOverrides }),
      ...(parsed.data.use24h !== undefined && { use24h: parsed.data.use24h }),
      ...(parsed.data.ttlDays !== undefined && { ttlDays: parsed.data.ttlDays }),
      ...(parsed.data.defaultVisibility !== undefined && {
        defaultVisibility: parsed.data.defaultVisibility,
      }),
      ...(parsed.data.shareDetailsByDefault !== undefined && {
        shareDetailsByDefault: parsed.data.shareDetailsByDefault,
      }),
    })
    .onConflictDoUpdate({
      target: calendarPrefs.userId,
      set: {
        workingHoursStart: parsed.data.workingHoursStart,
        workingHoursEnd: parsed.data.workingHoursEnd,
        ...(parsed.data.dayOverrides !== undefined && { dayOverrides: parsed.data.dayOverrides }),
        ...(parsed.data.use24h !== undefined && { use24h: parsed.data.use24h }),
        ...(parsed.data.ttlDays !== undefined && { ttlDays: parsed.data.ttlDays }),
        ...(parsed.data.defaultVisibility !== undefined && {
          defaultVisibility: parsed.data.defaultVisibility,
        }),
        ...(parsed.data.shareDetailsByDefault !== undefined && {
          shareDetailsByDefault: parsed.data.shareDetailsByDefault,
        }),
        updatedAt: new Date(),
      },
    })
    .returning()

  return { data: prefs }
}

/**
 * The reminders master switch (cybond-specs#5). Only the server flag: the
 * Settings switch subscribes the device to push BEFORE turning it on, and
 * turning it off leaves the device subscription alone. Upserts, since a user
 * who never saved Settings has no prefs row.
 */
export async function setRemindersEnabled(input: unknown): Promise<RemindersEnabledResult> {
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

  const parsed = remindersEnabledSchema.safeParse(input)
  if (!parsed.success) return { error: 'Invalid input' }
  const remindersEnabled = parsed.data.enabled

  try {
    await db
      .insert(calendarPrefs)
      .values({ userId, remindersEnabled })
      .onConflictDoUpdate({
        target: calendarPrefs.userId,
        set: { remindersEnabled, updatedAt: new Date() },
      })
      .returning()
  } catch (error) {
    reportError(error)
    return { error: 'Failed to save reminders' }
  }

  revalidatePath('/settings')
  return { data: { remindersEnabled } }
}
