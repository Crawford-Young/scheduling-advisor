import type { StopCondition, ToolSet } from 'ai'
import { z } from 'zod'
import { isToolError, rendersToolResult } from '@/components/chat/drawn-tool-results'
import { isSettled } from '@/lib/chat/already-done'
import {
  actionCardSummary,
  eventCardSummary,
  measureCardSummary,
  proposedLine,
} from '@/lib/chat/card-signal'
import { parseMeasureProposal } from '@/lib/chat/measure-proposal'
import { changeProposalSummaries } from '@/lib/chat/change-proposal'

// cybond-specs#52: a proposal card is Cy's answer for the turn. The person
// confirms or declines it next, so a model step after it only restates the
// card. The turn stops only when the step drew a card AND no tool in that step
// answered an error or a refusal (a sibling proposeMeasureEntry `{ error }`, an
// updateEvent/deleteEvent refusal, a tool that threw): then the model gets its
// next step to explain. An already-done answer on a Retry is no error: beside a
// card the turn still stops, and alone it leaves the model its next step to
// reply. One that is only maybe done (`unsure`) counts as an error here. Every tool call in the stopping step still runs and streams, so two
// proposals in one step both show.

const PROPOSAL_TOOL_PREFIX = 'propose'
const TOOL_ERROR_PART = 'tool-error'

/** What the stop condition reads of a finished step. */
interface StoppingStep {
  readonly toolResults: ReadonlyArray<{ readonly toolName: string; readonly output: unknown }>
  readonly content: ReadonlyArray<{ readonly type: string }>
}

/** What the trace reads of the step a turn finished on. */
export interface ProposalStep extends StoppingStep {
  readonly text: string
  readonly toolCalls: ReadonlyArray<{ readonly toolCallId: string }>
  readonly toolResults: ReadonlyArray<{
    readonly toolCallId: string
    readonly toolName: string
    readonly output: unknown
  }>
}

/** Whether this step drew a proposal card and nothing in it failed: the turn ends there. */
function stopsAtProposal(step: StoppingStep): boolean {
  const failed =
    step.toolResults.some(({ output }) => isToolError(output) && !isSettled(output)) ||
    step.content.some((part) => part.type === TOOL_ERROR_PART)
  const drew = step.toolResults.some(
    (result) =>
      result.toolName.startsWith(PROPOSAL_TOOL_PREFIX) &&
      rendersToolResult(result.toolName, result.output),
  )
  return drew && !failed
}

/** `streamText` stop condition: true once the latest step drew a proposal card and nothing failed. */
export const stopAfterProposal: StopCondition<ToolSet> = ({ steps }) => {
  const last = steps.at(-1)
  return last !== undefined && stopsAtProposal(last)
}

/** The fields of a `proposeEvent` output its card names. */
const eventProposalSchema = z.object({
  title: z.string(),
  date: z.string(),
  start: z.string(),
  end: z.string(),
  recurrence: z.string().optional(),
})

/** The fields of a `proposeAction` output (an update or delete) its card names. */
const actionProposalSchema = z.object({
  action: z.string(),
  date: z.string().optional(),
  time: z.string().optional(),
  detail: z.string().optional(),
})

/** What the cards for one tool output propose; none when it is no proposal this reads. */
function proposalSummaries(toolName: string, output: unknown): string[] {
  if (toolName === 'proposeChanges') return changeProposalSummaries(output)
  if (toolName === 'proposeEvent') {
    const event = eventProposalSchema.safeParse(output)
    return event.success
      ? [eventCardSummary({ ...event.data, recurring: Boolean(event.data.recurrence) })]
      : []
  }
  if (toolName === 'proposeAction') {
    const action = actionProposalSchema.safeParse(output)
    return action.success ? [actionCardSummary(action.data)] : []
  }
  const measure = parseMeasureProposal(output)
  return measure === null ? [] : [measureCardSummary(measure, false)]
}

/**
 * cybond-specs#52: the lines a turn stores, after any text, when it stopped at
 * a card: one `Proposed: <summary>` line per card, built here from the tool
 * outputs, never by the model. Without them the stored reply holds no trace of
 * what was proposed (and is empty, which replay drops, when the step said
 * nothing), so a typed answer to the card ("make it 10") would reach the model
 * without the proposal, and a reload would show nothing where the card was.
 * The lines follow the order the cards show. Empty when the step did not stop.
 */
export function proposalTrace(step: ProposalStep): string {
  if (!stopsAtProposal(step)) return ''
  // Results land as their tools finish; the cards show in the order they were called.
  const callOrder = step.toolCalls.map((call) => call.toolCallId)
  return step.toolResults
    .filter((result) => result.toolName.startsWith(PROPOSAL_TOOL_PREFIX))
    .toSorted((a, b) => callOrder.indexOf(a.toolCallId) - callOrder.indexOf(b.toolCallId))
    .flatMap((result) => proposalSummaries(result.toolName, result.output))
    .map(proposedLine)
    .join('\n')
}
