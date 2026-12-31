'use client'
import * as React from 'react'
import type { EventActionsRow } from '@/components/habits/use-row-actions'
import type { EventGroupsData, EventsListRowData } from './event-table-rows'
import { useAnnouncement } from '@/components/common/use-announcement'
import { focusInPlace } from '@/lib/focus-in-place'
import { focusFell } from './focus-fell'

interface MarkedRow {
  readonly group: keyof EventGroupsData
  readonly index: number
}

interface RowMoveFocus {
  /** For the list's live region, which must be mounted before this has text. */
  readonly announcement: React.JSX.Element | null
  readonly completeSaved: (event: EventActionsRow, completed: boolean) => void
  /** A series or a one-off was deleted from its row; no `title` when it only may have been. */
  readonly deleted: (kind: EventsListRowData['kind'], id: string, title?: string) => void
}

function isRowOf(kind: EventsListRowData['kind'], id: string): (row: EventsListRowData) => boolean {
  return (row) => row.kind === kind && (row.kind === 'event' ? row.event.id : row.series.id) === id
}

const GROUPS: readonly (keyof EventGroupsData)[] = ['recurring', 'upcoming', 'past']

function shown(element: Element | null | undefined): element is HTMLElement {
  return element instanceof HTMLElement && element.closest('[hidden]') === null
}

/**
 * Marking a one-off complete or pending can move it to another group, and a
 * delete takes a row away. Once the refreshed rows arrive and focus was lost
 * with the old one, focus stays where it was in the list: the row that took its
 * place (or the one before), else a group's heading, else what stands in for an
 * empty list. It does not follow the event, which would scroll the page.
 */
export function useCompletedFocus(
  groups: EventGroupsData,
  listRef: React.RefObject<HTMLDivElement | null>,
  /** The search and filters shown: what was said under others is dropped. */
  filters: string,
): RowMoveFocus {
  const markedRef = React.useRef<MarkedRow | null>(null)
  const { announcement, announce } = useAnnouncement()
  const [saidUnder, setSaidUnder] = React.useState(filters)
  // While drawing, so no frame reads the old line out with the new results.
  if (saidUnder !== filters) {
    setSaidUnder(filters)
    announce('')
  }

  React.useEffect(() => {
    const marked = markedRef.current
    if (marked === null) return
    markedRef.current = null
    if (!focusFell()) return
    const list = listRef.current!
    const section = list.querySelector(`#events-${marked.group}`)
    const rows = section?.querySelectorAll('[data-group-rows] > li')
    const row = rows?.[Math.min(marked.index, rows.length - 1)]
    // A series has no complete button: its track switch, not the expander ahead of it.
    const neighbor =
      row?.querySelector('[data-complete-id]') ?? row?.querySelector('[role="switch"]')
    const heading = (section ?? list).querySelector<HTMLElement>('[data-group-toggle]')
    const emptied = list.querySelector<HTMLElement>('[data-events-empty]')
    focusInPlace(shown(neighbor) ? neighbor : (heading ?? emptied))
  }, [groups, listRef])

  function completeSaved({ id, title }: EventActionsRow, completed: boolean): void {
    announce(completed ? `Marked ${title} complete.` : `Marked ${title} pending.`)
    // Some browsers focus no button on a tap: there is no focus to keep then.
    if (focusFell()) return
    mark('event', id)
  }

  function deleted(kind: EventsListRowData['kind'], id: string, title?: string): void {
    if (title !== undefined) announce(`Deleted ${title}.`)
    mark(kind, id)
  }

  function mark(kind: EventsListRowData['kind'], id: string): void {
    const isRow = isRowOf(kind, id)
    const group = GROUPS.find((name) => groups[name].rows.some(isRow))!
    markedRef.current = { group, index: groups[group].rows.findIndex(isRow) }
  }

  return { announcement, completeSaved, deleted }
}
