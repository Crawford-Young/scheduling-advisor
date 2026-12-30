import { z } from 'zod'
import { changedDetails, keepStoredShared, type ChangedDetails } from '@/lib/changed-sharing'
import { sameDetails } from '@/lib/detail-blocks-draft'
import type { DraftDetailBlock } from '@/lib/detail-templates'
import { mergeDetails } from '@/lib/details-merge'
import { changedValues } from '@/lib/field-changes'
import { gearKey, gearNameSchema, normaliseGearName, unmetNeeds } from '@/lib/gear'
import {
  detailBlocksSchema,
  detailsBaseSchema,
  sharedChangedSchema,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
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
/** Most pieces of gear one template can need. Enforced by the schema, not the table. */
export const MAX_TEMPLATE_NEEDS = 10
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
/** An edit whose list no longer fits beside what was added on another page. */
export const TEMPLATE_FULL_ERROR =
  'This template has changed, and your additions no longer fit in it. Nothing was saved. Reload the page.'
export const TEMPLATE_NEEDS_CAP_ERROR = `List up to ${MAX_TEMPLATE_NEEDS} pieces of gear`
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
  /** Names of the gear it needs, cleaned as gear names are and unique by gear key. */
  readonly needs: readonly string[]
}

/** A template as the event dialogs' menu gets it: what is missing, never the whole list. */
export interface MenuTemplate extends Omit<EventTemplate, 'needs'> {
  /** Gear it needs that the person doesn't list. Left out when there is none. */
  readonly missingGear?: readonly string[]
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

/** What `saveEventAsTemplate`, `createTemplate` and `editTemplate` answer. */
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
 * issue. The key is required (null is no blocks), so leaving it out is never
 * read as no blocks.
 */
const templateDetailsSchema = z.unknown().transform((stored, ctx): DetailBlock[] => {
  const details = templateDetails(stored)
  if (details === null) {
    ctx.addIssue({ code: 'custom', message: TEMPLATE_DETAILS_ERROR })
    return z.NEVER
  }
  return details
})

/** The names in order, the first of any that share a gear key. */
function uniqueNeeds(names: readonly string[]): string[] {
  const byKey = new Map<string, string>()
  for (const name of names) {
    const key = gearKey(name)
    if (!byKey.has(key)) byKey.set(key, name)
  }
  return [...byKey.values()]
}

const templateNeedsSchema = z
  .array(gearNameSchema)
  .max(MAX_TEMPLATE_NEEDS, TEMPLATE_NEEDS_CAP_ERROR)
  .transform((names) => uniqueNeeds(names.map(({ name }) => name)))

const templateFieldsSchema = z.strictObject({
  name: templateNameSchema,
  title: templateTitleSchema,
  durationMinutes: templateDurationSchema,
  // Required, as details is.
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
export const createTemplateSchema = templateFieldsSchema
  .extend({ needs: templateNeedsSchema.default([]) })
  .superRefine(allDayIsWholeDay)

/**
 * An edit names what changed; what it leaves out stays as stored. The length and
 * All day are one setting, so they go together. A list always says what was done
 * to it, so it is merged over the stored one (`mergeTemplateDetails`,
 * `mergeTemplateNeeds`), never put in its place.
 */
export const editTemplateSchema = z.strictObject({
  id: z.guid(),
  name: templateNameSchema.optional(),
  title: templateTitleSchema.optional(),
  color: templateFieldsSchema.shape.color.optional(),
  time: templateFieldsSchema
    .pick({ durationMinutes: true, allDay: true })
    .superRefine(allDayIsWholeDay)
    .optional(),
  details: z
    .strictObject({
      details: templateDetailsSchema,
      detailsSharedChanged: sharedChangedSchema,
      detailsBase: detailsBaseSchema,
    })
    .optional(),
  needs: z.strictObject({ added: templateNeedsSchema, removed: templateNeedsSchema }).optional(),
})
type TemplateEdit = z.infer<typeof editTemplateSchema>
type TemplateValues = Omit<EventTemplate, 'id'>

/** What `changedTemplate` found; a field it leaves out was not changed. */
interface TemplateChanges {
  readonly name?: string
  readonly title?: string
  readonly color?: string | null
  readonly time?: TemplateTime
  readonly details?: ChangedDetails
  readonly needs?: { readonly added: readonly string[]; readonly removed: readonly string[] }
}

/** What the Templates page sends `editTemplate`. */
export interface TemplateEditInput extends TemplateChanges {
  readonly id: string
}

/** What `editTemplate` is sent, without the id: the fields of `typed` that `opened` has otherwise. */
export function changedTemplate(typed: TemplateValues, opened: TemplateValues): TemplateChanges {
  const plain = ({ name, title, color, durationMinutes, allDay }: TemplateValues) => ({
    name: name.trim(),
    title: title.trim(),
    color,
    time: { durationMinutes, allDay },
  })
  const added = typed.needs.filter((name) => !opened.needs.includes(name))
  const removed = opened.needs.filter((name) => !typed.needs.includes(name))
  return {
    ...changedValues(plain(opened), plain(typed)),
    ...(!sameDetails(typed.details, opened.details) && {
      details: changedDetails(typed.details, opened.details),
    }),
    ...(added.length + removed.length > 0 && { needs: { added, removed } }),
  }
}

/**
 * The blocks to store for an edit, merged by id over the ones stored now
 * (`mergeDetails`). A block keeps its stored Shared unless that was switched in
 * the edit, and the stored order stands unless the edit moved a block. Null when
 * both together are over the limit.
 */
export function mergeTemplateDetails(
  { details: sent, detailsSharedChanged, detailsBase }: NonNullable<TemplateEdit['details']>,
  stored: readonly DetailBlock[],
): DetailBlock[] | null {
  const merged = mergeDetails(sent, stored, detailsBase, detailsSharedChanged)
  if (merged === null) return null
  const blocks = keepStoredShared(merged, stored, detailsSharedChanged)

  const sentIds = sent.map(({ id }) => id)
  const kept = detailsBase.opened.filter((id) => sentIds.includes(id))
  const moved = sentIds.filter((id) => kept.includes(id)).some((id, index) => id !== kept[index])
  if (moved) return blocks

  const byId = new Map(blocks.map((block) => [block.id, block]))
  const order = stored.map(({ id }) => id).filter((id) => byId.has(id))
  // From the last one back, so that the block a new one stands before is in place.
  for (const [index, id] of [...sentIds.entries()].reverse()) {
    if (!byId.has(id) || order.includes(id)) continue
    const next = sentIds.slice(index + 1).find((after) => order.includes(after))
    order.splice(next === undefined ? order.length : order.indexOf(next), 0, id)
  }
  return order.flatMap((id) => byId.get(id) ?? [])
}

/** The gear to store for an edit: its names added to and taken from those stored now; null over the cap. */
export function mergeTemplateNeeds(
  { added, removed }: NonNullable<TemplateEdit['needs']>,
  stored: readonly string[],
): string[] | null {
  const gone = removed.map(gearKey)
  const needs = uniqueNeeds([...stored.filter((name) => !gone.includes(gearKey(name))), ...added])
  return needs.length > MAX_TEMPLATE_NEEDS ? null : needs
}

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

/**
 * Stored `needs` as a list of clean gear names: each re-checked on every read, so
 * one that is not a gear name is dropped, never shown or passed on.
 */
export function templateNeeds(stored: unknown): string[] {
  if (!Array.isArray(stored)) return []
  const names = stored.flatMap((entry: unknown) => {
    const cleaned = typeof entry === 'string' ? normaliseGearName(entry) : null
    return cleaned === null ? [] : [cleaned.name]
  })
  return uniqueNeeds(names).slice(0, MAX_TEMPLATE_NEEDS)
}

/** A stored row as the owner sees it: `details` and `needs` read again by their rules. */
export function storedTemplate(row: EventTemplate): EventTemplate {
  return { ...row, details: templateDetails(row.details) ?? [], needs: templateNeeds(row.needs) }
}

interface NeedsList {
  readonly needs: readonly string[]
}

interface NeedsError {
  readonly error: string
}

/**
 * `needs` with one more name, or why it can't be added. A name already listed
 * changes nothing, and one that is the same gear as an `offered` name takes that name.
 */
export function addTemplateNeed(
  needs: readonly string[],
  raw: string,
  offered: readonly string[] = [],
): NeedsList | NeedsError {
  const parsed = gearNameSchema.safeParse(raw)
  if (!parsed.success) return { error: z.flattenError(parsed.error).formErrors.join('. ') }
  const { name, nameKey } = parsed.data
  const known = offered.find((offer) => gearKey(offer) === nameKey)
  const next = uniqueNeeds([...needs, known ?? name])
  return next.length > MAX_TEMPLATE_NEEDS ? { error: TEMPLATE_NEEDS_CAP_ERROR } : { needs: next }
}

/** The names the dialog offers: what the template already needs, then the rest of what is owned. */
export function offeredGear(needs: readonly string[], ownedNames: readonly string[]): string[] {
  return uniqueNeeds([...needs, ...ownedNames])
}

/** The marker on a template whose gear is missing. */
export function needsMarker(missing: readonly string[]): string {
  return `Needs: ${missing.join(', ')}`
}

/**
 * What of `needs` the person doesn't list among their gear (`ownedNames`). Empty
 * while they list none: not having filled the list in is not the same as missing.
 */
export function missingGear(
  needs: readonly string[] | undefined,
  ownedNames: readonly string[],
): string[] {
  return ownedNames.length === 0 ? [] : unmetNeeds(needs, ownedNames.map(gearKey))
}

/** One template for the event dialogs' menu, with what is missing from `ownedNames`. */
export function menuTemplate(
  { needs, ...template }: EventTemplate,
  ownedNames: readonly string[],
): MenuTemplate {
  const missing = missingGear(needs, ownedNames)
  return missing.length === 0 ? template : { ...template, missingGear: missing }
}

/**
 * The templates as the event dialogs' menu gets them. The gear names are read
 * only when some template needs any.
 */
export async function menuTemplates(
  templates: readonly EventTemplate[],
  readOwnedNames: () => Promise<readonly string[]>,
): Promise<MenuTemplate[]> {
  const gearNeeded = templates.some(({ needs }) => needs.length > 0)
  const ownedNames = gearNeeded ? await readOwnedNames() : []
  return templates.map((template) => menuTemplate(template, ownedNames))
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
