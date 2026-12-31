/** Readers for the chats with Cy. A name of a newer server never costs what stands beside it. */
import { z } from 'zod'

const chatFields = { id: z.string(), title: z.string().nullable(), updatedAt: z.string() }

const chatListItemSchema = z.object(chatFields)

export const chatsSchema = z.object({ chats: z.array(chatListItemSchema) })

export const createChatResponseSchema = z.object({ chat: chatListItemSchema })

export const chatSchema = z.object({
  ...chatFields,
  canSend: z.boolean(),
  replyPending: z.boolean(),
  messages: z.array(
    z.object({
      id: z.string(),
      role: z.enum(['user', 'assistant', 'cut_off']).catch('assistant'),
      text: z.string(),
    }),
  ),
})

const texts = z.array(z.string())

const chatCardSchema = z.object({
  id: z.string(),
  // One nobody here knows can only be answered on the website.
  kind: z.enum(['add_event', 'change_event', 'habit', 'measure_entry', 'other']).catch('other'),
  action: z.enum(['add', 'change', 'move', 'delete', 'create', 'log']).nullable().catch('change'),
  title: z.string(),
  before: texts,
  lines: texts,
  notes: texts,
  proposal: z.record(z.string(), z.unknown()).nullable(),
})

export const chatStreamLineSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('card'), card: chatCardSchema }),
  z.object({ type: z.literal('waiting') }),
  z.object({
    type: z.literal('end'),
    how: z.enum(['done', 'stopped_early', 'refused', 'cut_off', 'failed']),
  }),
])

export const confirmCardsResponseSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      // Only `failed` offers to send it again, which never saves twice.
      outcome: z
        .enum(['done', 'missing', 'changed', 'fixed', 'goal', 'declined', 'invalid', 'failed'])
        .catch('failed'),
    }),
  ),
})
