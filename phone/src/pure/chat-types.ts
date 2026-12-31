/** The shapes of the chats with Cy, as the API answers them (`docs/api/api-v1.schema.json`). */

export interface ChatListItem {
  readonly id: string
  /** Null until the first message was answered. */
  readonly title: string | null
  readonly updatedAt: string
}

export interface ChatMessage {
  /** For a message of the person: the id the app sent it with. */
  readonly id: string
  /** `cut_off` is no message: the reply to the one above it was cut off. */
  readonly role: 'user' | 'assistant' | 'cut_off'
  readonly text: string
}

export interface Chat extends ChatListItem {
  readonly canSend: boolean
  /** Cy is still writing the reply to the last message. */
  readonly replyPending: boolean
  /** Oldest first. */
  readonly messages: readonly ChatMessage[]
}

export type CardAction = 'add' | 'change' | 'move' | 'delete' | 'create' | 'log'

/** Something Cy proposes; nothing happens before the person says so. */
export interface ChatCard {
  readonly id: string
  readonly kind: 'add_event' | 'change_event' | 'habit' | 'measure_entry' | 'other'
  /** Null only for `other`. */
  readonly action: CardAction | null
  readonly title: string
  /** How it is now, a line each. */
  readonly before: readonly string[]
  /** How it would be, a line each; empty for a delete. */
  readonly lines: readonly string[]
  readonly notes: readonly string[]
  /** The server's own: it goes back as it came. */
  readonly proposal: Readonly<Record<string, unknown>> | null
}

/** How a reply ended. */
export type Ending = 'done' | 'stopped_early' | 'refused' | 'cut_off' | 'failed'

/** One line of a reply while it is written. */
export type StreamLine =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'card'; readonly card: ChatCard }
  | { readonly type: 'waiting' }
  | { readonly type: 'end'; readonly how: Ending }

export type CardOutcome =
  'done' | 'missing' | 'changed' | 'fixed' | 'goal' | 'declined' | 'invalid' | 'failed'

export interface CardResults {
  readonly results: readonly { readonly id: string; readonly outcome: CardOutcome }[]
}
