/** What a chat with Cy shows: what the server holds, and what was said since. */
import type { ChatCard, ChatMessage, Ending, StreamLine } from './chat-types'

const SAID = /^(Proposed|Confirmed): (.*)$/

/** A part of a reply. A `line` stands for a card that is not on this phone any more. */
export type Piece =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'card'; readonly card: ChatCard }
  | { readonly kind: 'line'; readonly said: 'Proposed' | 'Confirmed'; readonly text: string }

/** A message sent since the app was opened, and what came of it. */
export interface Turn {
  readonly chatId: string
  readonly messageId: string
  readonly text: string
  readonly pieces: readonly Piece[]
  /** `finding`: its connection was lost. `lost`: and the chat was loaded since. */
  readonly state: 'writing' | 'finding' | 'lost' | Ending
}

export type Row =
  | { readonly id: string; readonly text: string }
  | { readonly id: string; readonly pieces: readonly Piece[] }

export interface Tail {
  readonly how: 'writing' | 'looking' | 'unanswered' | Exclude<Ending, 'done'>
  /** What to send again. */
  readonly again?: { readonly id: string; readonly text: string }
}

export function withLine(pieces: readonly Piece[], line: StreamLine): readonly Piece[] {
  if (line.type === 'card') return [...pieces, { kind: 'card', card: line.card }]
  if (line.type !== 'text') return pieces
  const last = pieces.at(-1)
  return last?.kind === 'text'
    ? [...pieces.slice(0, -1), { kind: 'text', text: last.text + line.text }]
    : [...pieces, { kind: 'text', text: line.text }]
}

/** A stored reply. The cards still on this phone take the places of their lines, in order. */
export function piecesOf(stored: string, cards: readonly ChatCard[]): readonly Piece[] {
  const left = cards.map((card): Piece => ({ kind: 'card', card }))
  const pieces: Piece[] = []
  let words: string[] = []
  const endWords = (): void => {
    const text = words.join('\n').trim()
    if (text !== '') pieces.push({ kind: 'text', text })
    words = []
  }
  for (const line of stored.split('\n')) {
    const [, said, text = ''] = SAID.exec(line) ?? []
    if (said === undefined) {
      words.push(line)
      continue
    }
    endWords()
    pieces.push(left.shift() ?? { kind: 'line', said: said as 'Proposed' | 'Confirmed', text })
  }
  endWords()
  return [...pieces, ...left]
}

const cardsOf = ({ pieces }: Turn): readonly ChatCard[] =>
  pieces.flatMap((piece) => (piece.kind === 'card' ? [piece.card] : []))

/** Drawn as it came: the same reply as it is stored says less of its cards. */
const isWhole = ({ state }: Turn): boolean =>
  state === 'writing' || state === 'done' || state === 'stopped_early'

const isReply = ({ role }: ChatMessage): boolean => role === 'assistant'

/** What follows the message at `at`, up to the next one of the person. */
function repliesTo(messages: readonly ChatMessage[], at: number): readonly ChatMessage[] {
  const after = messages.slice(at + 1)
  const next = after.findIndex(({ role }) => role === 'user')
  return (next < 0 ? after : after.slice(0, next)).filter(isReply)
}

/** The messages of one chat, with the turns of that chat. */
export function rowsOf(messages: readonly ChatMessage[], turns: readonly Turn[]): readonly Row[] {
  const byId = new Map(turns.map((turn) => [turn.messageId, turn]))
  const rows: Row[] = []
  const live = ({ messageId, pieces }: Turn): void => {
    if (pieces.length > 0) rows.push({ id: `reply-${messageId}`, pieces })
  }
  let turn: Turn | undefined
  messages.forEach((message, at) => {
    if (message.role === 'user') {
      rows.push({ id: message.id, text: message.text })
      turn = byId.get(message.id)
      byId.delete(message.id)
      if (turn !== undefined && (isWhole(turn) || repliesTo(messages, at).length === 0)) live(turn)
      return
    }
    if (!isReply(message) || (turn !== undefined && isWhole(turn))) return
    const pieces = piecesOf(message.text, turn === undefined ? [] : cardsOf(turn))
    turn = undefined
    if (pieces.length > 0) rows.push({ id: message.id, pieces })
  })
  for (const unheld of byId.values()) {
    rows.push({ id: unheld.messageId, text: unheld.text })
    live(unheld)
  }
  return rows
}

/** What to say below the last message, if anything. */
export function tailOf(
  messages: readonly ChatMessage[],
  turns: readonly Turn[],
  replyPending: boolean,
): Tail | null {
  const at = messages.findLastIndex(({ role }) => role === 'user')
  const asked = messages[at]
  const unheld = turns
    .filter(({ messageId }) => messages.every(({ id }) => id !== messageId))
    .at(-1)
  const turn = unheld ?? turns.find(({ messageId }) => messageId === asked?.id)
  const last = unheld === undefined ? asked : { id: unheld.messageId, text: unheld.text }
  if (last === undefined) return null
  const again = { id: last.id, text: last.text }

  switch (turn?.state) {
    case 'writing':
      return { how: 'writing' }
    case 'finding':
      return { how: 'looking' }
    case 'done':
      return null
    case 'stopped_early':
      return { how: 'stopped_early' }
  }
  if (unheld === undefined && repliesTo(messages, at).length > 0) return null
  if (replyPending) return { how: 'looking' }
  if (turn?.state === 'refused') return { how: 'refused' }
  if (turn?.state === 'cut_off' || turn?.state === 'failed') return { how: turn.state, again }
  return { how: messages.at(-1)?.role === 'cut_off' ? 'cut_off' : 'unanswered', again }
}
