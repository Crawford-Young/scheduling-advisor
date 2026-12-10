// The person's stored zone, `users.timezone` (#362): what the MCP and other
// server-side date logic read when no browser is asking. Pure and client-safe.
// A stored value is always a canonical IANA name, never a raw offset
// (`canonicalSeriesTimeZone`; the writer rules are in docs/agents/mcp-core.md).
import { z } from 'zod'
import { canonicalSeriesTimeZone } from '@/lib/schemas/series'
import { FALLBACK_TIME_ZONE, MAX_TIME_ZONE_LENGTH } from '@/lib/viewer-time-zone'

/** The `users.timezone` column default: a person who never set a zone. */
export const DEFAULT_USER_TIME_ZONE = FALLBACK_TIME_ZONE

/** The input of both time zone actions: one zone, stored in its canonical spelling. */
export const userTimeZoneSchema = z.strictObject({
  timeZone: z
    .string()
    .max(MAX_TIME_ZONE_LENGTH)
    .transform((value, ctx) => {
      const zone = canonicalSeriesTimeZone(value)
      if (zone === null) {
        ctx.addIssue({ code: 'custom', message: 'Invalid IANA time zone' })
        return z.NEVER
      }
      return zone
    }),
})

/**
 * The browser zone to store, or null: only while the stored zone is still the
 * default, and never the default itself or a value that names no zone.
 */
export function zoneToCapture(stored: string, browser: string | undefined): string | null {
  if (stored !== DEFAULT_USER_TIME_ZONE || browser === undefined) return null
  const zone = canonicalSeriesTimeZone(browser)
  return zone === DEFAULT_USER_TIME_ZONE ? null : zone
}

/** A stored value in its canonical spelling, or the default when it names no zone. */
export function storedUserTimeZone(value: string | undefined): string {
  return (value === undefined ? null : canonicalSeriesTimeZone(value)) ?? DEFAULT_USER_TIME_ZONE
}

/** The zones Settings offers: Intl's list in canonical spelling, UTC and `current`, sorted. */
export function timeZoneOptions(current: string): readonly string[] {
  const zones = new Set([DEFAULT_USER_TIME_ZONE, current])
  for (const zone of Intl.supportedValuesOf('timeZone')) {
    const canonical = canonicalSeriesTimeZone(zone)
    if (canonical !== null) zones.add(canonical)
  }
  return [...zones].sort()
}
