import type { UIMessage } from 'ai'
import { CONFIRMED_SIGNAL_PREFIX } from '@/lib/chat/card-signal'

// A reply that fails takes its cards off the screen, the ones the person
// confirmed included. Their changes are saved, so a plain row per change stays
// in the reply's place, for as long as the page is open. Never sent and never
// stored: the [CONFIRMED] line is what Cy hears. Client-safe, no server imports.

/** The confirmed lines of a dropped reply, and the message its row follows. */
export interface ConfirmedRecord {
  /** The dropped reply's id. */
  readonly id: string
  readonly afterId: string | undefined
  readonly lines: readonly string[]
}

interface ConfirmedMetadata {
  readonly confirmed: readonly string[]
}

const CONFIRMED_LABEL = 'Confirmed: '

/** The rows a `[CONFIRMED]` signal reads as: one per change it names. */
function rowsOf(signal: string): string[] {
  return signal
    .split('\n')
    .map((line) => `${CONFIRMED_LABEL}${line.slice(CONFIRMED_SIGNAL_PREFIX.length)}`)
}

function toMessage({ id, lines }: ConfirmedRecord): UIMessage {
  const metadata: ConfirmedMetadata = { confirmed: lines.flatMap(rowsOf) }
  return { id: `confirmed-${id}`, role: 'assistant', parts: [], metadata }
}

/** `messages` with each record's row after the question its reply answered. */
export function withConfirmedRecords(
  messages: readonly UIMessage[],
  records: readonly ConfirmedRecord[],
): readonly UIMessage[] {
  const shown = records.filter(({ lines }) => lines.length > 0)
  if (shown.length === 0) return messages
  return messages.flatMap((message) => [
    message,
    ...shown.filter(({ afterId }) => afterId === message.id).map(toMessage),
  ])
}

/** The rows a message made by `withConfirmedRecords` shows; undefined for any other. */
export function confirmedRows(message: UIMessage): readonly string[] | undefined {
  const { metadata } = message
  return typeof metadata === 'object' && metadata !== null && 'confirmed' in metadata
    ? (metadata as ConfirmedMetadata).confirmed
    : undefined
}
