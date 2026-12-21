/**
 * Conversations stored before the Retry dedupe fix (#334, #353) hold the same
 * user turn twice in a row: a Retry stored the resent question again. The
 * rule that repairs them on read (#396): a user row whose text equals the
 * row right before it, with no other row between, is that same turn and is
 * skipped. The same text asked again after a reply is a new question and is
 * kept. Pure: no database, no auth, no env. Oldest first; the first of a run
 * is the one kept.
 */
export function dropAdjacentDuplicateUserTurns<
  T extends { readonly role: string; readonly content: string },
>(rows: readonly T[]): T[] {
  return rows.filter((row, index) => {
    const before = rows[index - 1]
    return !(row.role === 'user' && before?.role === 'user' && before.content === row.content)
  })
}
