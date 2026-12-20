import { useSyncExternalStore } from 'react'

export const DAY_EVENTS_OPEN_STORAGE_KEY = 'cybond:day-check-in-events-open'
const OPEN_VALUE = '1'

const listeners = new Set<() => void>()
// The choice for this page load. localStorage is the source of truth only while
// it both reads and writes: once a write fails (blocked or full storage), the
// stored value is stale and this in-memory choice wins.
let memoryOpen = false
let storageWritable = true

function notify(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  window.addEventListener('storage', listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', listener)
  }
}

function getSnapshot(): boolean {
  if (!storageWritable) return memoryOpen
  try {
    return window.localStorage.getItem(DAY_EVENTS_OPEN_STORAGE_KEY) === OPEN_VALUE
  } catch {
    return memoryOpen
  }
}

function getServerSnapshot(): boolean {
  return false
}

function setOpen(open: boolean): void {
  memoryOpen = open
  try {
    if (open) window.localStorage.setItem(DAY_EVENTS_OPEN_STORAGE_KEY, OPEN_VALUE)
    else window.localStorage.removeItem(DAY_EVENTS_OPEN_STORAGE_KEY)
  } catch {
    storageWritable = false
  }
  notify()
}

/**
 * Whether the day check-in's Did / Didn't list is expanded, remembered per
 * browser in localStorage. Collapsed on the server and until storage is read
 * after hydration (`useSyncExternalStore`), never in a `useState` initializer.
 */
export function useDayEventsOpen(): readonly [boolean, (open: boolean) => void] {
  const open = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
  return [open, setOpen] as const
}
