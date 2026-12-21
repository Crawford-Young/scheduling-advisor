import { z } from 'zod'

// The body is bounded (#382). Today's client sends only its newest turn; a tab
// still running a bundle from before #384 sends its whole user-only history
// (any assistant turn there is already refused), so the cap leaves it room
// until those bundles age out and it can drop to 1.
export const MAX_CHAT_REQUEST_MESSAGES = 10
// The composer stops at this too (`maxLength`, #422), so typed text is never
// refused. The longest text the app puts there, the day reflection prefill,
// stays well under it (held by a test).
export const MAX_CHAT_MESSAGE_LENGTH = 50_000

// #885: the client's own uuid for a turn. The route stores it with the user
// row (`client_message_id`, unique per conversation since #878), and a Retry
// resends it, so a Retry of an answered question is told apart
// from an identical question sent again whose own send was never stored.
// Optional, so a tab from before it was sent still works.
// Lowercased, as Postgres returns the stored uuid, so a resend in another case matches.
export const chatTurnIdSchema = z.uuid().transform((id) => id.toLowerCase())

// A client sends user turns only: assistant turns come from the server's own
// stored history, so any other role is refused (#332, #274).
export const chatRequestSchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.literal('user'),
        content: z.string().max(MAX_CHAT_MESSAGE_LENGTH),
        id: chatTurnIdSchema.optional(),
      }),
    )
    .min(1)
    .max(MAX_CHAT_REQUEST_MESSAGES),
  conversationId: z.uuid(),
  // The AI SDK's request trigger: 'regenerate-message' is a Retry, which
  // resends a user turn that may already be stored (#334, #353). Optional, so
  // a client from before it was sent still works.
  trigger: z.enum(['submit-message', 'regenerate-message']).optional(),
})
