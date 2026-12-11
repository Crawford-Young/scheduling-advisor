import { z } from 'zod'
import { visibilitySchema } from '@/lib/schemas/visibility'
import { updateEventSchema } from '@/lib/schemas/event'
import { wallClockSlotSchema } from '@/lib/schemas/series'

// Calendar multi-select actions (cybond-specs#19). Client-safe: the selection
// toolbar and the server actions share these shapes.

/**
 * Most events one bulk call may touch (#177). Each bulk write is ONE
 * statement, so the cap bounds the request, not round trips: far past any
 * week's selection, and a move's three binds stay far under Postgres' limit.
 */
export const MAX_BULK_EVENT_IDS = 500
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

// Millisecond ISO times only (Date#toISOString): Postgres would keep a finer
// time, which no Date the app reads back can represent.
const MOVE_TIME_PRECISION = 3
const moveTime = z.iso.datetime({ precision: MOVE_TIME_PRECISION })

const moveSchema = z
  .object({ id: z.uuid(), startAt: moveTime, endAt: moveTime })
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

/**
 * What "All in series" (cybond-specs#26 part 2) can carry from one edited
 * occurrence to the rest: the edit dialog's fields, never its time (the time
 * travels as a shift, below) and never tracking (a series setting).
 */
export const seriesOccurrenceFieldsSchema = updateEventSchema
  .pick({
    title: true,
    description: true,
    location: true,
    color: true,
    visibility: true,
    locationVisible: true,
    descriptionVisible: true,
    fixed: true,
    details: true,
    remindMinutesBefore: true,
  })
  .strict()

export type SeriesOccurrenceFields = z.infer<typeof seriesOccurrenceFieldsSchema>

/**
 * One occurrence's edit applied to it and its series' upcoming occurrences:
 * its new `startAt`/`endAt` (always together; `allDay` only with them) become
 * a wall-clock shift and a length, and/or `fields` are written as they are.
 * `wallClockSlot` (#616) is the slot a time typed in a spring-forward gap
 * stands for, sent only with a timed `startAt` and `allDay: false` said
 * outright (#631): the instants cannot read it.
 * The calendar sends it; the MCP tools build their input key by key and never do.
 */
export const updateSeriesOccurrencesSchema = z
  .object({
    eventId: z.uuid(),
    startAt: z.iso.datetime().optional(),
    endAt: z.iso.datetime().optional(),
    allDay: z.boolean().optional(),
    fields: seriesOccurrenceFieldsSchema.optional(),
    wallClockSlot: wallClockSlotSchema.optional(),
    allowFixed,
  })
  .strict()
  .refine((u) => (u.startAt === undefined) === (u.endAt === undefined), {
    message: 'startAt and endAt go together',
    path: ['endAt'],
  })
  .refine((u) => u.allDay === undefined || u.startAt !== undefined, {
    message: 'allDay needs startAt and endAt',
    path: ['allDay'],
  })
  .refine((u) => u.wallClockSlot === undefined || (u.startAt !== undefined && u.allDay === false), {
    message: 'wallClockSlot needs a timed startAt and endAt',
    path: ['wallClockSlot'],
  })
  .refine(
    (u) =>
      u.startAt === undefined ||
      u.endAt === undefined ||
      new Date(u.endAt).getTime() > new Date(u.startAt).getTime(),
    { message: 'endAt must be after startAt', path: ['endAt'] },
  )
  .refine((u) => u.startAt !== undefined || Object.keys(u.fields ?? {}).length > 0, {
    message: 'Nothing to change',
  })

export type UpdateSeriesOccurrences = z.infer<typeof updateSeriesOccurrencesSchema>

/** "All in series" refused: an occurrence other than the edited one is fixed. */
export const SERIES_FIXED_ERROR =
  'A fixed event in this series would move — change it individually or unfix it first'

/**
 * "All in series" refused: a monthly or yearly series moved to another day
 * (its rule cannot follow the moved occurrences exactly).
 */
export const SERIES_DAYS_ERROR =
  'This series repeats monthly or yearly — change its repeat rule on the Events page to move it to another day'

/** "All in series" write batch threw: neither the series row nor its occurrences changed. */
export const SERIES_EDIT_FAILED = "Couldn't update this series' events. Save again to retry."

/** A series delete's write threw (a deadlock with an import sync, say): nothing was deleted. */
export const SERIES_DELETE_FAILED = "Couldn't delete this series. Try again."

/** "All in series" changed the occurrences, but the series row's write failed. */
export const SERIES_UPDATE_ERROR =
  "Upcoming events changed, but the series couldn't be updated — events added later may not match"
