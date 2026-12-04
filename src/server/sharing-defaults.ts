// Plain module — deliberately NO 'use server' directive: `getSharingDefaults`
// takes a caller-supplied `userId`, so it must never be a client-callable
// endpoint. Import-only, from callers that already derived the id from
// `auth()` (the create actions) or from the route's authenticated session (the
// chat tools).
import { db } from '@/db'
import { calendarPrefs } from '@/db/schema'
import { eq } from 'drizzle-orm'
import type { Visibility } from '@/lib/schemas/visibility'

/** A user's create-time defaults, read from `calendarPrefs` once. */
export interface SharingDefaults {
  readonly visibility: Visibility
  /** Seeds `locationVisible`, `descriptionVisible` and each new block's `shared`. */
  readonly shareDetails: boolean
}

// No prefs row falls back to the most restrictive options (cybond-specs#8:
// events and their details are hidden by default).
export const FALLBACK_SHARING_DEFAULTS: SharingDefaults = {
  visibility: 'private',
  shareDetails: false,
}

const SINGLE_ROW_LIMIT = 1

/**
 * The user's `calendarPrefs.defaultVisibility` and `shareDetailsByDefault`,
 * or `FALLBACK_SHARING_DEFAULTS` when they have no prefs row. The single
 * source for every create path (`createEvent`, `createSeries`, Cy's bulk
 * `createEvents`), so all of them follow the user's setting the same way.
 */
export async function getSharingDefaults(userId: string): Promise<SharingDefaults> {
  const [prefs] = await db
    .select({
      defaultVisibility: calendarPrefs.defaultVisibility,
      shareDetailsByDefault: calendarPrefs.shareDetailsByDefault,
    })
    .from(calendarPrefs)
    .where(eq(calendarPrefs.userId, userId))
    .limit(SINGLE_ROW_LIMIT)
  if (prefs === undefined) return FALLBACK_SHARING_DEFAULTS
  return { visibility: prefs.defaultVisibility, shareDetails: prefs.shareDetailsByDefault }
}

/** Input fields a create path may leave out for the defaults to fill. */
export interface SharingInput {
  readonly visibility?: Visibility
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
}

/** The resolved fields a create path writes. */
export interface ResolvedSharing {
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
}

/** True when the input leaves at least one field for the defaults to fill. */
export function needsSharingDefaults(input: SharingInput): boolean {
  return (
    input.visibility === undefined ||
    input.locationVisible === undefined ||
    input.descriptionVisible === undefined
  )
}

/** Each omitted field from `defaults`; each supplied field wins on its own. */
export function resolveSharing(input: SharingInput, defaults: SharingDefaults): ResolvedSharing {
  return {
    visibility: input.visibility ?? defaults.visibility,
    locationVisible: input.locationVisible ?? defaults.shareDetails,
    descriptionVisible: input.descriptionVisible ?? defaults.shareDetails,
  }
}

/** `resolveSharing` for one create, reading the prefs only when a field was omitted. */
export async function resolveSharingFor(
  userId: string,
  input: SharingInput,
): Promise<ResolvedSharing> {
  const defaults = needsSharingDefaults(input)
    ? await getSharingDefaults(userId)
    : FALLBACK_SHARING_DEFAULTS
  return resolveSharing(input, defaults)
}
