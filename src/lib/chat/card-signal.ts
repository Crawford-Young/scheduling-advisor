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
