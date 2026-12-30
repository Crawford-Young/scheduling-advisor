import { z } from 'zod'
import { reportMessage } from '@/lib/report-error'
import { dropInvalidDiagrams } from './exercise-diagram'
import { sessionPlanSchema } from './session-plan'

// Typed detail blocks: the ordered list stored in the `details` jsonb column
// of `events` and `event_series`. No db or auth imports (`reportMessage` is
// client-safe), so it is safe to import from client components. Every object is strict and every cap
// rejects: an unknown kind, an extra key or an over-cap list fails the whole
// list, never silently stripped, the same as `sessionPlanSchema`.

// ── Caps ──────────────────────────────────────────────────────────────────────
export const MAX_DETAIL_BLOCKS = 20
// Measured as `JSON.stringify(list).length`. A realistic five-route plan with a
// diagram on every item serializes to about 128 K characters, so this leaves
// about twice that room while still bounding a list of twenty full checklists.
export const MAX_DETAILS_CHARS = 256 * 1024
export const MAX_NOTE_TEXT_LENGTH = 2000
export const MIN_CHECKLIST_ITEMS = 1
export const MAX_CHECKLIST_ITEMS = 50
export const MAX_CHECKLIST_LABEL_LENGTH = 100
export const MAX_CHECKLIST_ITEM_LENGTH = 500
export const MAX_LINK_LABEL_LENGTH = 100
export const MAX_LINK_URL_LENGTH = 2048
const MAX_BLOCK_ID_LENGTH = 64
const MAX_EXERCISE_BLOCKS = 1
const HTTPS_PROTOCOL = 'https:'

// ── Primitives ────────────────────────────────────────────────────────────────

/** 1–`max` characters, at least one of them not whitespace. */
function boundedText(max: number): z.ZodType<string> {
  return z
    .string()
    .min(1)
    .max(max)
    .refine((text) => text.trim().length > 0, 'Must contain a non-space character')
}

function hasUniqueIds(entries: readonly { readonly id: string }[]): boolean {
  return new Set(entries.map((e) => e.id)).size === entries.length
}

/** True only for an absolute URL whose protocol is exactly `https:`. */
export function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === HTTPS_PROTOCOL
  } catch {
    return false
  }
}

const blockIdSchema = boundedText(MAX_BLOCK_ID_LENGTH)

/**
 * The ids of the blocks whose Shared the person changed in the form that sends
 * the list: the server keeps the stored flag of every other one
 * (`keepStoredShared`). Never stored.
 */
export const sharedChangedSchema = z.array(blockIdSchema).max(MAX_DETAIL_BLOCKS)

/**
 * What a form's list was typed over: the ids of the list it opened with, and
 * those whose content the person changed. The server keeps every other block
 * as stored (`mergeDetails`). Never stored.
 */
export const detailsBaseSchema = z.strictObject({
  opened: z.array(blockIdSchema).max(MAX_DETAIL_BLOCKS),
  edited: z.array(blockIdSchema).max(MAX_DETAIL_BLOCKS),
})
export type DetailsBase = z.infer<typeof detailsBaseSchema>

// Per-detail visibility (cybond-specs#8): whether a viewer who sees the event
// in full also sees this block. A block stored before the flag existed has no
// key and reads as not shared, so no stored list is invalidated.
const sharedSchema = z.boolean().default(false)

// ── Blocks ────────────────────────────────────────────────────────────────────

const noteBlockSchema = z.strictObject({
  id: blockIdSchema,
  kind: z.literal('note'),
  text: boundedText(MAX_NOTE_TEXT_LENGTH),
  shared: sharedSchema,
})

const checklistItemSchema = z.strictObject({
  id: blockIdSchema,
  text: boundedText(MAX_CHECKLIST_ITEM_LENGTH),
  done: z.boolean(),
})
export type ChecklistItem = z.infer<typeof checklistItemSchema>

const checklistBlockSchema = z.strictObject({
  id: blockIdSchema,
  kind: z.literal('checklist'),
  label: boundedText(MAX_CHECKLIST_LABEL_LENGTH),
  items: z
    .array(checklistItemSchema)
    .min(MIN_CHECKLIST_ITEMS)
    .max(MAX_CHECKLIST_ITEMS)
    .refine(hasUniqueIds, 'Item ids must be unique within a checklist'),
  shared: sharedSchema,
})

const linkBlockSchema = z.strictObject({
  id: blockIdSchema,
  kind: z.literal('link'),
  label: boundedText(MAX_LINK_LABEL_LENGTH),
  url: z.string().max(MAX_LINK_URL_LENGTH).refine(isHttpsUrl, 'Links must be https:// addresses'),
  shared: sharedSchema,
})

const exerciseBlockSchema = z.strictObject({
  id: blockIdSchema,
  kind: z.literal('exercise'),
  plan: sessionPlanSchema,
  shared: sharedSchema,
  // Set by the server alone: this session's plan was saved on it, apart from its
  // series. Who sets and clears it: docs/agents/series-and-habits.md.
  ownPlan: z.literal(true).optional(),
})

export const detailBlockSchema = z.discriminatedUnion('kind', [
  noteBlockSchema,
  checklistBlockSchema,
  linkBlockSchema,
  exerciseBlockSchema,
])
export type DetailBlock = z.infer<typeof detailBlockSchema>
export type NoteBlock = z.infer<typeof noteBlockSchema>
export type ChecklistBlock = z.infer<typeof checklistBlockSchema>
export type LinkBlock = z.infer<typeof linkBlockSchema>
export type ExerciseBlock = z.infer<typeof exerciseBlockSchema>
export type DetailBlockKind = DetailBlock['kind']

export const detailBlocksSchema = z
  .array(detailBlockSchema)
  .max(MAX_DETAIL_BLOCKS)
  .refine(hasUniqueIds, 'Block ids must be unique')
  .refine(
    (blocks) => blocks.filter((b) => b.kind === 'exercise').length <= MAX_EXERCISE_BLOCKS,
    'At most one exercise block',
  )
  .refine((blocks) => JSON.stringify(blocks).length <= MAX_DETAILS_CHARS, 'Details are too large')

// ── Helpers ───────────────────────────────────────────────────────────────────

/** The list's exercise block (there is at most one), or null. */
export function findExerciseBlock(blocks: readonly DetailBlock[]): ExerciseBlock | null {
  return blocks.find((b): b is ExerciseBlock => b.kind === 'exercise') ?? null
}

/** How many stored values `parseStoredDetails` remembers having reported (#116). */
export const MAX_REPORTED_STORED_DETAILS = 1000
const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193

// The stored values this process has reported, oldest first (a Set keeps
// insertion order), keyed by source and content.
const reportedStoredDetails = new Set<string>()

/** FNV-1a over the string's UTF-16 code units: a cheap, client-safe content hash. */
function contentHash(text: string): number {
  let hash = FNV_OFFSET_BASIS
  for (let i = 0; i < text.length; i += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(i), FNV_PRIME)
  }
  return hash >>> 0
}

/**
 * True the first time this process meets this stored value from this source,
 * then false while it stays among the last `MAX_REPORTED_STORED_DETAILS`
 * remembered. A row read again is the same content, so it is reported once; a
 * changed row is new content. A hash collision costs only a skipped report.
 */
function firstReport(value: unknown, source: 'event' | 'series'): boolean {
  const text = JSON.stringify(value)
  const key = `${source}:${text.length}:${contentHash(text)}`
  if (reportedStoredDetails.has(key)) return false
  if (reportedStoredDetails.size >= MAX_REPORTED_STORED_DETAILS) {
    const [oldest] = reportedStoredDetails
    reportedStoredDetails.delete(oldest!)
  }
  reportedStoredDetails.add(key)
  return true
}

/**
 * A stored `details` value, re-validated. Null/undefined (a row read before
 * the column exists) is no blocks; an invalid list is reported, naming its
 * source, and also reads as no blocks, never thrown. Like a model-written
 * list, each exercise plan first loses any diagram that fails today's
 * diagram schema (each dropped path reported), so a plan stored under looser
 * or older diagram caps still shows and can still be checked in. The repair
 * runs on every read, but a value is reported only on its first read in this
 * process (`firstReport`, #116), not on every page load.
 */
export function parseStoredDetails(value: unknown, source: 'event' | 'series'): DetailBlock[] {
  if (value === null || value === undefined) return []
  const dropped: string[] = []
  const result = parseModelDetailBlocks(value, (path) => dropped.push(path))
  if (!result.success) {
    if (firstReport(value, source)) reportMessage(`Invalid details on ${source}; ignoring them`)
    return []
  }
  if (dropped.length > 0 && firstReport(value, source)) {
    for (const path of dropped) {
      reportMessage(`Dropped an invalid diagram from stored details on ${source} at ${path}`)
    }
  }
  return result.data
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The Shared of each block in a stored `details` value, also in one `parseStoredDetails` cannot read. */
export function storedBlockShares(value: unknown): Pick<DetailBlock, 'id' | 'shared'>[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((block: unknown) =>
    isRecord(block) && typeof block.id === 'string'
      ? [{ id: block.id, shared: block.shared === true }]
      : [],
  )
}

/**
 * Parses a model-written block list (and, via `parseStoredDetails`, a stored
 * one). Each exercise block's plan first goes through `dropInvalidDiagrams`,
 * so a malformed diagram costs only that diagram rather than the whole list; `onDrop` receives each dropped path
 * (e.g. `[1].plan.routes[0].items[2].diagram`) for the caller to report.
 * Everything else is the strict `detailBlocksSchema` parse. Never mutates
 * its input.
 */
export function parseModelDetailBlocks(
  raw: unknown,
  onDrop: (path: string) => void,
): z.ZodSafeParseResult<DetailBlock[]> {
  if (!Array.isArray(raw)) return detailBlocksSchema.safeParse(raw)
  const cleaned = raw.map((block: unknown, index) => {
    if (!isRecord(block) || block.kind !== 'exercise') return block
    const plan = dropInvalidDiagrams(block.plan, (path) => onDrop(`[${index}].plan.${path}`))
    return { ...block, plan }
  })
  return detailBlocksSchema.safeParse(cleaned)
}
