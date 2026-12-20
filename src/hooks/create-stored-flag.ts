import { useSyncExternalStore } from 'react'

const SET_VALUE = '1'

/**
 * A boolean kept per browser in localStorage under `key`, as a hook.
 *
 * Read through `useSyncExternalStore` with an unset server snapshot, so the
 * stored value is only read after hydration, never in a `useState` initializer.
 * localStorage is the source of truth only while it both reads and writes: once
 * a write fails (blocked or full storage), the stored value is stale and the
 * in-memory choice for this page load wins. Every access is in try/catch.
 */
export function createStoredFlag(key: string): () => readonly [boolean, (value: boolean) => void] {
  const listeners = new Set<() => void>()
  let memory = false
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
    if (!storageWritable) return memory
    try {
      return window.localStorage.getItem(key) === SET_VALUE
    } catch {
      return memory
    }
  }

  function getServerSnapshot(): boolean {
    return false
  }

  function set(value: boolean): void {
    memory = value
    try {
      if (value) window.localStorage.setItem(key, SET_VALUE)
      else window.localStorage.removeItem(key)
    } catch {
      storageWritable = false
    }
    notify()
  }

  return function useStoredFlag() {
    const value = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
    return [value, set] as const
  }
}
