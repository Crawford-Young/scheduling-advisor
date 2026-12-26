import { type JSONValue, type Tool, tool } from 'ai'
import {
  buildCheckInProposal,
  CHECK_IN_PROPOSAL_TOOL_NAME,
  proposeCheckInInputSchema,
} from '@/lib/chat/check-in-proposal'
import { PLAN_CHANGE_TOOL_NAME, planChangeSchema } from '@/lib/chat/plan-change'
import { buildPlanChangeProposal } from '@/lib/chat/plan-change-proposal'
import type { SessionWalk } from '@/lib/chat/session-walk'

interface JsonOutput {
  readonly type: 'json'
  readonly value: JSONValue
}

/** A tool's answer as the model reads it. */
function asJson({ output }: { readonly output: unknown }): JsonOutput {
  return { type: 'json', value: output as JSONValue }
}

/**
 * The tools of a "Walk me through it" chat: the check-in (cybond-specs#5) and a
 * change to this session's plan (cybond-specs#2). Neither writes. Kept out of
 * `CHAT_TOOL_NAMES`, so the ordinary chat's tool list stays as it is. The
 * session comes from the chat's own marker row, read by the route as the
 * caller's; the model can name no event. The tools are listed even when there
 * is nothing to check in (they then refuse), so the cached prefix holds from
 * turn to turn.
 */
export function buildSessionTools(walk: SessionWalk | null): Record<string, Tool> {
  return {
    [CHECK_IN_PROPOSAL_TOOL_NAME]: tool({
      description:
        'Show the person a card with the check-in for this session: one result for every item of the route they did. Writes nothing; the check-in is saved only when they confirm on the card.',
      inputSchema: proposeCheckInInputSchema,
      execute: async (input) => buildCheckInProposal(walk, input),
      toModelOutput: asJson,
    }),
    [PLAN_CHANGE_TOOL_NAME]: tool({
      description:
        "Show the person a card with a change to this session's plan, before and after: swap, lower or drop items of one route, or put them in a new order. This session only. Writes nothing; the plan changes only when they confirm on the card.",
      inputSchema: planChangeSchema,
      execute: async (input) => buildPlanChangeProposal(walk, input),
      toModelOutput: asJson,
    }),
  }
}
