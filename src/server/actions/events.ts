'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { events } from '@/db/schema'
import { and, eq } from 'drizzle-orm'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { createEventSchema, updateEventSchema, deleteEventSchema } from '@/lib/schemas/event'
import { resolveSharingFor } from '@/server/sharing-defaults'

type EventRow = (typeof events)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']
type EventActionResult = { data: EventRow } | { error: unknown }
type DeleteEventResult = { data: { success: boolean } } | { error: unknown }

const FIXED_EVENT_ERROR = 'This event is fixed'

function instantMs(value: Date | string | null): number | null {
  return value === null ? null : new Date(value).getTime()
}

// True when the payload changes the event's time: a provided startAt/endAt/
// allDay whose value differs from the stored one (an equal value is no change).
function changesTime(
  fields: {
    readonly startAt?: string | null
    readonly endAt?: string | null
    readonly allDay?: boolean
  },
  current: EventRow,
): boolean {
  return (
    (fields.startAt !== undefined && instantMs(fields.startAt) !== instantMs(current.startAt)) ||
    (fields.endAt !== undefined && instantMs(fields.endAt) !== instantMs(current.endAt)) ||
    (fields.allDay !== undefined && fields.allDay !== current.allDay)
  )
}

export async function createEvent(input: unknown): Promise<EventActionResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Too many requests' }

  const parsed = createEventSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const data = parsed.data
  const userId = session.user.id

  // Omitted visibility / location / description flags follow the caller's
  // calendarPrefs (cybond-specs#8), shared with createSeries and createEvents.
  const sharing = await resolveSharingFor(userId, data)

  // No server-side seeding here — a created event is a standalone/one-off
  // original; only generateEventsForSeries (src/server/generation.ts)
  // produces events from an event series' rule.
  const [event] = await db
    .insert(events)
    .values({
      userId,
      title: data.title,
      description: data.description ?? null,
      location: data.location ?? null,
      startAt: data.startAt ? new Date(data.startAt) : null,
      endAt: data.endAt ? new Date(data.endAt) : null,
      allDay: data.allDay ?? false,
      color: data.color ?? null,
      visibility: sharing.visibility,
      locationVisible: sharing.locationVisible,
      descriptionVisible: sharing.descriptionVisible,
      tracked: data.tracked ?? false,
      weeklyTarget: data.weeklyTarget ?? null,
      fixed: data.fixed ?? false,
      details: data.details ?? [],
      remindMinutesBefore: data.remindMinutesBefore ?? null,
    })
    .returning()

  if (!event) return { error: 'Insert failed' }

  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info({ userId, eventId: event.id }, 'Event created')
  return { data: event }
}

export async function updateEvent(input: unknown): Promise<EventActionResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Too many requests' }

  const parsed = updateEventSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { id, ...fields } = parsed.data
  const userId = session.user.id

  const [current] = await db
    .select()
    .from(events)
    .where(and(eq(events.id, id), eq(events.userId, userId)))
    .limit(1)

  if (!current) return { error: 'Not found' }

  // Fixed guard (cybond-specs#9): a fixed event's time can't change unless the
  // SAME call un-fixes it (the edit dialog's "turn Fixed off and move" save).
  // Cy calls this action too, so the guard lives here, not only in the client;
  // calendar moves/resizes are refused here as well (the library blocks them
  // client-side first via `locked`).
  if (current.fixed && fields.fixed !== false && changesTime(fields, current)) {
    return { error: FIXED_EVENT_ERROR }
  }

  // Merge-then-validate (A9 hardening): a partial payload can enforce field-level rules but not the
  // endAt>startAt cross-field invariant it can't see — e.g. an endAt-only
  // edit could otherwise invert a previously-valid row. Merge the input over
  // the stored row and re-validate the WHOLE object against the full create
  // schema BEFORE writing.
  const merged = {
    title: fields.title !== undefined ? fields.title : current.title,
    startAt:
      fields.startAt !== undefined ? fields.startAt : (current.startAt?.toISOString() ?? null),
    endAt: fields.endAt !== undefined ? fields.endAt : (current.endAt?.toISOString() ?? null),
    allDay: fields.allDay !== undefined ? fields.allDay : current.allDay,
    color: fields.color !== undefined ? fields.color : current.color,
    location: fields.location !== undefined ? fields.location : current.location,
    description: fields.description !== undefined ? fields.description : current.description,
  }

  const revalidated = createEventSchema.safeParse(merged)
  if (!revalidated.success) return { error: z.flattenError(revalidated.error) }

  // Events are independent originals — every field (including status/fixed)
  // is updatable directly on its own row, with NO grouped-edit guard and no
  // sibling lookup. Only explicitly-provided keys are written (undefined =
  // "leave unchanged"), so a partial payload from e.g. a fixed toggle never
  // clobbers unrelated fields.
  const updateValues: Partial<EventInsert> = { updatedAt: new Date() }
  if (fields.title !== undefined) updateValues.title = fields.title
  if (fields.description !== undefined) updateValues.description = fields.description
  if (fields.location !== undefined) updateValues.location = fields.location
  if (fields.startAt !== undefined) {
    updateValues.startAt = fields.startAt ? new Date(fields.startAt) : null
  }
  if (fields.endAt !== undefined) {
    updateValues.endAt = fields.endAt ? new Date(fields.endAt) : null
  }
  if (fields.allDay !== undefined) updateValues.allDay = fields.allDay
  if (fields.color !== undefined) updateValues.color = fields.color
  if (fields.visibility !== undefined) updateValues.visibility = fields.visibility
  if (fields.locationVisible !== undefined) updateValues.locationVisible = fields.locationVisible
  if (fields.descriptionVisible !== undefined) {
    updateValues.descriptionVisible = fields.descriptionVisible
  }
  if (fields.status !== undefined) updateValues.status = fields.status
  if (fields.fixed !== undefined) updateValues.fixed = fields.fixed
  if (fields.tracked !== undefined) updateValues.tracked = fields.tracked
  if (fields.weeklyTarget !== undefined) updateValues.weeklyTarget = fields.weeklyTarget
  // A details payload replaces the whole list; it was validated as a whole above.
  if (fields.details !== undefined) updateValues.details = fields.details
  if (fields.remindMinutesBefore !== undefined) {
    updateValues.remindMinutesBefore = fields.remindMinutesBefore
  }
  // Reminders (cybond-specs#5): a moved start or a new lead time re-arms the
  // reminder, so the sender (which only picks unsent rows) sends it again.
  const startMoved =
    fields.startAt !== undefined && instantMs(fields.startAt) !== instantMs(current.startAt)
  const leadChanged =
    fields.remindMinutesBefore !== undefined &&
    fields.remindMinutesBefore !== current.remindMinutesBefore
  if (startMoved || leadChanged) updateValues.reminderSentAt = null

  const [updated] = await db
    .update(events)
    .set(updateValues)
    .where(and(eq(events.id, id), eq(events.userId, userId)))
    .returning()

  if (!updated) return { error: 'Not found' }

  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info({ userId, eventId: id }, 'Event updated')
  return { data: updated }
}

export async function deleteEvent(input: unknown): Promise<DeleteEventResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Too many requests' }

  const parsed = deleteEventSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { id } = parsed.data
  const userId = session.user.id

  // Single-row delete — events carry no grouped-delete machinery.
  const deleted = await db
    .delete(events)
    .where(and(eq(events.id, id), eq(events.userId, userId)))
    .returning({ id: events.id })

  if (deleted.length === 0) return { error: 'Not found' }

  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info({ userId, eventId: id }, 'Event deleted')
  return { data: { success: true } }
}
