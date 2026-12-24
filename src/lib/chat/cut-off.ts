// #894 ruling: a chat turn cut by its deadline is not charged, nor is one whose
// connection to the model was lost. The route stores a cut-off marker row in its
// place (a `messages` row with this role and empty content), so a reload shows
// "Cy was cut off" under the question, and its Retry runs the turn again,
// charged normally. Client-safe, no server imports: the route, the history
// reads and the chat panel share it.

/**
 * The marker row's `messages.role`. Never 'user' or 'assistant', so no model
 * history, Retry check or preview reads it as a turn: those reads leave it
 * out in SQL, and `toModelTurns` drops any non-turn role besides.
 */
export const CUT_OFF_ROLE = 'cut_off'

/** What the marker row reads in the chat: plain text from our own code. */
export const CUT_OFF_NOTE = 'Cy was cut off.'

/** A marker's UIMessage metadata, set on a replayed one and on a turn cut live (#897). */
export interface CutOffMetadata {
  readonly cutOff: true
}

export const CUT_OFF_METADATA: CutOffMetadata = { cutOff: true }

/** Whether a chat message is a cut-off marker, replayed or live. */
export function isCutOffMessage(message: { readonly metadata?: unknown }): boolean {
  const { metadata } = message
  return typeof metadata === 'object' && metadata !== null && 'cutOff' in metadata
    ? metadata.cutOff === true
    : false
}

/**
 * The stored rows a reload shows, oldest first. A marker stays while its turn
 * is unanswered: it ends the history, or a new question follows it. A marker
 * a Retry answered (an assistant row follows) is dropped, and a turn cut off
 * more than once keeps only its newest marker.
 */
export function shownCutOffs<T extends { readonly role: string }>(rows: readonly T[]): T[] {
  return rows.filter((row, index) => {
    if (row.role !== CUT_OFF_ROLE) return true
    const next = rows[index + 1]
    return next === undefined || next.role === 'user'
  })
}
