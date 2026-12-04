// Plain module — no 'use server' directive: import-only, from server
// components and route handlers. The `tz` cookie is user-controlled input,
// trusted for display and week bucketing only (#85).
import { cookies } from 'next/headers'
import { TIME_ZONE_COOKIE, resolveViewerTimeZone } from '@/lib/viewer-time-zone'

/** The viewer's IANA zone from the `tz` cookie, validated, or 'UTC' when absent or invalid. */
export async function getViewerTimeZone(): Promise<string> {
  const cookieStore = await cookies()
  return resolveViewerTimeZone(cookieStore.get(TIME_ZONE_COOKIE)?.value)
}
