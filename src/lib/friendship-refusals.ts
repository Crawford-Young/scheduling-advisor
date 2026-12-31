// The refusals a friend action gives when the page it came from is out of date.
// Plain and shared, so the button can tell them from a failure worth a retry.

export const REQUEST_NOT_FOUND = 'Request not found'
export const FRIENDSHIP_NOT_FOUND = 'Friendship not found'
export const ALREADY_CONNECTED = 'A request or friendship already exists'

const OUT_OF_DATE: ReadonlySet<unknown> = new Set([
  REQUEST_NOT_FOUND,
  FRIENDSHIP_NOT_FOUND,
  ALREADY_CONNECTED,
])

/** True when the two people's friendship is no longer what the page showed. */
export function isOutOfDateRefusal(error: unknown): boolean {
  return OUT_OF_DATE.has(error)
}
