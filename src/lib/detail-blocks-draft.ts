// Draft-side helpers for the event dialog's Details editor. Pure, client-safe:
// display names for each block, empty block factories, and the first problem
// in a draft list phrased for the person editing it. Validation itself is
// always `detailBlocksSchema`; this module only words its first issue.

import {
  MAX_CHECKLIST_ITEM_LENGTH,
  MAX_CHECKLIST_LABEL_LENGTH,
  MAX_DETAIL_BLOCKS,
  MAX_LINK_LABEL_LENGTH,
  MAX_LINK_URL_LENGTH,
  MAX_NOTE_TEXT_LENGTH,
  detailBlocksSchema,
  type ChecklistBlock,
  type ChecklistItem,
  type DetailBlock,
  type DetailBlockKind,
  type LinkBlock,
  type NoteBlock,
} from '@/lib/schemas/detail-blocks'

const KIND_NAMES: Readonly<Record<DetailBlockKind, string>> = {
  note: 'Note',
  checklist: 'Checklist',
  link: 'Link',
  exercise: 'Exercise plan',
}
const EMPTY = ''
const FIRST_ORDINAL = 1
// A new block is hidden from other people unless the caller seeds it shared
// (the user's shareDetailsByDefault, cybond-specs#8).
const DEFAULT_SHARED = false

/**
 * Display name per block, index-aligned: each kind is numbered on its own
 * ("Note 1", "Link 2"); the single exercise block is "Exercise plan".
 */
export function detailBlockNames(blocks: readonly DetailBlock[]): string[] {
  const counts = new Map<DetailBlockKind, number>()
  return blocks.map((block) => {
    if (block.kind === 'exercise') return KIND_NAMES.exercise
    const ordinal = (counts.get(block.kind) ?? 0) + FIRST_ORDINAL
    counts.set(block.kind, ordinal)
    return `${KIND_NAMES[block.kind]} ${ordinal}`
  })
}

function newId(): string {
  return crypto.randomUUID()
}

export function newNoteBlock(shared: boolean = DEFAULT_SHARED): NoteBlock {
  return { id: newId(), kind: 'note', text: EMPTY, shared }
}

export function newLinkBlock(shared: boolean = DEFAULT_SHARED): LinkBlock {
  return { id: newId(), kind: 'link', label: EMPTY, url: EMPTY, shared }
}

export function newChecklistItem(): ChecklistItem {
  return { id: newId(), text: EMPTY, done: false }
}

export function newChecklistBlock(shared: boolean = DEFAULT_SHARED): ChecklistBlock {
  return { id: newId(), kind: 'checklist', label: EMPTY, items: [newChecklistItem()], shared }
}

function isBlank(value: string): boolean {
  return value.trim() === EMPTY
}

/**
 * The list as it is saved: checklist items with blank text are dropped (a
 * template seeds empty items the person may not need). A checklist left with
 * no items stays, so validation names it. Never mutates; other blocks are
 * returned as the same objects.
 */
export function dropBlankChecklistItems(blocks: readonly DetailBlock[]): DetailBlock[] {
  return blocks.map((block) =>
    block.kind === 'checklist'
      ? { ...block, items: block.items.filter((item) => !isBlank(item.text)) }
      : block,
  )
}

/**
 * Whether two block lists hold the same blocks in the same order. Structural
 * (key order ignored), over the plain JSON values a block list is made of.
 */
export function sameDetails(a: readonly DetailBlock[], b: readonly DetailBlock[]): boolean {
  return sameJson(a, b)
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const aEntries = Object.entries(a)
  const bRecord = b as Readonly<Record<string, unknown>>
  if (aEntries.length !== Object.keys(b).length) return false
  return aEntries.every(([key, value]) => Object.hasOwn(b, key) && sameJson(value, bRecord[key]))
}

/** The first problem in a draft list; `blockId` names the block at fault, null for the list. */
export interface DetailsProblem {
  readonly blockId: string | null
  readonly text: string
}

function labelProblem(label: string, max: number): string {
  return isBlank(label) ? 'add a label' : `keep the label to ${max} characters or fewer`
}

/** The block-level wording for an issue at `field` (the issue path after the block index). */
function blockProblem(block: DetailBlock, field: readonly PropertyKey[]): string | null {
  const [key, itemIndex] = field
  switch (block.kind) {
    case 'note':
      if (key !== 'text') return null
      return isBlank(block.text)
        ? 'write some text'
        : `keep it to ${MAX_NOTE_TEXT_LENGTH} characters or fewer`
    case 'link':
      if (key === 'label') return labelProblem(block.label, MAX_LINK_LABEL_LENGTH)
      if (key !== 'url') return null
      return block.url.length > MAX_LINK_URL_LENGTH
        ? `keep the address to ${MAX_LINK_URL_LENGTH} characters or fewer`
        : 'enter an https:// address'
    case 'checklist':
      if (key === 'label') return labelProblem(block.label, MAX_CHECKLIST_LABEL_LENGTH)
      if (key !== 'items') return null
      if (block.items.length === 0) return 'add at least one item'
      if (typeof itemIndex !== 'number') return null
      return isBlank(block.items[itemIndex]!.text)
        ? `fill in item ${itemIndex + FIRST_ORDINAL}`
        : `keep item ${itemIndex + FIRST_ORDINAL} to ${MAX_CHECKLIST_ITEM_LENGTH} characters or fewer`
    case 'exercise':
      return "this plan can't be saved, remove it"
  }
}

function lowerFirst(text: string): string {
  return `${text.charAt(0).toLowerCase()}${text.slice(1)}`
}

/** Validates the whole list with `detailBlocksSchema` and words its first issue, or null. */
export function findDetailsProblem(blocks: readonly DetailBlock[]): DetailsProblem | null {
  const result = detailBlocksSchema.safeParse(blocks)
  if (result.success) return null
  const issue = result.error.issues[0]!
  const [index, ...field] = issue.path
  if (typeof index !== 'number') {
    const text =
      issue.code === 'too_big'
        ? `keep it to ${MAX_DETAIL_BLOCKS} blocks or fewer`
        : lowerFirst(issue.message)
    return { blockId: null, text: `Details: ${text}` }
  }
  const block = blocks[index]!
  const name = detailBlockNames(blocks)[index]!
  return { blockId: block.id, text: `${name}: ${blockProblem(block, field) ?? 'check this block'}` }
}
