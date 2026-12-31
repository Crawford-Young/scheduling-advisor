import type { StopCondition, ToolSet } from 'ai'
import { z } from 'zod'
import { isToolError, rendersToolResult } from '@/components/chat/drawn-tool-results'
import { isAlreadyDone } from '@/lib/chat/already-done'
import { proposalLines } from '@/lib/chat/proposal-lines'
import { leftOutConfirmedSeries } from '@/lib/chat/series-change'

// cybond-specs#52: a proposal card is Cy's answer for the turn. The person
// confirms or declines it next, so a model step after it only restates the
// card. The turn stops only when the step drew a card AND no tool in that step
// answered an error or a refusal (a sibling proposeMeasureEntry `{ error }`, an
// updateEvent/deleteEvent refusal, a tool that threw): then the model gets its
// next step to explain. An already-done answer on a Retry, or an event or series
// it left out as already changed by a confirmed card, keeps the turn going too, so the model can say
// what it left out, or propose it another way. Every
// tool call in the stopping step still runs and streams, so two proposals in
// one step both show.

const PROPOSAL_TOOL_PREFIX = 'propose'
const TOOL_ERROR_PART = 'tool-error'

/** What the stop condition reads of a finished step. */
interface StoppingStep {
  readonly toolResults: ReadonlyArray<{ readonly toolName: string; readonly output: unknown }>
  readonly content: ReadonlyArray<{ readonly type: string }>
}

/** What the trace reads of each step of a turn. */
export interface ProposalStep extends StoppingStep {
  readonly text: string
  readonly toolCalls: ReadonlyArray<{ readonly toolCallId: string }>
  readonly toolResults: ReadonlyArray<{
    readonly toolCallId: string
    readonly toolName: string
    readonly output: unknown
  }>
}

/** Whether a step drew a proposal card. */
function drewCard({ toolResults }: StoppingStep): boolean {
  return toolResults.some(
    ({ toolName, output }) =>
      toolName.startsWith(PROPOSAL_TOOL_PREFIX) && rendersToolResult(toolName, output),
  )
}

/** Whether a tool in the step threw, or answered an error or a refusal. */
function stepFailed({ toolResults, content }: StoppingStep): boolean {
  return (
    toolResults.some(({ output }) => isToolError(output) && !isAlreadyDone(output)) ||
    content.some((part) => part.type === TOOL_ERROR_PART)
  )
}

/** The `proposeChanges` output that left out an event already moved to another time. */
const movedLeftOutSchema = z.object({
  leftOut: z.object({ moved: z.array(z.string()).nonempty() }),
})

/** Whether the model still has something to say or propose beside the step's cards (a Retry only). */
function leftSomethingOut({ toolResults }: StoppingStep): boolean {
  return toolResults.some(
    ({ output }) =>
      isAlreadyDone(output) ||
      movedLeftOutSchema.safeParse(output).success ||
      leftOutConfirmedSeries(output),
  )
}

/** `streamText` stop condition: true once the latest step drew a proposal card and nothing failed. */
export const stopAfterProposal: StopCondition<ToolSet> = ({ steps }) => {
  const last = steps.at(-1)
  return last !== undefined && drewCard(last) && !stepFailed(last) && !leftSomethingOut(last)
}

/**
 * cybond-specs#52: the lines a turn stores, after any text, when it drew cards:
 * one `Proposed: <summary>` line per card, built here from the tool outputs,
 * never by the model. Without them the stored reply holds no trace of
 * what was proposed (and is empty, which replay drops, when the step said
 * nothing), so a typed answer to the card ("make it 10") would reach the model
 * without the proposal, and a reload would show nothing where the card was.
 * The lines follow the order the cards show. A step in which a tool
 * failed names none. Only a Retry's turn goes on past a card it names
 * (`leftSomethingOut`).
 */
export function proposalTrace(steps: readonly ProposalStep[]): string {
  return steps
    .filter((step) => drewCard(step) && !stepFailed(step))
    .flatMap(stepLines)
    .join('\n')
}

/** The lines for the cards of one step, in the order they show. */
function stepLines(step: ProposalStep): string[] {
  // Results land as their tools finish; the cards show in the order they were called.
  const callOrder = step.toolCalls.map((call) => call.toolCallId)
  return step.toolResults
    .filter((result) => result.toolName.startsWith(PROPOSAL_TOOL_PREFIX))
    .toSorted((a, b) => callOrder.indexOf(a.toolCallId) - callOrder.indexOf(b.toolCallId))
    .flatMap((result) => proposalLines(result.toolName, result.output))
}
