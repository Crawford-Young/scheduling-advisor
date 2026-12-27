import { getToolName, isToolUIPart, type UIMessage } from 'ai'
import {
  CLIPPED_MARK,
  CONFIRMED_SIGNAL_PREFIX,
  deniedParts,
  PROPOSED_PREFIX,
  proposedLine,
} from '@/lib/chat/card-signal'
import { extractText } from '@/lib/chat/message-content'
import {
  parsePlanChangeProposal,
  PLAN_CHANGE_PROPOSED_START,
  PLAN_CHANGE_SAVED_START,
  PLAN_CHANGE_TOOL_NAME,
  planChangeCardDetail,
  planChangeCardSummary,
  type PlanChangeProposal,
} from '@/lib/chat/plan-change'

const PROPOSED_START = `${PROPOSED_PREFIX}${PLAN_CHANGE_PROPOSED_START}`
const CONFIRMED_START = `${CONFIRMED_SIGNAL_PREFIX}${PLAN_CHANGE_SAVED_START}`

/** A plan card as the reply that drew it stores it: what it proposes, then every before and after. */
export function planChangeProposedLine(change: PlanChangeProposal): string {
  return proposedLine(planChangeCardSummary(change, false), planChangeCardDetail(change))
}

/** A proposal no later line has decided yet. */
interface OpenProposal {
  readonly line: string
  /** The reply that stores the line; absent for a card on screen, which shows its own outcome. */
  readonly reply?: { readonly id: string; readonly textOnceSaved: string }
}

function proposalsOf(message: UIMessage): OpenProposal[] {
  const lines = extractText(message.parts).split('\n')
  const stored = lines.flatMap((line, index) => {
    if (!line.startsWith(PROPOSED_START)) return []
    const saved = `${PLAN_CHANGE_SAVED_START}${line.slice(PROPOSED_START.length)}`
    const textOnceSaved = lines.map((other, at) => (at === index ? saved : other)).join('\n')
    return [{ line, reply: { id: message.id, textOnceSaved } }]
  })
  const drawn = message.parts.flatMap((part) => {
    if (!isToolUIPart(part) || part.state !== 'output-available') return []
    if (getToolName(part) !== PLAN_CHANGE_TOOL_NAME) return []
    const change = parsePlanChangeProposal(part.output)
    return change === null ? [] : [{ line: planChangeProposedLine(change) }]
  })
  return [...stored, ...drawn]
}

/**
 * The newest open proposal a card line names by `summary`. A card line carries
 * no before and after, so when it fits proposals that differ there, none is
 * named: a change that was not saved must never read as saved.
 */
function namedBy(summary: string, open: readonly OpenProposal[]): OpenProposal | undefined {
  // A cut summary ends at its mark; the stored line may be cut one letter later.
  const start = summary.endsWith(CLIPPED_MARK)
    ? `${PROPOSED_PREFIX}${summary.slice(0, -CLIPPED_MARK.length)}`
    : `${PROPOSED_PREFIX}${summary}. `
  const named = open.filter(({ line }) => line.startsWith(start))
  return new Set(named.map(({ line }) => line)).size === 1 ? named.at(-1) : undefined
}

/**
 * The replies whose stored plan change was saved, by message id, each with the
 * text to show: `Proposed: Change the plan of …` reads `Changed the plan of …`.
 * A plan card sends its `[CONFIRMED]` line only after its save succeeded, so
 * that line is the record. A declined, undecided or out-of-date proposal keeps
 * its words. Display only: the stored rows, and what the model reads, stay as
 * they are, so a typed `[CONFIRMED]` line gains nothing here.
 */
export function savedPlanLines(messages: readonly UIMessage[]): ReadonlyMap<string, string> {
  const shown = new Map<string, string>()
  let open: OpenProposal[] = []
  for (const message of messages) {
    if (message.role !== 'user') {
      open.push(...proposalsOf(message))
      continue
    }
    const text = extractText(message.parts)
    if (text.startsWith(CONFIRMED_START)) {
      const summary = `${PLAN_CHANGE_PROPOSED_START}${text.slice(CONFIRMED_START.length)}`
      const reply = namedBy(summary, open)?.reply
      if (reply !== undefined) shown.set(reply.id, reply.textOnceSaved)
      // Any save changes the plan, so every earlier card is out of date.
      open = []
      continue
    }
    const denied = deniedParts(text)
    if (denied === null) continue
    const declined = namedBy(denied.summary, open)
    open = open.filter((proposal) => proposal !== declined)
  }
  return shown
}
