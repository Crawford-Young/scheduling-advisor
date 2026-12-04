'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, calendarPrefs } from '@/db/schema'
import { and, eq } from 'drizzle-orm'
import { ratelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { createEventSchema, updateEventSchema, deleteEventSchema } from '@/lib/schemas/event'
import type { Visibility } from '@/lib/schemas/visibility'

type EventRow = (typeof events)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']
type EventActionResult = { data: EventRow } | { error: unknown }
type DeleteEventResult = { data: { success: boolean } } | { error: unknown }

// No calendarPrefs row (or a row whose defaultVisibility somehow reads
// undefined) falls back to the most restrictive option.
const FALLBACK_VISIBILITY: Visibility = 'private'

// Default-visibility cascade (V3): a create payload that omits `visibility`
// falls back to the caller's `calendarPrefs.defaultVisibility`, or
// `FALLBACK_VISIBILITY` when the caller has no prefs row at all. Module-private
// (duplicated in series.ts, not imported: a 'use server' file exports only
// async actions).
async function resolveDefaultVisibility(userId: string): Promise<Visibility> {
  const [prefs] = await db
    .select({ defaultVisibility: calendarPrefs.defaultVisibility })
    .from(calendarPrefs)
    .where(eq(calendarPrefs.userId, userId))
    .limit(1)
  return prefs?.defaultVisibility ?? FALLBACK_VISIBILITY
}

export async function createEvent(input: unknown): Promise<EventActionResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  const { success } = await ratelimit.limit(session.user.id)
  if (!success) return { error: 'Too many requests' }

  const parsed = createEventSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const data = parsed.data
  const userId = session.user.id

  const visibility = data.visibility ?? (await resolveDefaultVisibility(userId))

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
      visibility,
      tracked: data.tracked ?? false,
      weeklyTarget: data.weeklyTarget ?? null,
      details: data.details ?? [],
    })
    .returning()

  if (!event) return { error: 'Insert failed' }

  revalidatePath('/calendar')
  revalidatePath('/habits')
  logger.info({ userId, eventId: event.id }, 'Event created')
  return { data: event }
}

export async function updateEvent(input: unknown): Promise<EventActionResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  const { success } = await ratelimit.limit(session.user.id)
  if (!success) return { error: 'Too many requests' }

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

  // Events are independent originals — every field (including status/locked)
  // is updatable directly on its own row, with NO grouped-edit guard and no
  // sibling lookup. Only explicitly-provided keys are written (undefined =
  // "leave unchanged"), so a partial payload from e.g. a lock toggle never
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
  if (fields.status !== undefined) updateValues.status = fields.status
  if (fields.locked !== undefined) updateValues.locked = fields.locked
  if (fields.tracked !== undefined) updateValues.tracked = fields.tracked
  if (fields.weeklyTarget !== undefined) updateValues.weeklyTarget = fields.weeklyTarget
  // A details payload replaces the whole list; it was validated as a whole above.
  if (fields.details !== undefined) updateValues.details = fields.details

  const [updated] = await db
    .update(events)
    .set(updateValues)
    .where(and(eq(events.id, id), eq(events.userId, userId)))
    .returning()

  if (!updated) return { error: 'Not found' }

  revalidatePath('/calendar')
  revalidatePath('/habits')
  logger.info({ userId, eventId: id }, 'Event updated')
  return { data: updated }
}

export async function deleteEvent(input: unknown): Promise<DeleteEventResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  const { success } = await ratelimit.limit(session.user.id)
  if (!success) return { error: 'Too many requests' }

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
  revalidatePath('/habits')
  logger.info({ userId, eventId: id }, 'Event deleted')
  return { data: { success: true } }
}
