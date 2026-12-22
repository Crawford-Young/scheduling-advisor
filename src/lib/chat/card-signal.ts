// cybond-specs#50: pressing Confirm on a proposal card sends the model a user
// turn saying the write already happened. The person never typed it, so no
// screen shows it. It is stored as plain text like any turn, so the text is
// what identifies it, live and after a reload. Client-safe: no server imports.

/** How a confirm signal starts; the cards build it and the system prompt reads it. */
export const CONFIRMED_SIGNAL_PREFIX = '[CONFIRMED] '

/** Whether a user turn's text is a signal for the model only. */
export function isHiddenSignal(text: string): boolean {
  return text.startsWith(CONFIRMED_SIGNAL_PREFIX)
}

/** The line a card sends when the person declines it and gives no reason. */
export const DENY_SIGNAL = '[DENY]'

/**
 * cybond-specs#52: whether a card line only records an outcome. The card has
 * already written (or the person declined with nothing to add), so the server
 * stores the line for the next turn's history and asks the model nothing.
 */
export function isRecordOnlySignal(text: string): boolean {
  return (
    text === DENY_SIGNAL ||
    (text.startsWith(CONFIRMED_SIGNAL_PREFIX) && text.length > CONFIRMED_SIGNAL_PREFIX.length)
  )
}
