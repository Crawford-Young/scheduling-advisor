'use server'
import { auth } from '@/auth'
import type { DayEvent } from '@/components/chat/day-proposal-preview'
import { dayRangeSchema, weekRangeSchema, type DayRange } from '@/lib/chat/day-range'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { readEventsInRange } from '@/server/queries/events-in-range'

/**
 * Returns the authenticated user's events OVERLAPPING the browser's local day
 * `[dayStart, dayEnd)` (cybond-specs#9): starting before the range ends and
 * ending after it starts, so an event that began the previous evening counts,
 * all-day events included. The browser sends the range because only it knows
 * the viewer's zone (`localDayRange`). An event with no end counts when it
 * starts inside the range. Unauthenticated, rate-limited or invalid input
 * yields an empty array so the preview degrades silently and never blocks
 * approval.
 */
export async function getEventsForDay(range: DayRange): Promise<readonly DayEvent[]> {
  return (await eventsInRange(range, dayRangeSchema)) ?? []
}

/**
 * The same read over the first week of a habit proposal: one call for the whole
 * week, where a day at a time would spend the rate limit on one card.
 */
export async function getEventsForWeek(range: DayRange): Promise<readonly DayEvent[]> {
  return (await eventsInRange(range, weekRangeSchema)) ?? []
}

/**
 * The week the chat's schedule panel shows, read again after a confirmed card.
 * The panel replaces what it draws with the answer, so a call that reads nothing
 * (signed out, rate-limited, invalid) is null and never an empty week.
 */
export async function getPanelWeek(range: DayRange): Promise<readonly DayEvent[] | null> {
  return eventsInRange(range, weekRangeSchema)
}

// Not exported, so it is no endpoint: the caller's identity comes from the session here.
async function eventsInRange(
  range: DayRange,
  schema: typeof dayRangeSchema | typeof weekRangeSchema,
): Promise<readonly DayEvent[] | null> {
  const session = await auth()
  if (!session?.user?.id) return null

  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return null

  const parsed = schema.safeParse(range)
  if (!parsed.success) return null

  return readEventsInRange(session.user.id, parsed.data)
}
