import { z } from 'zod'
import { replaceEditedPlansSchema } from '@/lib/edited-plans'
import { STORABLE_YEAR_MESSAGE, hasStorableYear, instantSchema } from '@/lib/schemas/instant'
import { visibilitySchema } from '@/lib/schemas/visibility'
import { MAX_COLOR_LENGTH, MAX_DESCRIPTION_LENGTH, updateEventSchema } from '@/lib/schemas/event'
import { wallClockSlotSchema } from '@/lib/schemas/series'
import { dayVariantSchema } from '@/lib/schemas/series-variants'
import { upcomingSharingSchema } from '@/lib/schemas/upcoming-sharing'
import { timeSeenSchema } from '@/lib/time-changed'

// Calendar multi-select actions (cybond-specs#19). Client-safe: the selection
// toolbar and the server actions share these shapes.

/**
 * Most events one bulk call may touch (#177). Each bulk write is ONE
 * statement, so the cap bounds the request, not round trips: far past any
 * week's selection, and a move's three binds stay far under Postgres' limit.
 */
export const MAX_BULK_EVENT_IDS = 500

function unique(ids: readonly string[]): boolean {
  return new Set(ids).size === ids.length
}

export const bulkEventIdsSchema = z
  .array(z.uuid())
  .min(1)
  .max(MAX_BULK_EVENT_IDS)
  .refine(unique, { message: 'Duplicate event id' })

// A stored-fixed row is refused unless the call says a person confirmed it.
const allowFixed = z.boolean().optional()

// Millisecond ISO times only (Date#toISOString): Postgres would keep a finer
// time, which no Date the app reads back can represent.
const MOVE_TIME_PRECISION = 3
const moveTime = z.iso
  .datetime({ precision: MOVE_TIME_PRECISION, abort: true })
  .refine(hasStorableYear, { message: STORABLE_YEAR_MESSAGE })

const moveSchema = z
  .object({ id: z.uuid(), startAt: moveTime, endAt: moveTime, timeSeen: timeSeenSchema })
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

export const deleteEventsSchema = z.object({ ids: bulkEventIdsSchema, allowFixed }).strict()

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
  .object({ ids: bulkEventIdsSchema, patch: sharedEventPatchSchema, allowFixed })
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
    detailsSharedChanged: true,
    detailsBase: true,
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
    startAt: instantSchema.optional(),
    endAt: instantSchema.optional(),
    allDay: z.boolean().optional(),
    fields: seriesOccurrenceFieldsSchema.optional(),
    wallClockSlot: wallClockSlotSchema.optional(),
    timeSeen: timeSeenSchema,
    allowFixed,
    upcomingSharing: upcomingSharingSchema,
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
  // `detailsSharedChanged` and `detailsBase` are about `details`; they change nothing alone.
  .refine(
    (u) =>
      u.startAt !== undefined ||
      Object.keys(u.fields ?? {}).some(
        (key) => key !== 'detailsSharedChanged' && key !== 'detailsBase',
      ),
    { message: 'Nothing to change' },
  )

export type UpdateSeriesOccurrences = z.infer<typeof updateSeriesOccurrencesSchema>

/**
 * The series the page showed the edited event in (cybond-specs#57), sent beside
 * "All in series" and only compared with the stored one. A tab from before it
 * existed sends none.
 */
export const shownSeriesIdSchema = z.uuid().optional()

/**
 * "Every <Weekday>" (cybond-specs#46): one occurrence's title, description
 * and/or time, applied to its weekday alone. `wallClockSlot` (#616) is the
 * slot a time typed in a spring-forward gap stands for, as "All in series"
 * takes it; it needs the new `startAt` and `endAt`. `timeSeen` is the stored
 * time the form opened over, only compared.
 */
export const updateSeriesDaySchema = z
  .strictObject({
    eventId: z.uuid(),
    title: dayVariantSchema.shape.title,
    description: z.string().max(MAX_DESCRIPTION_LENGTH).nullable().optional(),
    startAt: instantSchema.optional(),
    endAt: instantSchema.optional(),
    wallClockSlot: wallClockSlotSchema.optional(),
    timeSeen: timeSeenSchema,
    allowFixed,
    replaceEditedPlans: replaceEditedPlansSchema,
  })
  .refine((u) => (u.startAt === undefined) === (u.endAt === undefined), {
    message: 'startAt and endAt go together',
    path: ['endAt'],
  })
  .refine((u) => u.wallClockSlot === undefined || u.startAt !== undefined, {
    message: 'wallClockSlot needs startAt and endAt',
    path: ['wallClockSlot'],
  })
  .refine(
    (u) =>
      u.startAt === undefined ||
      u.endAt === undefined ||
      new Date(u.endAt).getTime() > new Date(u.startAt).getTime(),
    { message: 'endAt must be after startAt', path: ['endAt'] },
  )
  .refine((u) => u.title !== undefined || u.description !== undefined || u.startAt !== undefined, {
    message: 'Nothing to change',
  })

/** "Every <Weekday>" refused: a monthly or yearly series has no weekday of its own. */
export const SERIES_DAY_FREQ_ERROR = 'Only a weekly or daily series can change one weekday'
/** "Every <Weekday>" refused: a new time on another local date than the edited event's. */
export const SERIES_DAY_CROSSING_ERROR =
  "A weekday's events stay on that day. Move this one on its own, or change the repeat days on the Events page."
/** "Every <Weekday>" refused: the event was moved on its own to a day the series skips. */
export const NOT_ON_SERIES_DAY = "This event isn't on one of its series' days"

/** "All in series" refused: an occurrence other than the edited one is fixed. */
export const SERIES_FIXED_ERROR =
  'A fixed event in this series would move — change it individually or unfix it first'

/**
 * "All in series" refused: a monthly or yearly series moved to another day
 * (its rule cannot follow the moved occurrences exactly).
 */
export const SERIES_DAYS_ERROR =
  'This series repeats monthly or yearly — change its repeat rule on the Events page to move it to another day'

/**
 * "All in series" refused: an event of a series with day variants
 * (cybond-specs#46) moved to another day.
 */
export const SERIES_VARIANT_DAYS_ERROR =
  "Some days of this series have their own time or title, so its events can't move to another day together. Move them one at a time, or change the repeat days on the Events page."

/**
 * "All in series" refused: the event stays on its day, but the same shift
 * would take one weekday's own time, or the series', past midnight
 * (cybond-specs#46).
 */
export const SERIES_VARIANT_SLOT_ERROR =
  "This move would push some of this series' events past midnight onto another day. Move them one at a time, or change their times on the Events page."

/** "All in series" write batch threw: neither the series row nor its occurrences changed. */
export const SERIES_EDIT_FAILED = "Couldn't update this series' events. Save again to retry."

/** A series save's write threw, or lost to a session changed meanwhile: nothing was written. */
export const OCCURRENCES_UPDATE_ERROR =
  "Couldn't update this series' upcoming events. Save again to retry."

/** A series delete's write threw (a deadlock with an import sync, say): nothing was deleted. */
export const SERIES_DELETE_FAILED = "Couldn't delete this series. Try again."

/**
 * A series delete took its upcoming events, but the series row's own DELETE
 * was refused: an occurrence was made fixed between the two (#281).
 */
export const SERIES_PARTLY_DELETED =
  "This series' upcoming events were deleted, but the series was kept because one of its events is fixed."
