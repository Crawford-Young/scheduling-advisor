import { z } from 'zod'
import { dropInvalidDiagrams } from './exercise-diagram'
import { sessionPlanSchema } from './session-plan'

// Typed detail blocks: the ordered list stored in the `details` jsonb column
// of `events` and `event_series`. Pure module, no db or auth imports, so it is
// safe to import from client components. Every object is strict and every cap
// rejects: an unknown kind, an extra key or an over-cap list fails the whole
// list, never silently stripped, the same as `sessionPlanSchema`.

// ── Caps ──────────────────────────────────────────────────────────────────────
export const MAX_DETAIL_BLOCKS = 20
// Measured as `JSON.stringify(list).length`. A realistic five-route plan with a
// diagram on every item serializes to about 128 K characters, so this leaves
// about twice that room while still bounding a list of twenty full checklists.
export const MAX_DETAILS_BYTES = 256 * 1024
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

function boundedText(max: number): z.ZodString {
  return z.string().min(1).max(max)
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

// ── Blocks ────────────────────────────────────────────────────────────────────

const noteBlockSchema = z.strictObject({
  id: blockIdSchema,
  kind: z.literal('note'),
  text: boundedText(MAX_NOTE_TEXT_LENGTH).refine(
    (text) => text.trim().length > 0,
    'A note needs some text',
  ),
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
})

const linkBlockSchema = z.strictObject({
  id: blockIdSchema,
  kind: z.literal('link'),
  label: boundedText(MAX_LINK_LABEL_LENGTH),
  url: z.string().max(MAX_LINK_URL_LENGTH).refine(isHttpsUrl, 'Links must be https:// addresses'),
})

const exerciseBlockSchema = z.strictObject({
  id: blockIdSchema,
  kind: z.literal('exercise'),
  plan: sessionPlanSchema,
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
  .refine((blocks) => JSON.stringify(blocks).length <= MAX_DETAILS_BYTES, 'Details are too large')

// ── Helpers ───────────────────────────────────────────────────────────────────

/** The list's exercise block (there is at most one), or null. */
export function findExerciseBlock(blocks: readonly DetailBlock[]): ExerciseBlock | null {
  return blocks.find((b): b is ExerciseBlock => b.kind === 'exercise') ?? null
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parses a model-written block list. Each exercise block's plan first goes
 * through `dropInvalidDiagrams`, so a malformed diagram costs only that
 * diagram rather than the whole list; `onDrop` receives each dropped path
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
