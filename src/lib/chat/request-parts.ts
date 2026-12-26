import type { ModelMessage, SystemModelMessage } from 'ai'
import { isRecordOnlySignal } from '@/lib/chat/card-signal'
import { dropAdjacentDuplicateUserTurns } from '@/lib/chat/duplicate-turns'
import { extractText } from '@/lib/chat/message-content'

/**
 * Pure pieces of the chat request: the stored-history transform, the system
 * message, the messages with their context block and the cache marks. No
 * database, no auth and no env, so the route and anything that rebuilds the
 * route's request share one implementation.
 */

export interface Turn {
  readonly role: 'user' | 'assistant'
  readonly content: string
}

/** A stored message row, oldest first. `content` is a string or legacy structured parts. */
export interface StoredTurn {
  readonly role: string
  readonly content: unknown
}

/**
 * How much stored history a request replays (cybond-specs#52): the newest
 * `rows` rows with text, the cut at the front moving only in whole blocks of
 * `block` rows, so the replayed prefix stays the same while a block fills.
 * `readReplayHistory` applies it in SQL.
 */
export interface HistoryWindow {
  readonly rows: number
  readonly block: number
}

/**
 * A history held to `chars` characters of text (cybond-specs#5), for a window
 * so long that its rows alone don't bound it. The oldest rows go first, in
 * whole blocks of `block` rows, so the replayed prefix stays the same until the
 * limit is passed again; row by row when no such cut would leave a whole block.
 * The limit of that: with messages so long that the limit holds fewer than
 * `block` rows, the cut can move on every turn, and the prefix isn't reused.
 * The newest user row and what follows it always stay. A stored row is a whole
 * message and replays as text, so no cut can part a tool call from its result.
 */
export function boundHistory(
  rows: readonly StoredTurn[],
  chars: number,
  block: number,
): readonly StoredTurn[] {
  const sizes = rows.map(({ content }) => extractText(content).length)
  const fits = (cut: number): boolean =>
    sizes.slice(cut).reduce((total, size) => total + size, 0) <= chars
  const newest = Math.max(
    rows.findLastIndex(({ role }) => role === 'user'),
    0,
  )
  const cuts = Array.from({ length: newest + 1 }, (_, index) => index)
  const cut =
    cuts.find((at) => at % block === 0 && rows.length - at >= block && fits(at)) ??
    cuts.find(fits) ??
    newest
  return rows.slice(cut)
}

const isTurnRole = (role: string): role is Turn['role'] => role === 'user' || role === 'assistant'

/**
 * Stored rows (oldest first) as the turns the model receives.
 *
 * Every row goes through extractText: new rows are plain strings, but legacy
 * rows may carry structured content with dangling proposeEvent tool-call
 * blocks, and replaying those verbatim makes the Anthropic API reject the
 * request (tool_use without tool_result). A row that is 100% tool blocks
 * extracts to '' and is dropped. Adjacent same-role turns are then joined (a
 * dropped row would otherwise leave two of them adjacent, which the API
 * rejects), and leading assistant turns are removed: the first non-system
 * message must be a user turn, and a truncated history window can start on an
 * assistant one. A trailing assistant turn is removed too: a request ending on
 * one is an assistant prefill, which the Claude 4.6+ models (both chat tiers)
 * reject. A row whose role is neither user nor assistant is skipped first: it
 * is never replayed to the model, and its skip is joined over like any other.
 * A user row identical to the one right before it, with no reply between, is
 * a doubled turn stored before the Retry dedupe fix and replays once (#396);
 * an empty tool-only reply row still counts as a reply between the two, which
 * is why `readReplayHistory` reads empty rows inside its window even though
 * they never count toward the history window (#898).
 */
export function toModelTurns(rows: readonly StoredTurn[]): Turn[] {
  const turns = dropAdjacentDuplicateUserTurns(
    rows.flatMap((row): Turn[] =>
      isTurnRole(row.role) ? [{ role: row.role, content: extractText(row.content) }] : [],
    ),
  )
    .filter((turn) => turn.content !== '')
    .reduce<Turn[]>((acc, turn) => {
      const last = acc[acc.length - 1]
      if (last && last.role === turn.role) {
        acc[acc.length - 1] = { role: last.role, content: `${last.content}\n${turn.content}` }
      } else {
        acc.push(turn)
      }
      return acc
    }, [])
  while (turns.length > 0 && turns[0]!.role === 'assistant') {
    turns.shift()
  }
  // Same-role turns are already joined, so at most one assistant turn trails.
  if (turns.at(-1)?.role === 'assistant') {
    turns.pop()
  }
  return turns
}

/**
 * Whether stored rows (oldest first) end on a user question no reply has
 * answered: a turn that failed or was cut off (cybond-specs#52). Reading back
 * from the newest row, cut-off markers, empty rows and card lines that only
 * record are passed over; any assistant row, an empty tool-only one included,
 * is a reply. A card line sent past such a question takes the paid path, so
 * its reply answers the question too instead of leaving it stranded.
 */
export function endsUnanswered(rows: readonly StoredTurn[]): boolean {
  for (const row of [...rows].reverse()) {
    if (row.role === 'assistant') return false
    if (row.role !== 'user') continue
    const text = extractText(row.content)
    if (text !== '' && !isRecordOnlySignal(text)) return true
  }
  return false
}

/** A message's provider options, as the SDK types them. */
type ProviderOptions = NonNullable<ModelMessage['providerOptions']>

/** Anthropic's prompt-cache mark: the provider caches the request up to the part carrying it. */
const CACHE_MARK = { type: 'ephemeral' } as const

/** `providerOptions` with the cache mark set, every other option kept. */
function marked(options: ProviderOptions | undefined): ProviderOptions {
  return { ...options, anthropic: { ...options?.anthropic, cacheControl: CACHE_MARK } }
}

/** `providerOptions` with the cache mark taken off; an option left empty goes with it. */
function unmarked(options: ProviderOptions | undefined): ProviderOptions | undefined {
  const anthropic = Object.fromEntries(
    Object.entries(options?.anthropic ?? {}).filter(([key]) => key !== 'cacheControl'),
  )
  const kept = Object.fromEntries(
    Object.entries({ ...options, anthropic }).filter(([, value]) => Object.keys(value).length > 0),
  )
  return Object.keys(kept).length > 0 ? kept : undefined
}

/**
 * The stable system prompt as the request's one system message, carrying the
 * cache mark over the tools and the prompt (cybond-specs#52). No dates and no
 * user data: the context block travels in the newest user turn instead.
 */
export function buildChatInstructions(stableSystem: string): SystemModelMessage[] {
  return [{ role: 'system', content: stableSystem, providerOptions: marked(undefined) }]
}

/**
 * The replayed turns (as `toModelTurns` returns them: a user turn first and
 * last) as the request's messages (cybond-specs#52). The newest user turn opens with the context block, a text part of its own ahead of the
 * person's words, built for this request and never stored, so no replayed
 * turn carries an old one. The message before that turn carries a cache mark,
 * so the next request, which replays every turn up to it unchanged, reads it
 * all from the cache. With no turn at all (a history window that drained to
 * nothing), the context goes alone.
 */
export function buildChatMessages(turns: readonly Turn[], contextBlock: string): ModelMessage[] {
  const context = { type: 'text', text: contextBlock } as const
  const newest = turns.at(-1)
  if (newest === undefined) return [{ role: 'user', content: [context] }]
  const history: ModelMessage[] = turns.slice(0, -1).map((turn) => ({ ...turn }))
  const previous = history.at(-1)
  if (previous !== undefined) {
    history[history.length - 1] = { ...previous, providerOptions: marked(undefined) }
  }
  return [...history, { role: 'user', content: [context, { type: 'text', text: newest.content }] }]
}

/**
 * A later step's messages with the cache mark on the newest tool result only
 * (cybond-specs#52), for `prepareStep`: the step re-sends the whole turn so
 * far, so it reads it back from the cache from the second step on. A step's
 * returned messages carry forward to the next one, so an older tool result's
 * mark is taken off, which keeps a request at three marks (the system prompt,
 * the history, the newest tool result), under the provider's four. Every
 * other message, the context block included, is passed through untouched.
 */
export function withNewestToolResultBreakpoint(messages: readonly ModelMessage[]): ModelMessage[] {
  const newest = messages.findLastIndex((message) => message.role === 'tool')
  return messages.map((message, index) => {
    if (message.role !== 'tool') return message
    return {
      ...message,
      providerOptions:
        index === newest ? marked(message.providerOptions) : unmarked(message.providerOptions),
    }
  })
}
