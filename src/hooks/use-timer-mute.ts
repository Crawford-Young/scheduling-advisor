import { useSyncExternalStore } from 'react'

export const TIMER_MUTE_STORAGE_KEY = 'session-timer-muted'
const MUTED_VALUE = '1'

const listeners = new Set<() => void>()
// The choice for this page load when localStorage is unavailable (e.g. blocked
// storage); localStorage wins whenever it can be read.
let memoryMuted = false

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
    // Storage unavailable: the in-memory choice still holds for this page.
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
