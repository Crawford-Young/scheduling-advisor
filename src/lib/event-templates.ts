import { z } from 'zod'
import type { DraftDetailBlock } from '@/lib/detail-templates'
import { detailBlocksSchema, type DetailBlock } from '@/lib/schemas/detail-blocks'
import { MAX_COLOR_LENGTH, MAX_TITLE_LENGTH } from '@/lib/schemas/event'

// My templates (cybond-specs#31 slice 1): a person's own event templates.
// Client-safe: this module must never import `@/db` (the schema imports its
// constants). Model and rules: docs/agents/event-templates.md.

/** Longest template name, in characters. Also a CHECK on `event_templates`. */
export const MAX_TEMPLATE_NAME_LENGTH = 60
/** Longest template title: the event title cap. Also a CHECK on `event_templates`. */
export const MAX_TEMPLATE_TITLE_LENGTH = MAX_TITLE_LENGTH
/** Most templates one person can keep. Enforced in the insert, not the table. */
export const MAX_TEMPLATES = 50
/** Longest kept duration: one day (the dialog's single date field holds no more). */
export const MAX_TEMPLATE_DURATION_MINUTES = 24 * 60
/** Duration an all-day template keeps: the whole day. */
export const ALL_DAY_TEMPLATE_DURATION_MINUTES = MAX_TEMPLATE_DURATION_MINUTES
/** Duration kept for an event with no usable start and end. */
export const DEFAULT_TEMPLATE_DURATION_MINUTES = 60
// A raw name or title this long is refused before it is counted.
const MAX_RAW_TEMPLATE_TEXT_LENGTH = 1000
const MS_PER_MINUTE = 60_000
const MINUTES_PER_HOUR = 60
const LAST_MINUTE_OF_DAY = 24 * 60 - 1
const TIME_PATTERN = /^(\d{2}):(\d{2})$/
const CONTROL_CHARACTERS = /\p{Cc}/u

export const TEMPLATE_NAME_EMPTY_ERROR = 'Enter a name'
export const TEMPLATE_NAME_TOO_LONG_ERROR = `Keep it to ${MAX_TEMPLATE_NAME_LENGTH} characters or fewer`
export const TEMPLATE_NAME_CHARACTERS_ERROR = 'Remove line breaks and hidden characters'
export const TEMPLATE_CAP_ERROR = `You can keep up to ${MAX_TEMPLATES} templates`
export const TEMPLATE_TITLE_EMPTY_ERROR = 'Enter a title'
export const TEMPLATE_TITLE_TOO_LONG_ERROR = `Keep the title to ${MAX_TEMPLATE_TITLE_LENGTH} characters or fewer`
export const TEMPLATE_DURATION_ERROR = `Enter a length from 1 to ${MAX_TEMPLATE_DURATION_MINUTES} minutes`
export const TEMPLATE_DETAILS_ERROR = "These details can't be kept in a template"
export const TEMPLATE_ALL_DAY_DURATION_ERROR = 'An all-day template lasts the whole day'

/** A saved template as the owner's own reads and the dialog see it. */
export interface EventTemplate {
  readonly id: string
  readonly name: string
  readonly title: string
  readonly durationMinutes: number
  /** Applying it makes an all-day event (#368). */
  readonly allDay: boolean
  readonly color: string | null
  readonly details: readonly DetailBlock[]
}

export type TemplateErrorCode =
  'unauthorized' | 'rate_limited' | 'invalid' | 'not_found' | 'cap' | 'failed'

export interface TemplateFailure {
  readonly error: string
  readonly code: TemplateErrorCode
}

interface TemplateSaved {
  readonly data: EventTemplate
}

/** What `saveEventAsTemplate`, `createTemplate` and `updateTemplate` answer. */
export type SaveTemplateResult = TemplateSaved | TemplateFailure

/** Counted in code points, as Postgres `char_length` counts them. */
export const templateNameSchema = z
  .string()
  .max(MAX_RAW_TEMPLATE_TEXT_LENGTH, TEMPLATE_NAME_TOO_LONG_ERROR)
  .trim()
  .min(1, TEMPLATE_NAME_EMPTY_ERROR)
  .refine((name) => Array.from(name).length <= MAX_TEMPLATE_NAME_LENGTH, {
    message: TEMPLATE_NAME_TOO_LONG_ERROR,
    abort: true,
  })
  .refine((name) => !CONTROL_CHARACTERS.test(name), TEMPLATE_NAME_CHARACTERS_ERROR)

export const saveEventAsTemplateSchema = z.strictObject({
  eventId: z.guid(),
  name: templateNameSchema,
})

export const renameTemplateSchema = z.strictObject({ id: z.guid(), name: templateNameSchema })

export const deleteTemplateSchema = z.strictObject({ id: z.guid() })

/** Counted in code points, up to the event title cap, as the table's CHECK counts them. */
const templateTitleSchema = z
  .string()
  .max(MAX_RAW_TEMPLATE_TEXT_LENGTH, { message: TEMPLATE_TITLE_TOO_LONG_ERROR, abort: true })
  .trim()
  .min(1, TEMPLATE_TITLE_EMPTY_ERROR)
  .refine((title) => Array.from(title).length <= MAX_TEMPLATE_TITLE_LENGTH, {
    message: TEMPLATE_TITLE_TOO_LONG_ERROR,
    abort: true,
  })

const templateDurationSchema = z
  .number(TEMPLATE_DURATION_ERROR)
  .int(TEMPLATE_DURATION_ERROR)
  .min(1, TEMPLATE_DURATION_ERROR)
  .max(MAX_TEMPLATE_DURATION_MINUTES, TEMPLATE_DURATION_ERROR)

/**
 * Details as a template keeps them (`templateDetails`); a list it refuses is an
 * issue. The key is required (null is no blocks), so a whole-row update never
 * wipes the blocks by leaving the key out.
 */
const templateDetailsSchema = z.unknown().transform((stored, ctx): DetailBlock[] => {
  const details = templateDetails(stored)
  if (details === null) {
    ctx.addIssue({ code: 'custom', message: TEMPLATE_DETAILS_ERROR })
    return z.NEVER
  }
  return details
})

const templateFieldsSchema = z.strictObject({
  name: templateNameSchema,
  title: templateTitleSchema,
  durationMinutes: templateDurationSchema,
  // Required, as details is, so a whole-row update never drops it.
  allDay: z.boolean(),
  color: z.string().max(MAX_COLOR_LENGTH).nullable(),
  details: templateDetailsSchema,
})

/** An all-day template is the whole day long (#368), so the flag and the length never disagree. */
function allDayIsWholeDay(
  fields: { readonly allDay: boolean; readonly durationMinutes: number },
  ctx: z.RefinementCtx,
): void {
  if (fields.allDay && fields.durationMinutes !== ALL_DAY_TEMPLATE_DURATION_MINUTES) {
    ctx.addIssue({
      code: 'custom',
      path: ['durationMinutes'],
      message: TEMPLATE_ALL_DAY_DURATION_ERROR,
    })
  }
}

/** A template written whole from the Templates page. Colour: the event colour rule. */
export const createTemplateSchema = templateFieldsSchema.superRefine(allDayIsWholeDay)

/**
 * Every field of one template, replaced whole. Strict, as `createTemplateSchema` is;
 * extended from the unrefined fields, since zod 4 refuses to extend a refined object.
 */
export const updateTemplateSchema = templateFieldsSchema
  .extend({ id: z.guid() })
  .superRefine(allDayIsWholeDay)

/** Whole minutes from start to end, capped at a day; the default when either is missing or out of order. */
export function templateDurationMinutes(startAt: Date | null, endAt: Date | null): number {
  if (startAt === null || endAt === null) return DEFAULT_TEMPLATE_DURATION_MINUTES
  const minutes = Math.round((endAt.getTime() - startAt.getTime()) / MS_PER_MINUTE)
  if (minutes <= 0) return DEFAULT_TEMPLATE_DURATION_MINUTES
  return Math.min(minutes, MAX_TEMPLATE_DURATION_MINUTES)
}

/** The event times a template keeps. */
interface TemplateTimeSource {
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
}

/** A template's length and all-day flag. */
interface TemplateTime {
  readonly durationMinutes: number
  readonly allDay: boolean
}

/**
 * How long a template saved from an event is, and whether it is all-day: an
 * all-day event stays all-day, the whole day long (#368); a timed one keeps its
 * own length, even one that happens to run 00:00 to 23:59.
 */
export function templateTime(event: TemplateTimeSource): TemplateTime {
  if (event.allDay) return { durationMinutes: ALL_DAY_TEMPLATE_DURATION_MINUTES, allDay: true }
  return { durationMinutes: templateDurationMinutes(event.startAt, event.endAt), allDay: false }
}

/**
 * An event's stored `details` as a template keeps them: every exercise block
 * dropped (those are Cy's), the rest re-validated whole by `detailBlocksSchema`
 * (strict kinds, caps, https-only links). Null when the list is not valid.
 */
export function templateDetails(stored: unknown): DetailBlock[] | null {
  if (stored === null || stored === undefined) return []
  if (!Array.isArray(stored)) return null
  const kept = stored.filter((block: unknown) => {
    return !(
      typeof block === 'object' &&
      block !== null &&
      'kind' in block &&
      block.kind === 'exercise'
    )
  })
  const parsed = detailBlocksSchema.safeParse(kept)
  return parsed.success ? parsed.data : null
}

function newId(): string {
  return crypto.randomUUID()
}

/** A template's blocks as fresh drafts: new block and checklist item ids, never an exercise block. */
export function freshTemplateBlocks(details: readonly DetailBlock[]): DraftDetailBlock[] {
  return details.flatMap((block): DraftDetailBlock[] => {
    switch (block.kind) {
      case 'note':
      case 'link':
        return [{ ...block, id: newId() }]
      case 'checklist':
        return [
          { ...block, id: newId(), items: block.items.map((item) => ({ ...item, id: newId() })) },
        ]
      default:
        return []
    }
  })
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** `HH:MM` the duration after `start`, stopping at 23:59; an unreadable start comes back as it is. */
export function templateEndTime(start: string, durationMinutes: number): string {
  const match = TIME_PATTERN.exec(start)
  if (match === null) return start
  const end = Math.min(
    Number(match[1]) * MINUTES_PER_HOUR + Number(match[2]) + durationMinutes,
    LAST_MINUTE_OF_DAY,
  )
  return `${pad(Math.floor(end / MINUTES_PER_HOUR))}:${pad(end % MINUTES_PER_HOUR)}`
}
