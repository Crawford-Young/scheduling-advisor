import { useCallback, useSyncExternalStore } from 'react'

// The server cannot know the width: it (and the hydration pass) answers false,
// then the client snapshot takes over without a mismatch.
function serverSnapshot(): boolean {
  return false
}

/** True while `query` matches; false on the server and during hydration. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void): (() => void) => {
      const mql = window.matchMedia(query)
      mql.addEventListener('change', onChange)
      return () => mql.removeEventListener('change', onChange)
    },
    [query],
  )
  const snapshot = useCallback((): boolean => window.matchMedia(query).matches, [query])
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot)
}
