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
  /** The person's messages it stands below. Unknown until the chat was loaded after its end. */
  readonly below?: readonly string[]
  /** The server would not have it answered again, so asking once more brings nothing. */
  readonly isStuck?: boolean
}

/** `how`: how a message stands that has others below it. The server doesn't list that one. */
export type Row = { readonly id: string; readonly how?: Standing } & (
  { readonly text: string } | { readonly pieces: readonly Piece[] }
)

/** `stuck`: no reply, and none can be asked for. `passed`: a later message was answered. */
export type Standing = 'unanswered' | 'stuck' | 'passed' | Exclude<Ending, 'done'>

export interface Tail {
  readonly how: 'writing' | 'looking' | Exclude<Standing, 'passed'>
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

/** Whether the loaded chat has a reply to this message. */
export function isAnswered(messages: readonly ChatMessage[], messageId: string): boolean {
  const at = messages.findIndex(({ id }) => id === messageId)
  return at >= 0 && repliesTo(messages, at).length > 0
}

/** The turns with their places, as the chat that was loaded just now tells them. */
export function placed(turns: readonly Turn[], messages: readonly ChatMessage[]): readonly Turn[] {
  const asked = messages.flatMap(({ id, role }) => (role === 'user' ? [id] : []))
  return turns.map((turn) => {
    const at = asked.indexOf(turn.messageId)
    // The server may stop listing it, so its place is kept.
    if (at >= 0) return { ...turn, below: asked.slice(0, at) }
    const isOpen = turn.state === 'writing' || turn.state === 'finding'
    return isOpen || turn.below !== undefined ? turn : { ...turn, below: asked }
  })
}

interface Unlisted {
  readonly turn: Turn
  /** The message of the chat it stands above; its length for the end. */
  readonly at: number
  readonly isPassed: boolean
}

/** Where a message belongs that stands below these. */
function endOf(messages: readonly ChatMessage[], below: Turn['below']): number {
  if (below === undefined) return messages.length
  const last = messages.findLastIndex(({ id }) => below.includes(id))
  const next = messages.findIndex(({ role }, at) => at > last && role === 'user')
  return next < 0 ? messages.length : next
}

/** The turns the loaded chat doesn't list, in the order they were sent. */
function unlistedOf(messages: readonly ChatMessage[], turns: readonly Turn[]): readonly Unlisted[] {
  const found: Unlisted[] = []
  let end = messages.length
  let isPassed = false
  for (const turn of [...turns].reverse()) {
    const own = messages.findIndex(({ id }) => id === turn.messageId)
    const at = own < 0 ? Math.min(end, endOf(messages, turn.below)) : own
    end = Math.min(end, at)
    if (own < 0) {
      const later = messages.slice(at)
      // Of the same words sent twice in a row the server lists only the later ones.
      const isRepeated = later.some(({ role, text }) => role === 'user' && text === turn.text)
      if (isWhole(turn) || !isRepeated) {
        found.unshift({ turn, at, isPassed: isPassed || later.some(isReply) })
      }
    }
    isPassed ||= turn.state === 'done' || turn.state === 'stopped_early'
  }
  return found
}

function standingOf({ turn: { state, isStuck }, isPassed }: Unlisted): Standing | undefined {
  switch (state) {
    case 'writing':
    case 'finding':
    case 'done':
      return undefined
    case 'refused':
    case 'stopped_early':
      return state
  }
  if (isPassed) return 'passed'
  if (isStuck) return 'stuck'
  return state === 'lost' ? 'unanswered' : state
}

/** The messages of one chat, with the turns of that chat. */
export function rowsOf(messages: readonly ChatMessage[], turns: readonly Turn[]): readonly Row[] {
  const byId = new Map(turns.map((turn) => [turn.messageId, turn]))
  const unlisted = unlistedOf(messages, turns)
  const rows: Row[] = []
  const live = ({ messageId, pieces }: Turn): void => {
    if (pieces.length > 0) rows.push({ id: `reply-${messageId}`, pieces })
  }
  const showUnlisted = (above: number): void => {
    for (const one of unlisted) {
      if (one.at !== above) continue
      rows.push({ id: one.turn.messageId, text: one.turn.text })
      live(one.turn)
      // How the last one stands is told by `tailOf`.
      const how = one === unlisted.at(-1) && above === messages.length ? undefined : standingOf(one)
      if (how !== undefined) rows.push({ ...rows.pop()!, how })
    }
  }
  let turn: Turn | undefined
  messages.forEach((message, at) => {
    showUnlisted(at)
    if (message.role === 'user') {
      rows.push({ id: message.id, text: message.text })
      turn = byId.get(message.id)
      if (turn !== undefined && (isWhole(turn) || repliesTo(messages, at).length === 0)) live(turn)
      return
    }
    if (!isReply(message) || (turn !== undefined && isWhole(turn))) return
    const pieces = piecesOf(message.text, turn === undefined ? [] : cardsOf(turn))
    turn = undefined
    if (pieces.length > 0) rows.push({ id: message.id, pieces })
  })
  showUnlisted(messages.length)
  return rows
}

/** What to say below the last message, if anything. Only the last one sent has a say in it. */
export function tailOf(
  messages: readonly ChatMessage[],
  turns: readonly Turn[],
  replyPending: boolean,
): Tail | null {
  const at = messages.findLastIndex(({ role }) => role === 'user')
  const asked = messages[at]
  const end = unlistedOf(messages, turns).at(-1)
  const unheld = end?.at === messages.length ? end.turn : undefined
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
  if (turn?.isStuck) return { how: 'stuck' }
  if (turn?.state === 'cut_off' || turn?.state === 'failed') return { how: turn.state, again }
  return { how: messages.at(-1)?.role === 'cut_off' ? 'cut_off' : 'unanswered', again }
}
