import { type JSONValue, type Tool, tool } from 'ai'
import {
  buildCheckInProposal,
  CHECK_IN_PROPOSAL_TOOL_NAME,
  proposeCheckInInputSchema,
} from '@/lib/chat/check-in-proposal'
import type { SessionWalk } from '@/lib/chat/session-walk'

/**
 * The tools of a "Walk me through it" chat (cybond-specs#5): one, and it
 * writes nothing. Kept out of `CHAT_TOOL_NAMES`, so the ordinary chat's tool
 * list stays as it is. The session comes from the chat's own marker row, read
 * by the route as the caller's; the model can name no event. The tool is
 * listed even when there is nothing to check in (it then refuses), so the
 * cached prefix holds from turn to turn.
 */
export function buildSessionTools(walk: SessionWalk | null): Record<string, Tool> {
  return {
    [CHECK_IN_PROPOSAL_TOOL_NAME]: tool({
      description:
        'Show the person a card with the check-in for this session: one result for every item of the route they did. Writes nothing; the check-in is saved only when they confirm on the card.',
      inputSchema: proposeCheckInInputSchema,
      execute: async (input) => buildCheckInProposal(walk, input),
      toModelOutput: ({ output }) => ({
        type: 'json',
        value: output as unknown as JSONValue,
      }),
    }),
  }
}
