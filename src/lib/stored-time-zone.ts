// The two UTC values of `users.timezone` (#362), and what the browser capture
// sends. Pure and light: `TimeZoneCapture` ships in every signed-in page's
// client bundle, so this module never imports zod or the series schemas.
import { FALLBACK_TIME_ZONE, resolveTimeZone } from '@/lib/viewer-time-zone'

/** The column default: a person who never set a zone. Only this one is captured over. */
export const DEFAULT_USER_TIME_ZONE = FALLBACK_TIME_ZONE

/** UTC the person picked in Settings: an alias of UTC the capture's guard never matches. */
export const CHOSEN_UTC_TIME_ZONE = 'Etc/UTC'

/** A zone name starts with a letter; a raw offset (`+02:00`) is never sent. */
const ZONE_NAME = /^[A-Za-z]/

/**
 * The browser zone to send, or null: only while the stored zone is still the
 * unset default, and never UTC itself or a value that names no zone. The
 * action stores the canonical spelling.
 */
export function zoneToCapture(stored: string, browser: string | undefined): string | null {
  if (stored !== DEFAULT_USER_TIME_ZONE) return null
  const zone = resolveTimeZone(browser)
  if (zone === null || !ZONE_NAME.test(zone)) return null
  return zone === DEFAULT_USER_TIME_ZONE ? null : zone
}
