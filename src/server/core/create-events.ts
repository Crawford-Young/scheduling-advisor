import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/db'
import { events } from '@/db/schema'
import { dropMarks } from '@/lib/edited-marks'
import { logger } from '@/lib/logger'
import { createEventSchema } from '@/lib/schemas/event'
import { capAtSources } from '@/server/duplicate-sharing'
import { EVENT_ROW_COLUMNS, type EventRow } from '@/server/row-columns'
import { getSharingDefaults, resolveSharing } from '@/server/sharing-defaults'

// A plain module, never 'use server': the createEvents action hands it the
// session's id, Cy's createEvents tool the one its turn runs for
// (docs/agents/mcp-core.md).

export interface EventsCreated {
  readonly data: EventRow[]
}
export interface EventsNotCreated {
  readonly error: unknown
}
export type CreateEventsResult = EventsCreated | EventsNotCreated

// Cap a single bulk call — the mass tool is a convenience for "schedule this a
// few times", not a bulk-import endpoint.
const MAX_BULK_EVENTS = 50

// Each element reuses the same validated one-off event contract as createEvent;
// the batch is an array of INDEPENDENT originals — there is deliberately no
// series/recurrence/group linkage between them (that model is dead).
const createEventsSchema = z.object({
  events: z.array(createEventSchema).min(1).max(MAX_BULK_EVENTS),
})

/**
 * Validates `input` and inserts its N independent events, owned by `userId`,
 * in one statement. The caller has authenticated `userId` and run the limiter.
 */
export async function createEventsFor(userId: string, input: unknown): Promise<CreateEventsResult> {
  const parsed = createEventsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  // One prefs read for the whole batch: omitted visibility / location /
  // description flags follow the same defaults as createEvent (cybond-specs#8).
  const defaults = await getSharingDefaults(userId)

  // A Duplicate's copies (the calendar's several-day Duplicate) are then capped
  // at their source's current sharing, in one read for the batch.
  const capped = await capAtSources(
    userId,
    parsed.data.events.map((event) => ({
      event,
      sharing: resolveSharing(event, defaults),
      duplicateOf: event.duplicateOf,
    })),
  )

  const rows = capped.map(({ event, sharing }) => ({
    userId,
    ...sharing,
    title: event.title,
    description: event.description ?? null,
    location: event.location ?? null,
    startAt: event.startAt ? new Date(event.startAt) : null,
    endAt: event.endAt ? new Date(event.endAt) : null,
    allDay: event.allDay ?? false,
    color: event.color ?? null,
    tracked: event.tracked ?? false,
    weeklyTarget: event.weeklyTarget ?? null,
    fixed: event.fixed ?? false,
    remindMinutesBefore: event.remindMinutesBefore ?? null,
    // Strictly validated per row above; one invalid list rejects the batch.
    details: dropMarks(event.details ?? []),
  }))

  const inserted = await db.insert(events).values(rows).returning(EVENT_ROW_COLUMNS)

  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info({ userId, count: inserted.length }, 'Events created (bulk)')
  return { data: inserted }
}
