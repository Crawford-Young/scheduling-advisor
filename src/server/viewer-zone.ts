// Plain module — no 'use server' directive: import-only, from server
// components and route handlers. The `tz` cookie is user-controlled input,
// trusted for display and week bucketing only (#85).
import { cookies } from 'next/headers'
import { FALLBACK_TIME_ZONE, TIME_ZONE_COOKIE, namedTimeZone } from '@/lib/viewer-time-zone'

/**
 * The viewer's IANA zone from the `tz` cookie, validated, or null when absent,
 * invalid or a raw offset: a browser's first load, before `ViewerTimeZoneSync`
 * has written it. For what is better left out than worked out in the wrong zone.
 */
export async function getKnownViewerTimeZone(): Promise<string | null> {
  const cookieStore = await cookies()
  return namedTimeZone(cookieStore.get(TIME_ZONE_COOKIE)?.value)
}

/** As `getKnownViewerTimeZone`, or 'UTC' when the zone is not known. */
export async function getViewerTimeZone(): Promise<string> {
  return (await getKnownViewerTimeZone()) ?? FALLBACK_TIME_ZONE
}
