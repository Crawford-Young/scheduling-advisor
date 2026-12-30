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

interface CalendarPrefsSaved {
  readonly data: typeof calendarPrefs.$inferSelect
}
interface CalendarPrefsRefused {
  readonly error: unknown
}

/**
 * Saves the calendar settings in `input` and leaves every other column as it
 * is; answers with the stored row, so the caller can show what is there now. A
 * NEW row takes the app's awake hours when none are sent (the column defaults
 * are not the app's), and the column defaults for the rest, which are what
 * Settings shows while there is no row.
 *
 * The exported name is part of the action's id. A caller that sends fields its
 * person did not change must not be answered, so a change to what a call means
 * takes a new name: Next then refuses the old id and the tab says to reload.
 */
export async function saveCalendarPrefs(
  input: unknown,
): Promise<CalendarPrefsSaved | CalendarPrefsRefused> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  const parsed = updateWakeSleepSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const fields = parsed.data

  const [prefs] = await db
    .insert(calendarPrefs)
    .values({
      ...fields,
      userId: session.user.id,
      workingHoursStart: fields.workingHoursStart ?? DEFAULT_WAKE_MINUTES,
      workingHoursEnd: fields.workingHoursEnd ?? DEFAULT_SLEEP_MINUTES,
    })
    .onConflictDoUpdate({
      target: calendarPrefs.userId,
      set: { ...fields, updatedAt: new Date() },
    })
    .returning()

  // An upsert always returns its row.
  return { data: prefs! }
}

/**
 * The reminders master switch (cybond-specs#5). Only the server flag: the
 * Settings switch subscribes the device to push BEFORE turning it on, and
 * unsubscribes the device itself AFTER turning it off. Upserts, since a user
 * who never saved Settings has no prefs row; the new row takes the app's awake
 * hours, which are what they were shown.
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
      .values({
        userId,
        workingHoursStart: DEFAULT_WAKE_MINUTES,
        workingHoursEnd: DEFAULT_SLEEP_MINUTES,
        remindersEnabled,
      })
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
 * Settings Calendar section saves through `saveCalendarPrefs`, so the prefs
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
