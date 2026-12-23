import { isRecordOnlySignal } from '@/lib/chat/card-signal'
import { extractText } from '@/lib/chat/message-content'

/** A stored row of the conversation, as the history read returns it. */
interface DatedTurn {
  readonly role: string
  readonly content: unknown
  readonly createdAt: Date
}

/**
 * When the question a Retry is about was asked, from the stored rows, oldest
 * first and ending on the turn that runs: what is on the calendar since then
 * may be the cut reply's own work. The retried turn answers every question no
 * reply has answered, so it is the earliest of them that asked for a reply:
 * no write a cut reply made falls before it. With only record-only card lines
 * waiting, it is the newest of those. Undefined when no turn waits for a reply.
 */
export function retrySince(rows: readonly DatedTurn[]): Date | undefined {
  const lastReply = rows.findLastIndex(({ role }) => role === 'assistant')
  const waiting = rows
    .slice(lastReply + 1)
    .filter(({ role }) => role === 'user')
    .map(({ content, createdAt }) => ({ text: extractText(content), createdAt }))
    .filter(({ text }) => text !== '')
  const question = waiting.find(({ text }) => !isRecordOnlySignal(text)) ?? waiting.at(-1)
  return question?.createdAt
}
