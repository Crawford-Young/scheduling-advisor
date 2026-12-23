import { CARD_LINE_PREFIXES, isRecordOnlySignal } from '@/lib/chat/card-signal'
import { extractText } from '@/lib/chat/message-content'

/** A stored row of the conversation, as the history read returns it. */
interface DatedTurn {
  readonly role: string
  readonly content: unknown
  readonly createdAt: Date
}

const isCardLine = (text: string): boolean =>
  CARD_LINE_PREFIXES.some((prefix) => text.startsWith(prefix))

/**
 * When the question a Retry is about was asked, from the stored rows, oldest
 * first and ending on the turn that runs: what is on the calendar since then
 * may be the cut reply's own work. Typed words are their own question. A card
 * line belongs to the newest typed question no reply has answered; with none,
 * the earliest unanswered line that asked for a reply, so no write the cut turn
 * made falls before it; with neither, itself. Undefined when no turn waits for
 * a reply.
 */
export function retrySince(rows: readonly DatedTurn[]): Date | undefined {
  const lastReply = rows.findLastIndex(({ role }) => role === 'assistant')
  const waiting = rows
    .slice(lastReply + 1)
    .filter(({ role }) => role === 'user')
    .map(({ content, createdAt }) => ({ text: extractText(content), createdAt }))
    .filter(({ text }) => text !== '')
  const question =
    waiting.findLast(({ text }) => !isCardLine(text)) ??
    waiting.find(({ text }) => !isRecordOnlySignal(text)) ??
    waiting.at(-1)
  return question?.createdAt
}
