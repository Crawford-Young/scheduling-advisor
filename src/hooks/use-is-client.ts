import { useSyncExternalStore } from 'react'

// Nothing to subscribe to: the value only differs between the server render
// and the browser, never over time.
function subscribe(): () => void {
  return noopUnsubscribe
}

function noopUnsubscribe(): void {}

function getClientSnapshot(): boolean {
  return true
}

function getServerSnapshot(): boolean {
  return false
}

/**
 * False on the server and during hydration, true afterwards — for output that
 * depends on browser-only state (e.g. the viewer's time zone). Hydration-safe,
 * unlike a `useState` initializer that reads browser state.
 */
export function useIsClient(): boolean {
  return useSyncExternalStore(subscribe, getClientSnapshot, getServerSnapshot)
}
