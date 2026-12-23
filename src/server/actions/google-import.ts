'use server'
import { revalidatePath } from 'next/cache'
import { after } from 'next/server'
import { auth } from '@/auth'
import {
  restoreImportSchema,
  selectImportCalendarSchema,
  SETTINGS_MAX_DURATION_S,
  type GoogleImportActionError,
  type RefreshCalendarsResult,
  type RestoreImportResult,
  type SelectImportCalendarResult,
  type SyncLifetime,
  type SyncNowResult,
} from '@/lib/google-import'
import { PROVIDER_NAMES, type CalendarProvider } from '@/lib/calendar-provider'
import { googleErrorFields, isGoogleApiNotSetUp } from '@/lib/google-error'
import { importErrorFields } from '@/lib/import-error'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { checkRateLimit, type RateLimiter } from '@/lib/rate-limit-guard'
import { googleSyncNowRatelimit } from '@/lib/redis'
import {
  refreshImportCalendars,
  restoreImport,
  setImportCalendarSelected,
  type RefreshedCalendars,
} from '@/server/google-import/manage'
import { syncPickedCalendars, syncUserCalendars } from '@/server/google-import/runs'
import { CalendarNotConnectedError } from '@/server/services/errors'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function and no export takes a userId;
// the client supplies at most a calendar id (and, to pick one, a boolean),
// parsed by a strict schema, so an extra key such as a user id is refused. The cores (src/server/google-import,
// plain server-only) scope every statement to the session user, so another
// person's calendar id matches nothing. Google's and Outlook's calendars alike. Rate-limited, failing OPEN: not a Cy,
// AI or money path. Logs carry the user id, an error's class name and, for a
// provider's refusal, its HTTP status and allowlisted reason (importErrorFields)
// only, never the calendar id (the primary calendar's is the person's address)
// and never an error message (a statement's message holds its bound values).

interface SignedIn {
  readonly userId: string
}

/**
 * The session user's id, or the refusal: signed out or over the rate limit
 * (the shared one, or the action's own `limiter`).
 */
async function caller(limiter?: RateLimiter): Promise<SignedIn | GoogleImportActionError> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return { error: 'Sign in to continue', code: 'unauthorized' }
  if ((await checkRateLimit(userId, { limiter })) === 'limited') {
    return { error: 'Too many requests, try again shortly', code: 'rate_limited' }
  }
  return { userId }
}

/**
 * This Settings request's lifetime (#407 review): it began at `startedMs`, read
 * first thing in the action, and dies at the page's `maxDuration`, so its sync
 * rounds end their leases before then.
 */
function settingsLifetime(startedMs: number): SyncLifetime {
  return { startedMs, maxDurationS: SETTINGS_MAX_DURATION_S }
}

/**
 * "Sync now": syncs the caller's selected calendars, one at a time, before the
 * request's deadline, and returns the tally. A press costs up to 20 calendar
 * syncs, so it has its own, slower limiter (#407).
 */
export async function syncGoogleImportNow(): Promise<SyncNowResult> {
  const startedMs = Date.now()
  const who = await caller(googleSyncNowRatelimit)
  if ('error' in who) return who
  try {
    const tally = await syncUserCalendars(who.userId, settingsLifetime(startedMs))
    revalidatePath('/', 'layout')
    return { data: tally }
  } catch (err) {
    logger.error(
      {
        userId: who.userId,
        errorName: errorName(unwrapQueryError(err)),
        ...importErrorFields(err),
      },
      'Google import sync now failed',
    )
    return { error: 'Sync failed, try again', code: 'failed' }
  }
}

/**
 * Restore for one of the caller's calendars: clears what was deleted from it
 * (never a first-sync match, #406), so the next sync (a full list) imports
 * those items again.
 */
export async function restoreGoogleImport(input: unknown): Promise<RestoreImportResult> {
  const who = await caller()
  if ('error' in who) return who
  const parsed = restoreImportSchema.safeParse(input)
  if (!parsed.success) return { error: 'Choose a calendar', code: 'invalid' }
  try {
    await restoreImport(who.userId, parsed.data.calendarId, new Date())
  } catch (err) {
    logger.error(
      {
        userId: who.userId,
        errorName: errorName(unwrapQueryError(err)),
        ...importErrorFields(err),
      },
      'Google import restore failed',
    )
    return { error: 'Restore failed, try again', code: 'failed' }
  }
  revalidatePath('/settings')
  return { data: null }
}

/** What a refresh of each provider's calendar list says when there is nothing it may read. */
const NOT_CONNECTED: Readonly<Record<CalendarProvider, string>> = {
  google: 'Allow import from Google Calendar first',
  outlook: 'Connect Outlook Calendar first',
}

/**
 * Refreshes the caller's list of `provider`'s calendars into the picker: a new
 * primary calendar is pre-selected, every other new one is not, and a known one
 * keeps the caller's choice. A calendar it newly pre-selects starts its first
 * sync after the response, as a pick does. `not_connected` when the caller has
 * no connection the import can read; `not_set_up` when Google answers that its
 * Calendar API is off for Cybond (403 accessNotConfigured or SERVICE_DISABLED).
 */
async function refreshCalendars(provider: CalendarProvider): Promise<RefreshCalendarsResult> {
  const startedMs = Date.now()
  const who = await caller()
  if ('error' in who) return who
  let refreshed: RefreshedCalendars
  try {
    refreshed = await refreshImportCalendars(who.userId, new Date(), provider)
  } catch (err) {
    if (err instanceof CalendarNotConnectedError) {
      return { error: NOT_CONNECTED[provider], code: 'not_connected' }
    }
    logger.error(
      {
        userId: who.userId,
        errorName: errorName(unwrapQueryError(err)),
        ...importErrorFields(err),
      },
      `${PROVIDER_NAMES[provider]} import calendar refresh failed`,
    )
    if (isGoogleApiNotSetUp(googleErrorFields(err))) {
      return { error: "Google Calendar access isn't set up for Cybond yet.", code: 'not_set_up' }
    }
    return { error: 'Could not load your calendars, try again', code: 'failed' }
  }
  if (refreshed.newlySelected.length > 0) {
    syncAfterPick(who.userId, refreshed.newlySelected, settingsLifetime(startedMs))
  }
  revalidatePath('/settings')
  return { data: { calendars: refreshed.calendars } }
}

/** Refreshes the caller's Google calendar list. `not_connected` when the grant lacks the import scopes. */
export async function refreshGoogleImportCalendars(): Promise<RefreshCalendarsResult> {
  return refreshCalendars('google')
}

/** Refreshes the caller's Outlook calendar list (cybond-specs#62). `not_connected` also while Outlook is off. */
export async function refreshOutlookImportCalendars(): Promise<RefreshCalendarsResult> {
  return refreshCalendars('outlook')
}

/**
 * Picks or unpicks one of the caller's calendars. Deselect keeps every
 * imported row; reselect never brings back what the caller deleted or what the
 * first sync matched to their own event (docs/agents/google-import.md). A pick
 * starts that calendar's sync after the response: the on-read sync goes by the
 * newest run of any calendar, so without it a new pick could wait an hour. The
 * lease makes a concurrent run a skip, and the sync skips an unselected one.
 */
export async function setGoogleImportCalendarSelected(
  input: unknown,
): Promise<SelectImportCalendarResult> {
  const startedMs = Date.now()
  const who = await caller()
  if ('error' in who) return who
  const parsed = selectImportCalendarSchema.safeParse(input)
  if (!parsed.success) return { error: 'Choose a calendar', code: 'invalid' }
  try {
    await setImportCalendarSelected(
      who.userId,
      parsed.data.calendarId,
      parsed.data.selected,
      new Date(),
    )
  } catch (err) {
    logger.error(
      {
        userId: who.userId,
        errorName: errorName(unwrapQueryError(err)),
        ...importErrorFields(err),
      },
      'Google import calendar select failed',
    )
    return { error: 'Could not save your choice, try again', code: 'failed' }
  }
  if (parsed.data.selected) {
    syncAfterPick(who.userId, [parsed.data.calendarId], settingsLifetime(startedMs))
  }
  revalidatePath('/settings')
  return { data: null }
}

/**
 * Runs the calendars' first syncs after the response, as Sync now's bounded
 * round (`syncPickedCalendars`: one at a time, each lease ending at the picking
 * request's deadline, which `after()` dies at, #414). Never throws: a round
 * that throws is logged by its error's class name and Google's status and
 * reason only.
 */
function syncAfterPick(
  userId: string,
  calendarIds: readonly string[],
  lifetime: SyncLifetime,
): void {
  after(async () => {
    try {
      await syncPickedCalendars(userId, calendarIds, lifetime)
    } catch (err) {
      logger.error(
        { userId, errorName: errorName(unwrapQueryError(err)), ...importErrorFields(err) },
        'Google import first sync threw',
      )
    }
  })
}
