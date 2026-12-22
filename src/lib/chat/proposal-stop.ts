import type { StopCondition, ToolSet } from 'ai'
import { rendersToolResult } from '@/components/chat/drawn-tool-results'

// cybond-specs#52: a proposal card is Cy's answer for the turn. The person
// confirms or declines it next, so a model step after it only restates the
// card. Every tool call in the stopping step still runs and streams, so two
// proposals in one step both show. A proposal the tool refused (`{ error }`)
// draws no card, so the loop goes on and the model can explain the refusal.

const PROPOSAL_TOOL_PREFIX = 'propose'

/** `streamText` stop condition: true once the latest step drew a proposal card. */
export const stopAfterProposal: StopCondition<ToolSet> = ({ steps }) =>
  (steps.at(-1)?.toolResults ?? []).some(
    (result) =>
      result.toolName.startsWith(PROPOSAL_TOOL_PREFIX) &&
      rendersToolResult(result.toolName, result.output),
  )
