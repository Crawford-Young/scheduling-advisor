// The row "Show it" is after (cybond-specs#87). The notice belongs to "New event"
// and the row to the list, so the ask waits here until the list shows the search
// that was made for it.
import * as React from 'react'

export interface WantedRow {
  /** The list's own key of the entry: `event-<id>` or `series-<id>`. */
  readonly key: string
  /** The search the view must hold before the list looks for it. */
  readonly q: string
}

let wanted: WantedRow | null = null
const listeners = new Set<() => void>()

function set(next: WantedRow | null): void {
  wanted = next
  listeners.forEach((notify) => notify())
}

export function showRow(row: WantedRow): void {
  set(row)
}

export function rowShown(): void {
  set(null)
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => {
    listeners.delete(onChange)
  }
}

export function useWantedRow(): WantedRow | null {
  return React.useSyncExternalStore(
    subscribe,
    () => wanted,
    () => null,
  )
}
