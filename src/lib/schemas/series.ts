import { z } from 'zod'
import { replaceEditedPlansSchema } from '@/lib/edited-plans'
import {
  detailVisibilityShape,
  duplicateSourceShape,
  visibilitySchema,
} from '@/lib/schemas/visibility'
import {
  MAX_COLOR_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_LOCATION_LENGTH,
  MAX_TITLE_LENGTH,
} from '@/lib/schemas/event'
import {
  detailBlocksSchema,
  detailsBaseSchema,
  sharedChangedSchema,
} from '@/lib/schemas/detail-blocks'
import { storableDateSchema } from '@/lib/schemas/instant'
import { trackingShape } from '@/lib/schemas/tracking'
import { reminderShape } from '@/lib/schemas/reminders'
import { upcomingSharingSchema } from '@/lib/schemas/upcoming-sharing'
import {
  MAX_DAY_VARIANTS,
  MAX_START_MINUTES,
  MAX_WEEKDAY,
  MIN_START_MINUTES,
  MIN_WEEKDAY,
  dayVariantSchema,
  dayVariantsSchema,
  seriesSlotsSchema,
  sentDayVariantsSchema,
} from '@/lib/schemas/series-variants'
import { ruleWeekdays, slotClash, slotDays } from '@/lib/series-slots'
import { ZONE_NAME_START, resolveTimeZone } from '@/lib/viewer-time-zone'

// Day-of-month for monthly day-mode and yearly rules; clamped to short months
// at generation time (31 → 30/28), so the schema only bounds the raw input.
const MIN_DAY_OF_MONTH = 1
const MAX_DAY_OF_MONTH = 31

// Monthly nth-weekday ordinal: 1st–4th occurrence, or -1 for the last.
const MIN_NTH_ORDINAL = 1
const MAX_NTH_ORDINAL = 4
const LAST_NTH_ORDINAL = -1

// Calendar month, 1 = January … 12 = December.
const MIN_MONTH = 1
const MAX_MONTH = 12

// A slot typed on the wall clock (#616) lasts at most one day (#631); the
// rule's own `durationMin` (createSeries) keeps no upper bound.
const MINUTES_PER_DAY = 24 * 60
const MAX_SLOT_DURATION_MIN = MINUTES_PER_DAY

// Longest real IANA zone id ("America/Argentina/Buenos_Aires") is 32 chars; 64
// leaves headroom while rejecting obviously-garbage input.
const MAX_TIME_ZONE_LENGTH = 64

// Node's ICU resolves some zones to a pre-rename spelling that a Postgres built
// on a tzdata without the backward links refuses (`time zone "Asia/Calcutta"
// not recognized`). Each maps to the current IANA name, which every tzdata
// knows. The four POSIX-rule names became links to these cities in tzdata
// 2024b, and a Postgres on a newer tzdata has no `EST5EDT`. The integration
// suite checks every value `Intl.supportedValuesOf` lists, mapped, against
// `pg_timezone_names`.
const CURRENT_ZONE_NAME: Readonly<Record<string, string>> = {
  CST6CDT: 'America/Chicago',
  EST5EDT: 'America/New_York',
  MST7MDT: 'America/Denver',
  PST8PDT: 'America/Los_Angeles',
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
}

/**
 * The zone spelling a series stores: the name `resolveTimeZone` returns, in its
 * current IANA spelling, or null for a raw offset or anything Intl refuses.
 * Postgres refuses a raw offset ("-0500", "+02:00") or reads it with the
 * opposite sign (#299), so `ZONE_NAME_START` guards both input and output.
 * Pure: it never asks a database. Intl's resolved names are IANA names, and
 * `AT TIME ZONE` reads an IANA name the same way Intl does.
 */
export function canonicalSeriesTimeZone(value: string): string | null {
  if (!ZONE_NAME_START.test(value)) return null
  const resolved = resolveTimeZone(value)
  if (resolved === null || !ZONE_NAME_START.test(resolved)) return null
  return CURRENT_ZONE_NAME[resolved] ?? resolved
}

// IANA time zone the series' start time is local wall-clock in. Nullish on the
// row; a null/omitted timeZone falls back to UTC day math in generation.
const timeZoneSchema = z
  .string()
  .min(1)
  .max(MAX_TIME_ZONE_LENGTH)
  .transform((value, ctx) => {
    const zone = canonicalSeriesTimeZone(value)
    if (zone === null) {
      ctx.addIssue({ code: 'custom', message: 'Invalid IANA time zone' })
      return z.NEVER
    }
    return zone
  })

export const seriesFreqSchema = z.enum(['daily', 'weekly', 'monthly', 'yearly'])
export type SeriesFreq = z.infer<typeof seriesFreqSchema>

const seriesBaseShape = z.object({
  title: z.string().min(1, 'Title required').max(MAX_TITLE_LENGTH),
  description: z.string().max(MAX_DESCRIPTION_LENGTH).nullable().optional(),
  location: z.string().max(MAX_LOCATION_LENGTH).nullable().optional(),
  color: z.string().max(MAX_COLOR_LENGTH).nullable().optional(),
  visibility: visibilitySchema.optional(),
  // Fill fields like visibility (cybond-specs#8).
  ...detailVisibilityShape,
  ...trackingShape,
  // Fill field like title/visibility: stamped onto each generated occurrence.
  details: detailBlocksSchema.optional(),
  // Fixed (cybond-specs#9) — a fill field, never generation-affecting.
  fixed: z.boolean().optional(),
  // Reminder lead time (cybond-specs#5) — a fill field like tracking.
  ...reminderShape,
  freq: seriesFreqSchema,
  weekdays: z.array(z.number().int().min(MIN_WEEKDAY).max(MAX_WEEKDAY)).nonempty().optional(),
  dayOfMonth: z.number().int().min(MIN_DAY_OF_MONTH).max(MAX_DAY_OF_MONTH).optional(),
  nthOrdinal: z
    .union([
      z.literal(LAST_NTH_ORDINAL),
      z.number().int().min(MIN_NTH_ORDINAL).max(MAX_NTH_ORDINAL),
    ])
    .optional(),
  nthWeekday: z.number().int().min(MIN_WEEKDAY).max(MAX_WEEKDAY).optional(),
  month: z.number().int().min(MIN_MONTH).max(MAX_MONTH).optional(),
  // Extra times a day (cybond-specs#58) and per-weekday overrides of any of a
  // day's times (cybond-specs#46): weekly and daily rules only.
  slots: seriesSlotsSchema.optional(),
  dayVariants: dayVariantsSchema.optional(),
  startMinutes: z.number().int().min(MIN_START_MINUTES).max(MAX_START_MINUTES),
  durationMin: z.number().int().positive(),
  timeZone: timeZoneSchema.nullable().optional(),
  until: storableDateSchema.nullable().optional(),
  // Not itself a column: createSeries stores it as `startsAt` (a rule edit never
  // regenerates before its local day, #202) and uses it to seed
  // `generatedThrough` so generation begins AT the anchor, not today.
  anchorStartAt: storableDateSchema.optional(),
})

type SeriesBase = z.infer<typeof seriesBaseShape>

/** Two times of one series that would start at the same moment of one day. */
export const SERIES_SLOT_CLASH_ERROR =
  'Two times of this series start together on the same day. Change one of them.'

/**
 * A rule's slot as typed (#616): "All in series" sends it beside a time typed
 * in a spring-forward gap, its start bounded as the rule's own `startMinutes`
 * and its length to one day (#631).
 */
export const wallClockSlotSchema = seriesBaseShape
  .pick({ startMinutes: true })
  .extend({ durationMin: z.number().int().positive().max(MAX_SLOT_DURATION_MIN) })
  .strict()
  .readonly()

type Reject = (path: keyof SeriesBase, message: string) => void

// Extra times (cybond-specs#58): on the rule's own days, every variant that
// names one names a time of its day, and no two of a day start together.
function refineSlots(data: SeriesBase, reject: Reject): void {
  const { slots = [], dayVariants = [] } = data
  if (slots.length === 0 && dayVariants.every((variant) => variant.slot === undefined)) return
  if (data.freq !== 'weekly' && data.freq !== 'daily') {
    if (slots.length > 0) reject('slots', 'Only weekly and daily series take several times a day')
    return
  }
  const rule = { ...data, weekdays: data.weekdays ?? null, slots, dayVariants }
  const days = new Set(ruleWeekdays(rule))
  if (slots.some((slot) => slot.weekdays?.some((day) => !days.has(day)))) {
    reject('slots', 'A time must be on one of the series weekdays')
  }
  const named = dayVariants.filter((variant) => variant.slot !== undefined)
  if (named.some(({ weekday, slot }) => !slotDays(rule, slot!).includes(weekday))) {
    reject('dayVariants', 'A day variant must be for a time the series has that day')
  }
  if (slotClash(rule) !== null) reject('slots', SERIES_SLOT_CLASH_ERROR)
}

// Enforce per-freq field validity — fields belonging to another frequency are
// rejected outright, so a stored rule is unambiguous.
function refineFreqFields(data: SeriesBase, ctx: z.RefinementCtx): void {
  const { freq, weekdays, dayOfMonth, nthOrdinal, nthWeekday, month, dayVariants = [] } = data
  const reject: Reject = (path, message) => {
    ctx.addIssue({ code: 'custom', message, path: [path] })
  }

  // An empty list is every rule's default; entries need a weekly or daily rule,
  // and a weekly one only on its own weekdays (unchecked while weekdays is
  // missing, which is reported below on its own).
  if (dayVariants.length > 0 && freq !== 'weekly' && freq !== 'daily') {
    reject('dayVariants', 'Only weekly and daily series take day variants')
  }
  if (freq === 'weekly' && weekdays !== undefined) {
    const ruleDays = new Set<number>(weekdays)
    if (dayVariants.some((variant) => !ruleDays.has(variant.weekday))) {
      reject('dayVariants', 'A day variant must be one of the series weekdays')
    }
  }

  refineSlots(data, reject)

  switch (freq) {
    case 'daily': {
      if (weekdays !== undefined) reject('weekdays', 'Daily series take no weekdays')
      if (dayOfMonth !== undefined) reject('dayOfMonth', 'Daily series take no dayOfMonth')
      if (nthOrdinal !== undefined) reject('nthOrdinal', 'Daily series take no nthOrdinal')
      if (nthWeekday !== undefined) reject('nthWeekday', 'Daily series take no nthWeekday')
      if (month !== undefined) reject('month', 'Daily series take no month')
      break
    }
    case 'weekly': {
      if (weekdays === undefined) reject('weekdays', 'Weekly series require weekdays')
      if (dayOfMonth !== undefined) reject('dayOfMonth', 'Weekly series take no dayOfMonth')
      if (nthOrdinal !== undefined) reject('nthOrdinal', 'Weekly series take no nthOrdinal')
      if (nthWeekday !== undefined) reject('nthWeekday', 'Weekly series take no nthWeekday')
      if (month !== undefined) reject('month', 'Weekly series take no month')
      break
    }
    case 'monthly': {
      const hasDayMode = dayOfMonth !== undefined
      const hasNthMode = nthOrdinal !== undefined && nthWeekday !== undefined
      const partialNth = (nthOrdinal !== undefined) !== (nthWeekday !== undefined)
      if (hasDayMode && hasNthMode) {
        reject('dayOfMonth', 'Monthly series use either dayOfMonth or nth-weekday, not both')
      }
      if (!hasDayMode && !hasNthMode) {
        reject('dayOfMonth', 'Monthly series require a dayOfMonth or an nth-weekday pair')
      }
      if (partialNth) {
        reject('nthOrdinal', 'Monthly nth-weekday mode needs both nthOrdinal and nthWeekday')
      }
      if (weekdays !== undefined) reject('weekdays', 'Monthly series take no weekdays')
      if (month !== undefined) reject('month', 'Monthly series take no month')
      break
    }
    case 'yearly': {
      if (month === undefined) reject('month', 'Yearly series require a month')
      if (dayOfMonth === undefined) reject('dayOfMonth', 'Yearly series require a dayOfMonth')
      if (weekdays !== undefined) reject('weekdays', 'Yearly series take no weekdays')
      if (nthOrdinal !== undefined) reject('nthOrdinal', 'Yearly series take no nthOrdinal')
      if (nthWeekday !== undefined) reject('nthWeekday', 'Yearly series take no nthWeekday')
      break
    }
  }
}

// `id` (#646): the client names the new series once per open dialog and sends
// the same id on a retry, so a create whose reply was lost after it committed
// meets its own row instead of storing a second series. Absent, the core mints one.
export const createSeriesSchema = seriesBaseShape
  .extend({ id: z.uuid().optional() })
  .superRefine(refineFreqFields)
export type CreateSeries = z.infer<typeof createSeriesSchema>

// Partial base + id — the action merges onto the fetched row and revalidates
// against the full createSeriesSchema, so the per-freq rules apply post-merge.
// `usesGear` (#758, the "Uses gear" switch) is an edit-only field: a new series
// starts without it, and it is written only when sent. `expectedSlots` is the
// list an edit of `slots` was made from, only compared, never written: the
// save is refused when the stored one differs (cybond-specs#58). It is required
// with `slots`: they are one whole list, so an edit that cannot say what it
// was made from could undo a change made elsewhere. The two `…SharedChanged`
// name the blocks whose Shared the form changed, the own list of one time of a
// weekday by itself (no `slot` is the series' own, as in a variant).
// `timeZone` is no edit field, and a sent one is dropped: a save reads the
// weekdays of past sessions in the series' zone (`sharingCarries` in
// src/server/core/series.ts), so a new zone would move them to other weekdays.
export const updateSeriesSchema = seriesBaseShape
  .omit({ timeZone: true })
  .partial()
  .extend({
    id: z.uuid(),
    usesGear: z.boolean().optional(),
    expectedSlots: seriesSlotsSchema.optional(),
    // The time a changed one was typed over: a save over another is refused.
    expectedTime: seriesBaseShape.pick({ startMinutes: true, durationMin: true }).optional(),
    dayVariants: sentDayVariantsSchema.optional(),
    detailsSharedChanged: sharedChangedSchema.optional(),
    detailsBase: detailsBaseSchema.optional(),
    dayVariantsSharedChanged: z
      .array(
        z.object({
          ...dayVariantSchema.pick({ weekday: true, slot: true }).shape,
          ids: sharedChangedSchema,
          // As `detailsBase`, for this weekday's own list.
          base: detailsBaseSchema.optional(),
        }),
      )
      .max(MAX_DAY_VARIANTS)
      .optional(),
    replaceEditedPlans: replaceEditedPlansSchema,
    upcomingSharing: upcomingSharingSchema,
  })
  .refine(({ slots, expectedSlots }) => slots === undefined || expectedSlots !== undefined, {
    message: 'Slots need the list they were edited from',
    path: ['expectedSlots'],
  })
export type UpdateSeries = z.infer<typeof updateSeriesSchema>

// A Shift drag across days (cybond-specs#26) spans under a week (the client's
// `deriveDaySeries` rule); the server bound is one whole week, so a DST hour
// inside the span never rejects a real drag.
const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000

/**
 * `createDaySeries` input: weekly on the dragged weekdays, from the first
 * dragged start (`anchorStartAt`) to the last dragged day's end (`until`).
 * The span is bounded, so the generation window it sets stays small.
 */
export const createDaySeriesSchema = seriesBaseShape
  .pick({
    title: true,
    description: true,
    location: true,
    color: true,
    visibility: true,
    locationVisible: true,
    descriptionVisible: true,
    startMinutes: true,
    durationMin: true,
  })
  .extend({
    // A Duplicate laid over several days: capped at its source's sharing.
    ...duplicateSourceShape,
    weekdays: z
      .array(z.number().int().min(MIN_WEEKDAY).max(MAX_WEEKDAY))
      .nonempty()
      .refine((days) => new Set(days).size === days.length, 'Weekdays must not repeat'),
    timeZone: timeZoneSchema,
    anchorStartAt: storableDateSchema,
    until: storableDateSchema,
  })
  .refine(
    ({ anchorStartAt, until }) => {
      const span = until.getTime() - anchorStartAt.getTime()
      return span >= 0 && span < MS_PER_WEEK
    },
    { message: 'A day series spans under a week, starting at its first day', path: ['until'] },
  )
export type CreateDaySeries = z.infer<typeof createDaySeriesSchema>

/** What a series' delete does with the events added to it (cybond-specs#46). */
export const ADDED_AT_DELETE = ['keep', 'delete'] as const
export type AddedAtDelete = (typeof ADDED_AT_DELETE)[number]

export const deleteSeriesSchema = z.object({
  id: z.uuid(),
  mode: z.enum(['keep', 'deleteFuture']),
  /** Kept unless told otherwise. */
  added: z.enum(ADDED_AT_DELETE).optional(),
})
export type DeleteSeries = z.infer<typeof deleteSeriesSchema>

/**
 * What the kept count is asked for (#481): a rule `edit` keeps the occurrences
 * fixed on their own and those a Google link points at; "delete future" keeps
 * only the fixed ones.
 */
export const KEPT_COUNT_KINDS = ['edit', 'delete'] as const
export type KeptCountKind = (typeof KEPT_COUNT_KINDS)[number]

/** Input of the kept-occurrences count the series dialogs read (#285). */
export const keptFixedOccurrencesSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(KEPT_COUNT_KINDS),
})

/**
 * What the count of sessions a save would open is asked with: the level it
 * writes, the shares it switches on (`openedParts`), whether it changes the
 * rule and so makes sessions again, and for "All in series" the event it is
 * asked from.
 */
export const countOpenedSessionsSchema = z.strictObject({
  seriesId: z.uuid(),
  eventId: z.uuid().optional(),
  visibility: visibilitySchema.optional(),
  locationVisible: z.literal(true).optional(),
  descriptionVisible: z.literal(true).optional(),
  sharedBlockIds: sharedChangedSchema.optional(),
  changesRule: z.literal(true).optional(),
})
