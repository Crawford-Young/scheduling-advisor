import { z } from 'zod'
import { visibilitySchema } from '@/lib/schemas/visibility'

// Calendar multi-select actions (cybond-specs#19). Client-safe: the selection
// toolbar and the server actions share these shapes.

/** Most events one bulk call may touch (a week of a busy calendar fits). */
export const MAX_BULK_EVENT_IDS = 50
const MAX_COLOR_LENGTH = 32

function unique(ids: readonly string[]): boolean {
  return new Set(ids).size === ids.length
}

const idsSchema = z
  .array(z.uuid())
  .min(1)
  .max(MAX_BULK_EVENT_IDS)
  .refine(unique, { message: 'Duplicate event id' })

// A stored-fixed row is refused unless the call says a person confirmed it.
const allowFixed = z.boolean().optional()

const moveSchema = z
  .object({ id: z.uuid(), startAt: z.iso.datetime(), endAt: z.iso.datetime() })
  .strict()
  .refine((m) => new Date(m.endAt).getTime() > new Date(m.startAt).getTime(), {
    message: 'endAt must be after startAt',
    path: ['endAt'],
  })

export const moveEventsSchema = z
  .object({
    moves: z
      .array(moveSchema)
      .min(1)
      .max(MAX_BULK_EVENT_IDS)
      .refine((moves) => unique(moves.map((m) => m.id)), { message: 'Duplicate event id' }),
    allowFixed,
  })
  .strict()

export type EventMove = z.infer<typeof moveSchema>

export const deleteEventsSchema = z.object({ ids: idsSchema, allowFixed }).strict()

/** The fields a selection can edit together: colour, visibility, fixed/flexible. */
export const sharedEventPatchSchema = z
  .object({
    color: z.string().max(MAX_COLOR_LENGTH).nullable().optional(),
    visibility: visibilitySchema.optional(),
    fixed: z.boolean().optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length > 0, { message: 'Nothing to change' })

export type SharedEventPatch = z.infer<typeof sharedEventPatchSchema>

export const editEventsSchema = z
  .object({ ids: idsSchema, patch: sharedEventPatchSchema, allowFixed })
  .strict()
