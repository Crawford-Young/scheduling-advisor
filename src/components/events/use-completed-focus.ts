'use client'
import * as React from 'react'
import type { EventActionsRow } from '@/components/habits/use-row-actions'
import type { EventGroupsData, EventsListRowData } from './event-table-rows'
import { focusFell } from './focus-fell'

interface MarkedRow {
  readonly id: string
  readonly group: keyof EventGroupsData
  readonly index: number
}

interface CompletedFocus {
  /** For the list's live region, which must be mounted before this has text. */
  readonly announcement: string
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
 * refreshed rows arrive and focus was lost with the old one, focus goes to the
 * event's button where it is now, else the row that took its place (or the one
 * before), else a group's heading.
 */
export function useCompletedFocus(
  groups: EventGroupsData,
  listRef: React.RefObject<HTMLDivElement | null>,
): CompletedFocus {
  const markedRef = React.useRef<MarkedRow | null>(null)
  const [announcement, setAnnouncement] = React.useState('')

  React.useEffect(() => {
    const marked = markedRef.current
    if (marked === null) return
    markedRef.current = null
    if (!focusFell()) return
    const list = listRef.current!
    const moved = list.querySelector(`[data-complete-id="${marked.id}"]`)
    const section = list.querySelector(`#events-${marked.group}`)
    const rows = section?.querySelectorAll('[data-group-rows] > li')
    const row = rows?.[Math.min(marked.index, rows.length - 1)]
    const neighbor = row?.querySelector('[data-complete-id]') ?? row?.querySelector('button')
    const target = [moved, neighbor].find(shown)
    const heading = (section ?? list).querySelector<HTMLElement>('[data-group-toggle]')
    ;(target ?? heading)?.focus()
  }, [groups, listRef])

  function completeSaved({ id, title }: EventActionsRow, completed: boolean): void {
    const group = groups.past.rows.some(isRowOf(id)) ? 'past' : 'upcoming'
    markedRef.current = { id, group, index: groups[group].rows.findIndex(isRowOf(id)) }
    setAnnouncement(completed ? `Marked ${title} complete.` : `Marked ${title} pending.`)
  }

  return { announcement, completeSaved }
}
