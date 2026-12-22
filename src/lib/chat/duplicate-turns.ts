import { isRecordOnlySignal } from '@/lib/chat/card-signal'

/**
 * Conversations stored before the Retry dedupe fix (#334, #353) hold the same
 * user turn twice in a row: a Retry stored the resent question again. The
 * rule that repairs them on read (#396): a user row whose text equals the
 * row right after it, with no other row between, is that same turn and is
 * skipped. The same text asked again after a reply is a new question and is
 * kept. Pure: no database, no auth, no env. Oldest first; the last of a run
 * is the one kept: its id is the newest row's, the one the Retry check
 * (`readResentTurn`) compares, so a Retry of a doubled turn still matches.
 * A card line that only records (cybond-specs#52) is never a doubled turn:
 * two cards with the same proposal, both confirmed or denied, send the same
 * line twice, and each line is its own write or refusal.
 */
export function dropAdjacentDuplicateUserTurns<
  T extends { readonly role: string; readonly content: string },
>(rows: readonly T[]): T[] {
  return rows.filter((row, index) => {
    const after = rows[index + 1]
    return !(
      row.role === 'user' &&
      after?.role === 'user' &&
      after.content === row.content &&
      !isRecordOnlySignal(row.content)
    )
  })
}
