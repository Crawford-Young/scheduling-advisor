import { reportMessage } from '@/lib/report-error'
import { detailBlocksSchema, type DetailBlock } from '@/lib/schemas/detail-blocks'
import { summarizeSessionPlan } from '@/lib/session-plan-format'

// One-line summaries of an event's detail blocks for Cy (the context block and
// getWeekSchedule). Blocks never reach the model raw: a summary carries the
// gist at a bounded size. Pure, no db or auth.

/** Longest note summary, ellipsis included. */
export const MAX_NOTE_SUMMARY_LENGTH = 80
/** Block summaries shown per event before "+N more". */
export const MAX_DETAIL_LINES_PER_EVENT = 3
/** Block summaries across the whole context block, like the habits block's cap. */
export const MAX_DETAIL_LINES = 40
const ELLIPSIS = '…'

function summarizeNote(text: string): string {
  const lines = text.split('\n').map((line) => line.trim())
  const firstIndex = lines.findIndex((line) => line.length > 0)
  const first = lines[firstIndex] ?? ''
  if (first.length > MAX_NOTE_SUMMARY_LENGTH) {
    return `${first.slice(0, MAX_NOTE_SUMMARY_LENGTH - ELLIPSIS.length)}${ELLIPSIS}`
  }
  const hasMore = lines.slice(firstIndex + 1).some((line) => line.length > 0)
  return hasMore ? `${first} ${ELLIPSIS}` : first
}

/** One line for one block: a note's first line, a checklist's progress, a link's host, a plan's one-liner. */
export function summarizeDetailBlock(block: DetailBlock): string {
  switch (block.kind) {
    case 'note':
      return summarizeNote(block.text)
    case 'checklist': {
      const done = block.items.filter((item) => item.done).length
      return `${block.label}: ${done} of ${block.items.length} done`
    }
    case 'link':
      return `${block.label} (${new URL(block.url).host})`
    case 'exercise':
      return summarizeSessionPlan(block.plan)
  }
}

/** At most `max` summaries, in order, then "+N more" when blocks were left out. */
export function summarizeDetailBlocks(blocks: readonly DetailBlock[], max: number): string[] {
  const lines = blocks.slice(0, max).map(summarizeDetailBlock)
  const hidden = blocks.length - lines.length
  return hidden > 0 ? [...lines, `+${hidden} more`] : lines
}

/**
 * A stored `details` value, re-validated: an invalid list is reported and
 * reads as no blocks, the same as the session page does.
 */
export function parseStoredDetails(value: unknown): DetailBlock[] {
  if (value === null || value === undefined) return []
  const parsed = detailBlocksSchema.safeParse(value)
  if (parsed.success) return parsed.data
  reportMessage('Invalid details on event; leaving them out of the chat context')
  return []
}

/** Summaries of a stored `details` value; see `parseStoredDetails`. */
export function summarizeStoredDetails(value: unknown, max: number): string[] {
  return summarizeDetailBlocks(parseStoredDetails(value), max)
}
