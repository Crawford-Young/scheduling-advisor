/**
 * The messages to Cy that the server doesn't have yet, or not as far as the phone knows. It is the
 * only place of such a message: one that is taken leaves it, and is the server's from then on.
 */
import type { Failure } from './cy-text'

/** Enough to find a message's place again, also when the server lists some of these no more. */
const MOST_ABOVE = 20
/** The server has the message already, and does nothing with it again. */
const HAS_IT: readonly (string | undefined)[] = ['already_stored', 'already_answered']

export interface Unsent {
  readonly chatId: string
  /** Given once, however often it is sent: by it the server knows a message it has. */
  readonly id: string
  readonly text: string
  readonly state: 'sending' | 'not_sent'
  /** Why it was not sent. Null when nobody knows, and while it is on its way. */
  readonly why: Failure | null
  /** The person's messages above it when it was typed. Null when the chat wasn't loaded then. */
  readonly above: readonly string[] | null
}

/** Always in the order typed. */
export type Outbox = readonly Unsent[]

export type OutboxEvent =
  | ({ readonly type: 'typed' } & Pick<Unsent, 'chatId' | 'id' | 'text' | 'above'>)
  /** A line of the reply came, whatever it says. */
  | { readonly type: 'taken'; readonly id: string }
  /** The server refused it, or no answer came. */
  | { readonly type: 'failed'; readonly id: string; readonly why: Failure }
  /** The server's list of a chat: the ids of the person's messages. It may be an old one. */
  | { readonly type: 'listed'; readonly chatId: string; readonly ids: readonly string[] }
  | { readonly type: 'retried'; readonly id: string }
  | { readonly type: 'deleted'; readonly id: string }
  /** What an earlier run of the app left. */
  | { readonly type: 'started'; readonly kept: Outbox }
  /** The chat goes on under another id. */
  | { readonly type: 'moved'; readonly from: string; readonly to: string }
  /** The person signed out, or it was another person's. */
  | { readonly type: 'cleared'; readonly ids: readonly string[] }

export const lastAbove = (ids: readonly string[]): readonly string[] => ids.slice(-MOST_ABOVE)

const without = (outbox: Outbox, id: string): Outbox => outbox.filter((one) => one.id !== id)

const change = (outbox: Outbox, id: string, part: Partial<Unsent>): Outbox =>
  outbox.map((one) => (one.id === id ? { ...one, ...part } : one))

/** Being in the list says that the server has it. Not being there says nothing. */
function listed(outbox: Outbox, chatId: string, ids: readonly string[]): Outbox {
  const above = [...ids]
  return outbox.flatMap((one) => {
    if (one.chatId !== chatId) return [one]
    if (ids.includes(one.id)) return []
    const placed = one.above === null ? { ...one, above: lastAbove(above) } : one
    above.push(one.id)
    return [placed]
  })
}

/** Nobody hears of a request of an earlier run any more. */
function started(outbox: Outbox, kept: Outbox): Outbox {
  const known = new Set(outbox.map(({ id }) => id))
  const before = kept.filter(({ id }) => !known.has(id) && known.add(id))
  return [...before.map((one): Unsent => ({ ...one, state: 'not_sent' })), ...outbox]
}

export function outboxAfter(outbox: Outbox, event: OutboxEvent): Outbox {
  switch (event.type) {
    case 'typed': {
      const { chatId, id, text, above } = event
      return [...outbox, { chatId, id, text, state: 'sending', why: null, above }]
    }
    case 'taken':
      return without(outbox, event.id)
    case 'failed':
      return HAS_IT.includes(event.why.code)
        ? without(outbox, event.id)
        : change(outbox, event.id, { state: 'not_sent', why: event.why })
    case 'listed':
      return listed(outbox, event.chatId, event.ids)
    case 'retried':
      return change(outbox, event.id, { state: 'sending', why: null })
    case 'deleted':
      return outbox.filter(({ id, state }) => id !== event.id || state === 'sending')
    case 'started':
      return started(outbox, event.kept)
    case 'moved':
      return outbox.map((one) => (one.chatId === event.from ? { ...one, chatId: event.to } : one))
    case 'cleared':
      return outbox.filter(({ id }) => !event.ids.includes(id))
  }
}
