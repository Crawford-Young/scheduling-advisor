'use server'
import { revalidatePath } from 'next/cache'
import { auth } from '@/auth'
import { db } from '@/db'
import { events } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { dropMarks } from '@/lib/edited-marks'
import { logger } from '@/lib/logger'
import { createEventSchema } from '@/lib/schemas/event'
import { z } from 'zod'
import { getSharingDefaults, resolveSharing } from '@/server/sharing-defaults'
import { capAtSources } from '@/server/duplicate-sharing'

type EventRow = (typeof events)['$inferSelect']
interface EventsCreated {
  readonly data: EventRow[]
}
interface Failure {
  readonly error: unknown
}
type CreateEventsResult = EventsCreated | Failure

// Cap a single bulk call — the mass tool is a convenience for "schedule this a
// few times", not a bulk-import endpoint. Kept module-private ('use server'
// files may export only async functions).
const MAX_BULK_EVENTS = 50

// Each element reuses the same validated one-off event contract as createEvent;
// the batch is an array of INDEPENDENT originals — there is deliberately no
// series/recurrence/group linkage between them (that model is dead).
const createEventsSchema = z.object({
  events: z.array(createEventSchema).min(1).max(MAX_BULK_EVENTS),
})

/**
 * Insert N independent event rows in one call. Backs Cy's mass-schedule tool
 * and the calendar's multi-event creates (cybond-specs#19): the Add dialog's
 * "Repeat on…" days and a Shift+drag across days. Identity is derived from
 * `auth()` (never a parameter) and every inserted row is stamped with that
 * userId — this is a client-callable POST.
 */
export async function createEvents(input: unknown): Promise<CreateEventsResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Too many requests' }

  const parsed = createEventsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const userId = session.user.id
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

  const inserted = await db.insert(events).values(rows).returning()

  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info({ userId, count: inserted.length }, 'Events created (bulk)')
  return { data: inserted }
}
