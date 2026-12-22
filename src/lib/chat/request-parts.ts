import type { SystemModelMessage } from 'ai'
import { isRecordOnlySignal } from '@/lib/chat/card-signal'
import { dropAdjacentDuplicateUserTurns } from '@/lib/chat/duplicate-turns'
import { extractText } from '@/lib/chat/message-content'

/**
 * Pure pieces of the chat request: the stored-history transform and the system
 * messages. No database, no auth and no env, so the route and anything that
 * rebuilds the route's request share one implementation.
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
 * they take no slot of `historyLimit` (#898).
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

/**
 * Stable prefix (cached) + volatile context block as two system messages.
 * Keeping the volatile block OUT of the cached prefix preserves the cache key
 * across turns; the prefix carries the ephemeral cacheControl flag.
 */
export function buildChatInstructions(
  stableSystem: string,
  contextBlock: string,
): SystemModelMessage[] {
  return [
    {
      role: 'system',
      content: stableSystem,
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
    },
    { role: 'system', content: contextBlock },
  ]
}
