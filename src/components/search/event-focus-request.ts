// The search result chosen, handed to the calendar in memory: it may be about to
// open, or be open already at the same address. A reload forgets it.
export interface EventFocusRequest {
  readonly title: string
  readonly start: Date
  /** The `?date=` the search is navigating to, its only parameter. */
  readonly date: string
}

// A request nothing took in this long belongs to a visit that never happened.
const LIFETIME_MS = 30_000

let pending: (EventFocusRequest & { readonly askedAt: number }) | null = null
const listeners = new Set<() => void>()

export function requestEventFocus(request: EventFocusRequest): void {
  pending = { ...request, askedAt: Date.now() }
  listeners.forEach((listener) => listener())
}

/** Takes the pending request, if any: it is handed out once. */
export function takeEventFocus(): EventFocusRequest | null {
  const request = pending
  pending = null
  return request && Date.now() - request.askedAt < LIFETIME_MS ? request : null
}

/** Calls `listener` now and after each new request; returns the unsubscribe. */
export function onEventFocusRequest(listener: () => void): () => void {
  listeners.add(listener)
  listener()
  return () => listeners.delete(listener)
}
