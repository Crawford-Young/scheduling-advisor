// The viewer's IANA time zone, carried from the browser to the server in the
// `tz` cookie (#85). Pure and client-safe: the browser writer
// (`ViewerTimeZoneSync`) and the server reader (`getViewerTimeZone`) share
// the cookie name and the validation here.
//
// The cookie is user-controlled input. It is only ever used to bucket and
// display times ("this week", the chat context's dates), and it is never
// echoed raw: a value is either a zone Intl itself accepts, returned in the
// spelling Intl resolves, or the UTC fallback.

export const TIME_ZONE_COOKIE = 'tz'
export const FALLBACK_TIME_ZONE = 'UTC'
/** Longest accepted value. The longest IANA name is 32 characters. */
export const MAX_TIME_ZONE_LENGTH = 64
const SECONDS_PER_YEAR = 365 * 24 * 60 * 60

/**
 * The zone Intl resolves `value` to, or null when it names none. Intl is the
 * judge, not `Intl.supportedValuesOf('timeZone')`: that list holds one
 * spelling per zone and leaves out valid names (`Asia/Kolkata`, `US/Eastern`,
 * `Etc/UTC`, `GMT`). Intl reads a name in any letter case.
 */
export function resolveTimeZone(value: string | undefined): string | null {
  if (!value || value.length > MAX_TIME_ZONE_LENGTH) return null
  try {
    return new Intl.DateTimeFormat(undefined, { timeZone: value }).resolvedOptions().timeZone
  } catch {
    return null
  }
}

/** The zone Intl resolves `value` to, or the UTC fallback when it names none. */
export function resolveViewerTimeZone(value: string | undefined): string {
  return resolveTimeZone(value) ?? FALLBACK_TIME_ZONE
}

/** A zone name starts with a letter; Intl also reads a raw offset (`+05:30`), which is no name. */
export const ZONE_NAME_START = /^[A-Za-z]/

/**
 * The `tz` cookie's zone: as `resolveViewerTimeZone`, but a raw offset falls
 * back to UTC too, as the series and MCP inputs refuse it (#601). Stored
 * `users.timezone` rows keep reading an offset through `resolveViewerTimeZone`.
 */
export function resolveCookieTimeZone(value: string | undefined): string {
  return value !== undefined && ZONE_NAME_START.test(value)
    ? resolveViewerTimeZone(value)
    : FALLBACK_TIME_ZONE
}

/** The `document.cookie` assignment that stores `timeZone` site-wide for a year. */
export function timeZoneCookie(timeZone: string, secure: boolean): string {
  const cookie = `${TIME_ZONE_COOKIE}=${encodeURIComponent(timeZone)}; Path=/; Max-Age=${SECONDS_PER_YEAR}; SameSite=Lax`
  return secure ? `${cookie}; Secure` : cookie
}

/** The decoded `tz` value in a `document.cookie` string, or null when absent or garbled. */
export function readTimeZoneCookie(cookies: string): string | null {
  const prefix = `${TIME_ZONE_COOKIE}=`
  const entry = cookies
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
  if (entry === undefined) return null
  try {
    return decodeURIComponent(entry.slice(prefix.length))
  } catch {
    return null
  }
}
