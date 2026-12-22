import type { StopCondition, ToolSet } from 'ai'
import { isToolError, rendersToolResult } from '@/components/chat/drawn-tool-results'

// cybond-specs#52: a proposal card is Cy's answer for the turn. The person
// confirms or declines it next, so a model step after it only restates the
// card. The turn stops only when the step drew a card AND no tool in that step
// answered an error or a refusal (a sibling proposeMeasureEntry `{ error }`, an
// updateEvent/deleteEvent refusal, a tool that threw): then the model gets its
// next step to explain. Every tool call in the stopping step still runs and
// streams, so two proposals in one step both show.

const PROPOSAL_TOOL_PREFIX = 'propose'
const TOOL_ERROR_PART = 'tool-error'

/** `streamText` stop condition: true once the latest step drew a proposal card and nothing failed. */
export const stopAfterProposal: StopCondition<ToolSet> = ({ steps }) => {
  const last = steps.at(-1)
  if (!last) return false
  const failed =
    last.toolResults.some((result) => isToolError(result.output)) ||
    last.content.some((part) => part.type === TOOL_ERROR_PART)
  const drew = last.toolResults.some(
    (result) =>
      result.toolName.startsWith(PROPOSAL_TOOL_PREFIX) &&
      rendersToolResult(result.toolName, result.output),
  )
  return drew && !failed
}
