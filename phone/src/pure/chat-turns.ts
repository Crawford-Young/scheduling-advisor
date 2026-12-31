/** What a chat with Cy shows: what the server holds, and what was said since. */
import type { Chat, ChatCard, ChatMessage, Ending, StreamLine } from './chat-types'
import type { Failure } from './cy-text'
import type { Outbox, Unsent } from './outbox'

const SAID = /^(Proposed|Confirmed): (.*)$/

/** A part of a reply. A `line` stands for a card that is not on this phone any more. */
export type Piece =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'card'; readonly card: ChatCard }
  | { readonly kind: 'line'; readonly said: 'Proposed' | 'Confirmed'; readonly text: string }

/** A message the server took since the app was opened, and what came of it. */
export interface Turn {
  readonly messageId: string
  readonly text: string
  readonly pieces: readonly Piece[]
  /**
   * `asking`: asked for once more, and nothing came back yet. `finding`: the connection was lost,
   * and the chat is loaded until it has the reply. `left`: how it stands, the loaded chat tells.
   */
  readonly state: 'asking' | 'writing' | 'finding' | 'left' | Ending
  /** The person's messages above it. Null when the chat wasn't loaded. */
  readonly above: readonly string[] | null
  /** Why the last try to ask for it once more came to nothing. */
  readonly why?: Failure
  /** The server would not have it answered again, so asking once more brings nothing. */
  readonly isStuck?: boolean
}

export type Row = { readonly id: string } & (
  | { readonly text: string; readonly unsent?: Pick<Unsent, 'state' | 'why'> }
  | { readonly pieces: readonly Piece[] }
)

/** How the last message stands that the server has. */
export interface Tail {
  readonly how: 'writing' | 'looking' | 'unanswered' | 'stuck' | Exclude<Ending, 'done'>
  /** What to ask for once more. */
  readonly again?: { readonly id: string; readonly text: string }
  /** Why that came to nothing the last time. */
  readonly why?: Failure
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

/** Whether the loaded chat has a reply to this message. */
function isAnswered(messages: readonly ChatMessage[], messageId: string): boolean {
  const at = messages.findIndex(({ id }) => id === messageId)
  return at >= 0 && repliesTo(messages, at).length > 0
}

/** The turns once a chat was loaded: a reply that is there by now is waited for no more. */
export function settled(turns: readonly Turn[], { messages }: Chat): readonly Turn[] {
  return turns.map((turn) =>
    turn.state === 'finding' && isAnswered(messages, turn.messageId)
      ? { ...turn, state: 'left' }
      : turn,
  )
}

/** Before the first later message of the server's, as far down as the messages above it are. */
function placeIn(
  items: readonly { readonly id: string; readonly role: string }[],
  above: readonly string[] | null,
): number {
  if (above === null) return items.length
  const last = items.findLastIndex(({ id }) => above.includes(id))
  const next = items.findIndex(({ role }, at) => at > last && role === 'user')
  return next < 0 ? items.length : next
}

/** What the server has: its list, and what it took since that was loaded. */
function heldBy(messages: readonly ChatMessage[], turns: readonly Turn[]): readonly ChatMessage[] {
  const held = [...messages]
  for (const turn of turns) {
    const { messageId: id, text, above } = turn
    if (held.some((message) => message.id === id)) continue
    const at = placeIn(held, above)
    // Of the same words sent twice in a row the server lists only the later ones.
    const isRepeated = held.slice(at).some((one) => one.role === 'user' && one.text === text)
    if (isWhole(turn) || !isRepeated) held.splice(at, 0, { id, role: 'user', text })
  }
  return held
}

/** The person's messages in this chat, for the place of the next one. */
export function askedIn(
  messages: readonly ChatMessage[],
  turns: readonly Turn[],
): readonly string[] {
  return heldBy(messages, turns).flatMap(({ id, role }) => (role === 'user' ? [id] : []))
}

/** One chat as it is drawn: what the server has in its order, and what it doesn't have between. */
export function rowsOf(
  messages: readonly ChatMessage[],
  turns: readonly Turn[],
  outbox: Outbox = [],
): readonly Row[] {
  const held = heldBy(messages, turns)
  const items: (ChatMessage | (Unsent & { readonly role: 'unsent' }))[] = [...held]
  for (const one of outbox) {
    if (held.some(({ id }) => id === one.id)) continue
    items.splice(placeIn(items, one.above), 0, { ...one, role: 'unsent' })
  }

  const byId = new Map(turns.map((turn) => [turn.messageId, turn]))
  const rows: Row[] = []
  let turn: Turn | undefined
  for (const item of items) {
    if (item.role === 'unsent') {
      const { id, text, state, why } = item
      rows.push({ id, text, unsent: { state, why } })
    } else if (item.role === 'user') {
      rows.push({ id: item.id, text: item.text })
      turn = byId.get(item.id)
      if (turn === undefined || turn.pieces.length === 0) continue
      if (isWhole(turn) || !isAnswered(messages, item.id)) {
        rows.push({ id: `reply-${item.id}`, pieces: turn.pieces })
      }
    } else if (isReply(item) && (turn === undefined || !isWhole(turn))) {
      const pieces = piecesOf(item.text, turn === undefined ? [] : cardsOf(turn))
      turn = undefined
      if (pieces.length > 0) rows.push({ id: item.id, pieces })
    }
  }
  return rows
}

/** What to say below the last message the server has, if anything. */
export function tailOf(
  messages: readonly ChatMessage[],
  turns: readonly Turn[],
  replyPending: boolean,
): Tail | null {
  const held = heldBy(messages, turns)
  const last = held.findLast(({ role }) => role === 'user')
  if (last === undefined) return null
  const turn = turns.find(({ messageId }) => messageId === last.id)

  switch (turn?.state) {
    case 'asking':
    case 'writing':
      return { how: 'writing' }
    case 'finding':
      return { how: 'looking' }
    case 'done':
      return null
    case 'stopped_early':
      return { how: 'stopped_early' }
  }
  if (isAnswered(messages, last.id)) return null
  if (replyPending) return { how: 'looking' }
  if (turn?.state === 'refused') return { how: 'refused' }
  if (turn?.isStuck) return { how: 'stuck' }
  const again = { id: last.id, text: last.text }
  if (turn?.why !== undefined) return { how: 'unanswered', again, why: turn.why }
  if (turn?.state === 'cut_off' || turn?.state === 'failed') return { how: turn.state, again }
  return { how: messages.at(-1)?.role === 'cut_off' ? 'cut_off' : 'unanswered', again }
}
