import { createStoredFlag } from './create-stored-flag'

export const TIMER_MUTE_STORAGE_KEY = 'session-timer-muted'

/**
 * The session timer's mute toggle, persisted in localStorage. Read through
 * `useSyncExternalStore` with an unmuted server snapshot, so the stored value is
 * only read after hydration — never in a `useState` initializer.
 */
export const useTimerMute = createStoredFlag(TIMER_MUTE_STORAGE_KEY)
