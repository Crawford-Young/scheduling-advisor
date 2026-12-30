import { z } from 'zod'
import { instantSchema } from '@/lib/schemas/instant'
import {
  detailVisibilityShape,
  duplicateSourceShape,
  visibilitySchema,
} from '@/lib/schemas/visibility'
import { trackingShape } from '@/lib/schemas/tracking'
import { timeSeenSchema } from '@/lib/time-changed'
import { reminderShape } from '@/lib/schemas/reminders'
import {
  detailBlocksSchema,
  detailsBaseSchema,
  sharedChangedSchema,
} from '@/lib/schemas/detail-blocks'

export const MAX_TITLE_LENGTH = 200
export const MAX_COLOR_LENGTH = 32
export const MAX_LOCATION_LENGTH = 200
export const MAX_DESCRIPTION_LENGTH = 2000

export const eventStatusSchema = z.enum(['pending', 'completed'])

/** An event's fields, each on its own: `createEventSchema` without the end-after-start rule. */
export const eventFieldsSchema = z.object({
  title: z.string().min(1, 'Title required').max(MAX_TITLE_LENGTH),
  startAt: instantSchema.nullable().optional(),
  endAt: instantSchema.nullable().optional(),
  allDay: z.boolean().optional(),
  color: z.string().max(MAX_COLOR_LENGTH).nullable().optional(),
  visibility: visibilitySchema.optional(),
  location: z.string().max(MAX_LOCATION_LENGTH).nullable().optional(),
  description: z.string().max(MAX_DESCRIPTION_LENGTH).nullable().optional(),
  ...detailVisibilityShape,
  ...trackingShape,
  // Fixed (cybond-specs#9): can't be moved or resized. `updateEvent` refuses a
  // time change on a fixed row unless the same call sets `fixed: false`.
  fixed: z.boolean().optional(),
  details: detailBlocksSchema.optional(),
  // Reminder lead time (cybond-specs#5); null = no reminder.
  ...reminderShape,
})

// An event's end must land strictly after its start. Either side missing
// (null/omitted — an unscheduled or all-day event) skips the check; only a
// PAIR of real instants is cross-validated.
function endAfterStart(d: {
  readonly startAt?: string | null
  readonly endAt?: string | null
}): boolean {
  if (!d.startAt || !d.endAt) return true
  return new Date(d.endAt).getTime() > new Date(d.startAt).getTime()
}

// Only a create is a Duplicate: the update shapes below derive from the base.
export const createEventSchema = eventFieldsSchema
  .extend(duplicateSourceShape)
  .extend({
    // A client that may send the create again names the event once and sends the
    // same id each time, so a repeat meets its own row (`createEventFor`).
    id: z.uuid().optional(),
  })
  .refine(endAfterStart, {
    message: 'endAt must be after startAt',
    path: ['endAt'],
  })

export type CreateEvent = z.infer<typeof createEventSchema>

// NOTE: no cross-field refine here — a partial update can't see the stored
// counterpart of a one-sided edit (e.g. an endAt-only payload). Cross-field
// enforcement for updates is merge-then-validate in `updateEventFor`
// (`src/server/core/events.ts`): it fetches the current row, merges the
// partial input and re-validates the WHOLE merged object before writing,
// against `createEventSchema` when the time changes, else `eventFieldsSchema`.
export const updateEventSchema = eventFieldsSchema.partial().extend({
  id: z.uuid(),
  status: eventStatusSchema.optional(),
  detailsSharedChanged: sharedChangedSchema.optional(),
  detailsBase: detailsBaseSchema.optional(),
  // The stored time the edit form opened over: compared, never written.
  timeSeen: timeSeenSchema,
})

export type UpdateEvent = z.infer<typeof updateEventSchema>

/** The caps and formats an update holds each sent field to, before it merges them (updateEventFor). */
export const eventChangeSchema = updateEventSchema.omit({
  id: true,
  detailsSharedChanged: true,
  detailsBase: true,
  timeSeen: true,
})

export const deleteEventSchema = z.object({
  id: z.uuid(),
})

export type DeleteEvent = z.infer<typeof deleteEventSchema>
