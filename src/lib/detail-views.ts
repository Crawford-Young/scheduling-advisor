// Read-only views of an event's detail blocks for the calendar chip popover.
// Pure, client-safe. The calendar page builds them server-side, field by
// field, keyed by event id; the exercise block is not here — the popover's
// session block (`buildSessionSummaries`) shows it, with the series fallback.

import { reportMessage } from '@/lib/report-error'
import { detailBlocksSchema, isHttpsUrl, type DetailBlock } from '@/lib/schemas/detail-blocks'

export interface NoteView {
  readonly id: string
  readonly kind: 'note'
  readonly text: string
}

export interface ChecklistItemView {
  readonly id: string
  readonly text: string
  readonly done: boolean
}

export interface ChecklistView {
  readonly id: string
  readonly kind: 'checklist'
  readonly label: string
  readonly items: readonly ChecklistItemView[]
}

export interface LinkView {
  readonly id: string
  readonly kind: 'link'
  readonly label: string
  readonly url: string
}

export type DetailView = NoteView | ChecklistView | LinkView

/**
 * A stored `details` value as blocks. Null/undefined (a row read before the
 * column exists) is an empty list; an invalid value is reported and also
 * reads as empty, never thrown.
 */
export function parseStoredDetails(value: unknown, source: 'event' | 'series'): DetailBlock[] {
  if (value === null || value === undefined) return []
  const result = detailBlocksSchema.safeParse(value)
  if (result.success) return result.data
  reportMessage(`Invalid details on ${source}; ignoring them`)
  return []
}

function toDetailView(block: DetailBlock): DetailView | null {
  switch (block.kind) {
    case 'note':
      return { id: block.id, kind: 'note', text: block.text }
    case 'checklist':
      return {
        id: block.id,
        kind: 'checklist',
        label: block.label,
        items: block.items.map((item) => ({ id: item.id, text: item.text, done: item.done })),
      }
    case 'link':
      return { id: block.id, kind: 'link', label: block.label, url: block.url }
    case 'exercise':
      return null
  }
}

/** The popover views of a block list, in order, each built field by field. */
export function toDetailViews(blocks: readonly DetailBlock[]): DetailView[] {
  return blocks.map(toDetailView).filter((view): view is DetailView => view !== null)
}

export interface DetailViewsEventInput {
  readonly id: string
  readonly details: readonly DetailBlock[]
}

/** Event id → popover views, for events with at least one note, checklist or link. */
export function buildDetailViews(
  events: readonly DetailViewsEventInput[],
): Record<string, readonly DetailView[]> {
  const views: Record<string, readonly DetailView[]> = {}
  for (const event of events) {
    const eventViews = toDetailViews(event.details)
    if (eventViews.length > 0) views[event.id] = eventViews
  }
  return views
}

/** The url as an `href` only when it parses with protocol `https:`; else null. */
export function safeHttpsHref(url: string): string | null {
  return isHttpsUrl(url) ? url : null
}
