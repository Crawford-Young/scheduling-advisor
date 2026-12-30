import { getToolName, isToolUIPart, type UIMessage } from 'ai'
import {
  CLIPPED_MARK,
  CONFIRMED_SIGNAL_PREFIX,
  deniedParts,
  PROPOSED_PREFIX,
} from '@/lib/chat/card-signal'
import { confirmedSummaries } from '@/lib/chat/change-proposal'
import { extractText } from '@/lib/chat/message-content'
import { PLAN_CHANGE_PROPOSED_START, PLAN_CHANGE_SAVED_START } from '@/lib/chat/plan-change'
import { proposalLines } from '@/lib/chat/proposal-lines'

/** How a confirmed card reads when its saved words are the words it proposed. */
const CONFIRMED_START = 'Confirmed: '

/** How a summary starts once saved, and as proposed, for the cards that word the two apart. */
const SAVED_FORMS = [
  { saved: PLAN_CHANGE_SAVED_START, proposed: PLAN_CHANGE_PROPOSED_START },
  { saved: 'Checked in ', proposed: 'Check in ' },
  { saved: 'Logged ', proposed: 'Log ' },
] as const

const PROPOSED_PLAN_START = `${PROPOSED_PREFIX}${PLAN_CHANGE_PROPOSED_START}`

/** A proposal no later line has decided yet. */
interface OpenProposal {
  readonly line: string
  /** Where a reply stores the line; absent for a card on screen, which shows its own outcome. */
  readonly stored?: { readonly id: string; readonly at: number }
}

/** A card line's outcome: the open proposal it names, and how that one now reads. */
interface Saved {
  readonly proposal: OpenProposal
  readonly text: string
}

function proposalsOf(message: UIMessage): OpenProposal[] {
  const stored = extractText(message.parts)
    .split('\n')
    .flatMap((line, at) =>
      line.startsWith(PROPOSED_PREFIX) ? [{ line, stored: { id: message.id, at } }] : [],
    )
  const drawn = message.parts.flatMap((part) => {
    if (!isToolUIPart(part) || part.state !== 'output-available') return []
    return proposalLines(getToolName(part), part.output).map((line) => ({ line }))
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
  const cut = summary.endsWith(CLIPPED_MARK)
  const whole = `${PROPOSED_PREFIX}${cut ? summary.slice(0, -CLIPPED_MARK.length) : summary}`
  const named = open.filter(({ line }) =>
    cut ? line.startsWith(whole) : line === whole || line.startsWith(`${whole}. `),
  )
  return new Set(named.map(({ line }) => line)).size === 1 ? named.at(-1) : undefined
}

/** The open proposal a `[CONFIRMED]` summary saved, if the chat holds it. */
function savedBy(summary: string, open: readonly OpenProposal[]): Saved | undefined {
  const same = namedBy(summary, open)
  if (same !== undefined) {
    return {
      proposal: same,
      text: `${CONFIRMED_START}${same.line.slice(PROPOSED_PREFIX.length)}`,
    }
  }
  const form = SAVED_FORMS.find(({ saved }) => summary.startsWith(saved))
  if (form === undefined) return undefined
  const proposal = namedBy(`${form.proposed}${summary.slice(form.saved.length)}`, open)
  if (proposal === undefined) return undefined
  const rest = proposal.line.slice(PROPOSED_PREFIX.length + form.proposed.length)
  return { proposal, text: `${form.saved}${rest}` }
}

/**
 * The replies holding a saved card, by message id, each with the text to show:
 * its saved `Proposed: …` lines read `Confirmed: …`, or in the card's saved
 * words (`Logged …`, `Checked in …`, `Changed the plan of …`). A card sends
 * its `[CONFIRMED]` line only after its save succeeded, so that line is the
 * record. A declined, undecided or out-of-date proposal keeps its words.
 * Display only: the stored rows, and what the model reads, stay as they are. A
 * `[CONFIRMED]` line is taken as written, so one typed by hand also changes
 * how its chat shows the proposal it names.
 */
export function savedCardLines(messages: readonly UIMessage[]): ReadonlyMap<string, string> {
  const shown = new Map<string, string[]>()
  let open: OpenProposal[] = []
  for (const message of messages) {
    if (message.role !== 'user') {
      open.push(...proposalsOf(message))
      continue
    }
    const text = extractText(message.parts)
    if (text.startsWith(CONFIRMED_SIGNAL_PREFIX)) {
      for (const summary of confirmedSummaries([text])) {
        const saved = savedBy(summary, open)
        const stored = saved?.proposal.stored
        if (stored !== undefined) {
          const lines =
            shown.get(stored.id) ??
            extractText(messages.find(({ id }) => id === stored.id)!.parts).split('\n')
          lines[stored.at] = saved!.text
          shown.set(stored.id, lines)
        }
        open = open.filter((proposal) => proposal !== saved?.proposal)
        // Any save changes the plan, so every earlier plan card is out of date.
        if (summary.startsWith(PLAN_CHANGE_SAVED_START)) {
          open = open.filter(({ line }) => !line.startsWith(PROPOSED_PLAN_START))
        }
      }
      continue
    }
    const denied = deniedParts(text)
    if (denied === null) continue
    const declined = namedBy(denied.summary, open)
    open = open.filter((proposal) => proposal !== declined)
  }
  return new Map([...shown].map(([id, lines]) => [id, lines.join('\n')]))
}
