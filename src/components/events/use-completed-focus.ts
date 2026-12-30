'use client'
import * as React from 'react'
import type { EventActionsRow } from '@/components/habits/use-row-actions'
import type { EventGroupsData, EventsListRowData } from './event-table-rows'
import { useAnnouncement } from '@/components/common/use-announcement'
import { focusFell } from './focus-fell'

interface MarkedRow {
  readonly id: string
  readonly group: keyof EventGroupsData
  readonly index: number
}

interface CompletedFocus {
  /** For the list's live region, which must be mounted before this has text. */
  readonly announcement: React.JSX.Element | null
  readonly completeSaved: (event: EventActionsRow, completed: boolean) => void
}

function isRowOf(id: string): (row: EventsListRowData) => boolean {
  return (row) => row.kind === 'event' && row.event.id === id
}

function shown(element: Element | null | undefined): element is HTMLElement {
  return element instanceof HTMLElement && element.closest('[hidden]') === null
}

/**
 * Marking a one-off complete or pending can move it to another group. Once the
 * refreshed rows arrive and focus was lost with the old one, focus stays where
 * it was in the list: the row that took its place (or the one before), else a
 * group's heading. It does not follow the event, which would scroll the page.
 */
export function useCompletedFocus(
  groups: EventGroupsData,
  listRef: React.RefObject<HTMLDivElement | null>,
): CompletedFocus {
  const markedRef = React.useRef<MarkedRow | null>(null)
  const { announcement, announce } = useAnnouncement()

  React.useEffect(() => {
    const marked = markedRef.current
    if (marked === null) return
    markedRef.current = null
    if (!focusFell()) return
    const list = listRef.current!
    const section = list.querySelector(`#events-${marked.group}`)
    const rows = section?.querySelectorAll('[data-group-rows] > li')
    const row = rows?.[Math.min(marked.index, rows.length - 1)]
    const neighbor = row?.querySelector('[data-complete-id]') ?? row?.querySelector('button')
    const heading = (section ?? list).querySelector<HTMLElement>('[data-group-toggle]')
    ;(shown(neighbor) ? neighbor : heading)?.focus()
  }, [groups, listRef])

  function completeSaved({ id, title }: EventActionsRow, completed: boolean): void {
    announce(completed ? `Marked ${title} complete.` : `Marked ${title} pending.`)
    // Some browsers focus no button on a tap: there is no focus to keep then.
    if (focusFell()) return
    const group = groups.past.rows.some(isRowOf(id)) ? 'past' : 'upcoming'
    markedRef.current = { id, group, index: groups[group].rows.findIndex(isRowOf(id)) }
  }

  return { announcement, completeSaved }
}
