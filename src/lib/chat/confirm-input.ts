import { z } from 'zod'
import { detailBlocksSchema } from '@/lib/schemas/detail-blocks'
import { eventChangeSchema } from '@/lib/schemas/event'

// What the card of a proposed update or delete sends back to be confirmed: from
// the website to its action, and from the app inside a card's proposal. Pure.

const SHA256_HEX = /^[0-9a-f]{64}$/

/** The changes an update proposal makes, as the card sends them back: the updateEvent keys, no more. */
const confirmedChangesSchema = z
  .strictObject({
    title: z.string().optional(),
    startAt: z.string().optional(),
    endAt: z.string().optional(),
    allDay: z.boolean().optional(),
    color: z.string().optional(),
    location: z.string().optional(),
    description: z.string().optional(),
    status: z.enum(['pending', 'completed']).optional(),
    addDetails: detailBlocksSchema.optional(),
  })
  .refine((changes) => Object.values(changes).some((value) => value !== undefined))
  // The write's own caps and formats, so an over-long value stops before any read.
  .refine((changes) => eventChangeSchema.safeParse(changes).success)

const proposalFields = {
  entityId: z.guid(),
  version: z.string().regex(SHA256_HEX),
}

export const confirmInputSchema = z.discriminatedUnion('operation', [
  z.strictObject({
    ...proposalFields,
    operation: z.literal('update'),
    changes: confirmedChangesSchema,
    // There when the card's shared blocks were asked for: they are added as sent.
    // Without it they follow the account's setting as it is stored now.
    sharingAsked: z.literal(true).optional(),
  }),
  z.strictObject({ ...proposalFields, operation: z.literal('delete') }),
])

export type ConfirmChatActionInput = z.infer<typeof confirmInputSchema>
