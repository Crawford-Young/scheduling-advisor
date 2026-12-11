'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { calendarPrefs } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'
import { updateCalendarPrefsSchema, updateWakeSleepSchema } from '@/lib/schemas/calendar-prefs'
import { visibilitySchema, type Visibility } from '@/lib/schemas/visibility'
import { DEFAULT_SLEEP_MINUTES, DEFAULT_WAKE_MINUTES } from '@/lib/calendar-windows'

// Threat model: every export of a 'use server' file is a client-callable POST
// endpoint. Identity comes ONLY from auth() inside each function; inputs are
// strictly parsed, so a client can never name a user.

const remindersEnabledSchema = z.strictObject({ enabled: z.boolean() })

interface Refused {
  readonly error: string
}
interface RemindersEnabledSet {
  readonly data: { readonly remindersEnabled: boolean }
}
type RemindersEnabledResult = RemindersEnabledSet | Refused

// One field per save: the Me tab's controls apply at once (cybond-specs#17).
const sharingDefaultsSchema = z
  .strictObject({
    defaultVisibility: visibilitySchema.optional(),
    shareDetailsByDefault: z.boolean().optional(),
  })
  .refine((d) => d.defaultVisibility !== undefined || d.shareDetailsByDefault !== undefined)

interface SharingDefaults {
  readonly defaultVisibility?: Visibility
  readonly shareDetailsByDefault?: boolean
}

interface SharingDefaultsSet {
  readonly data: SharingDefaults
}

export type SharingDefaultsResult = SharingDefaultsSet | Refused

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
 * unsubscribes the device itself AFTER turning it off. Upserts, since a user
 * who never saved Settings has no prefs row.
 */
export async function setRemindersEnabled(input: unknown): Promise<RemindersEnabledResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id

  // The shared guard fails OPEN (saving your own flag is not AI or money work).
  if ((await checkRateLimit(userId)) === 'limited') return { error: 'Too many requests' }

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
  } catch (error) {
    reportError(error)
    return { error: 'Failed to save reminders' }
  }

  revalidatePath('/settings')
  return { data: { remindersEnabled } }
}

/**
 * The Me tab's "What friends see" controls (cybond-specs#17): writes ONLY
 * `defaultVisibility` and/or `shareDetailsByDefault`, the same columns the
 * Settings Calendar section saves through `setCalendarWindow`, so the prefs
 * row stays the one source of truth. Never touches the awake hours: a NEW
 * row takes the app's defaults, as `answerSharingSetup` does. Rate-limited
 * (fails open), strict input, `{data}|{error}`, never throws.
 */
export async function setSharingDefaults(input: unknown): Promise<SharingDefaultsResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id

  if ((await checkRateLimit(userId)) === 'limited') return { error: 'Too many requests' }

  const parsed = sharingDefaultsSchema.safeParse(input)
  if (!parsed.success) return { error: 'Invalid input' }
  const fields: SharingDefaults = {
    ...(parsed.data.defaultVisibility !== undefined && {
      defaultVisibility: parsed.data.defaultVisibility,
    }),
    ...(parsed.data.shareDetailsByDefault !== undefined && {
      shareDetailsByDefault: parsed.data.shareDetailsByDefault,
    }),
  }

  try {
    await db
      .insert(calendarPrefs)
      .values({
        userId,
        workingHoursStart: DEFAULT_WAKE_MINUTES,
        workingHoursEnd: DEFAULT_SLEEP_MINUTES,
        ...fields,
      })
      .onConflictDoUpdate({
        target: calendarPrefs.userId,
        set: { ...fields, updatedAt: new Date() },
      })
  } catch (error) {
    reportError(error)
    return { error: 'Failed to save sharing defaults' }
  }

  revalidatePath('/', 'layout')
  return { data: fields }
}
