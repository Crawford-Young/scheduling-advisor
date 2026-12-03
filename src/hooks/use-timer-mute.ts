import { useSyncExternalStore } from 'react'

export const TIMER_MUTE_STORAGE_KEY = 'session-timer-muted'
const MUTED_VALUE = '1'

const listeners = new Set<() => void>()
// The choice for this page load. localStorage is the source of truth only while
// it both reads and writes: once a write fails (blocked or full storage), the
// stored value is stale and this in-memory choice wins.
let memoryMuted = false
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
  if (!storageWritable) return memoryMuted
  try {
    return window.localStorage.getItem(TIMER_MUTE_STORAGE_KEY) === MUTED_VALUE
  } catch {
    return memoryMuted
  }
}

function getServerSnapshot(): boolean {
  return false
}

function setMuted(muted: boolean): void {
  memoryMuted = muted
  try {
    if (muted) window.localStorage.setItem(TIMER_MUTE_STORAGE_KEY, MUTED_VALUE)
    else window.localStorage.removeItem(TIMER_MUTE_STORAGE_KEY)
  } catch {
    storageWritable = false
  }
  notify()
}

/**
 * The session timer's mute toggle, persisted in localStorage. Read through
 * `useSyncExternalStore` with an unmuted server snapshot, so the stored value is
 * only read after hydration — never in a `useState` initializer.
 */
export function useTimerMute(): readonly [boolean, (muted: boolean) => void] {
  const muted = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
  return [muted, setMuted] as const
}
