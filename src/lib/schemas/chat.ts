import { z } from 'zod'

// A client sends user turns only: assistant turns come from the server's own
// stored history, so any other role is refused (#332, #274).
export const chatRequestSchema = z.object({
  messages: z.array(z.object({ role: z.literal('user'), content: z.string() })).min(1),
  conversationId: z.uuid(),
})
