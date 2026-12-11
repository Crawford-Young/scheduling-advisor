// The person's stored zone, `users.timezone` (#362): what the MCP and other
// server-side date logic read when no browser is asking. Pure and client-safe.
// A stored value is always a canonical IANA name, never a raw offset
// (`canonicalSeriesTimeZone`; the writer rules are in docs/agents/mcp-core.md).
import { z } from 'zod'
import { canonicalSeriesTimeZone } from '@/lib/schemas/series'
import { MAX_TIME_ZONE_LENGTH, resolveTimeZone } from '@/lib/viewer-time-zone'
import { CHOSEN_UTC_TIME_ZONE, DEFAULT_USER_TIME_ZONE } from '@/lib/stored-time-zone'

/** The Settings value of a zone that was never set: the select shows its UTC placeholder. */
export const UNSET_TIME_ZONE = ''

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

/** What `setTimeZone` stores for a picked zone: a picked UTC is stored as `Etc/UTC`. */
export function storedZoneFor(zone: string): string {
  return zone === DEFAULT_USER_TIME_ZONE ? CHOSEN_UTC_TIME_ZONE : zone
}

/**
 * A stored value as the Settings select reads it: its canonical spelling (a
 * chosen `Etc/UTC` reads as `UTC`), or unset for the default `UTC` and a value
 * that names no zone, so picking UTC over the default is still a change. A raw
 * offset (only a hand-written row holds one) reads as Intl spells it, the zone
 * the MCP uses (#369); the select only lists it, as no action stores one.
 */
export function settingsTimeZone(value: string | undefined): string {
  if (value === undefined || value === DEFAULT_USER_TIME_ZONE) return UNSET_TIME_ZONE
  return canonicalSeriesTimeZone(value) ?? resolveTimeZone(value) ?? UNSET_TIME_ZONE
}

/** The zones Settings offers: Intl's list in canonical spelling, UTC and `current`, sorted. */
export function timeZoneOptions(current: string): readonly string[] {
  const zones = new Set([DEFAULT_USER_TIME_ZONE])
  if (current !== UNSET_TIME_ZONE) zones.add(current)
  for (const zone of Intl.supportedValuesOf('timeZone')) {
    const canonical = canonicalSeriesTimeZone(zone)
    if (canonical !== null) zones.add(canonical)
  }
  return [...zones].sort()
}
