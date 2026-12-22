import { createHash } from 'node:crypto'
import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'
import { reportMessage } from '@/lib/report-error'
import {
  detailBlocksSchema,
  parseModelDetailBlocks,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import { CHAT_FIXED_REFUSAL, deleteChatEvent, updateChatEvent } from '@/server/chat-event-writes'

// The write behind Confirm on Cy's action card (cybond-specs#52,
// docs/agents/chat.md). A PLAIN module, never 'use server' and never
// client-reachable: `userId` is the session id the 'use server' wrapper
// (src/server/actions/chat-action.ts) read from auth(), or the chat route's
// (buildChatTools reads the target and its version here). Nothing in a
// proposal is trusted: the caller's own row is read again, a fixed event is
// refused, and a row that is no longer the one Cy proposed against (its
// version differs) is refused, so the person asks Cy again. The write then
// goes through chat-event-writes, whose fixed check is in the statement's own
// WHERE. neon-http has no transactions: an edit landing between this read and
// the write is not caught, the same window updateEvent has.

/** The caller's row an update or delete proposal targets, as the checks read it. */
export interface ChatTargetRow {
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly location: string | null
  readonly description: string | null
  readonly color: string | null
  readonly status: string
  readonly fixed: boolean
  readonly details: unknown
}

/** The fields a proposal's version covers: what Cy saw of the event when it proposed. */
type VersionedEvent = Omit<ChatTargetRow, 'fixed'>

/** The card's words when the event is gone or not the caller's. */
export const CHAT_ACTION_NOT_FOUND = "That event isn't on your calendar any more. Ask Cy again."
/** The card's words when the event changed after Cy proposed. */
export const CHAT_ACTION_CHANGED =
  'That event changed after Cy proposed this, so nothing was changed. Ask Cy again.'
/** The card's words for a proposal it cannot read or a write that failed without a sentence. */
export const CHAT_ACTION_FAILED = "Couldn't make the change. Try again."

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

const proposalFields = {
  entityId: z.guid(),
  version: z.string().regex(SHA256_HEX),
}

const confirmInputSchema = z.discriminatedUnion('operation', [
  z.strictObject({
    ...proposalFields,
    operation: z.literal('update'),
    changes: confirmedChangesSchema,
  }),
  z.strictObject({ ...proposalFields, operation: z.literal('delete') }),
])

interface ChatActionDone {
  readonly done: true
}

/** A refusal or a failure, in words the card shows. */
export interface ChatActionError {
  readonly error: string
}

export type ConfirmChatActionResult = ChatActionDone | ChatActionError

const DONE: ConfirmChatActionResult = Object.freeze({ done: true })

/** A digest of what Cy saw of the event: any change to these fields changes it. */
export function eventVersion(row: VersionedEvent): string {
  const seen = [
    row.title,
    row.startAt?.toISOString() ?? null,
    row.endAt?.toISOString() ?? null,
    row.allDay,
    row.location,
    row.description,
    row.color,
    row.status,
    row.details ?? null,
  ]
  return createHash('sha256').update(JSON.stringify(seen)).digest('hex')
}

/** `userId`'s own event with this id (id AND user_id), or undefined. */
export async function readChatTarget(
  userId: string,
  eventId: string,
): Promise<ChatTargetRow | undefined> {
  const [row] = await db
    .select({
      title: events.title,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      location: events.location,
      description: events.description,
      color: events.color,
      status: events.status,
      fixed: events.fixed,
      details: events.details,
    })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    .limit(1)
  return row
}

/**
 * The target's stored list with `added` appended, re-validated whole (caps,
 * unique ids, one exercise block), or an error. Cy sees only summaries, so it
 * may only append: a stored list that no longer parses is refused rather than
 * overwritten. A concurrent edit between the read and the write can be
 * overwritten (no transactions).
 */
export function appendDetails(
  stored: unknown,
  added: readonly DetailBlock[],
): DetailBlock[] | ChatActionError {
  // The same diagram repair stored reads apply (#96), so a plan whose only fault is a
  // now-invalid diagram still accepts an append, and the write stores the repaired list.
  const dropped: string[] = []
  const parsed = parseModelDetailBlocks(stored ?? [], (path) => dropped.push(path))
  if (!parsed.success) {
    return { error: "This event's stored details are invalid, so nothing can be added to them" }
  }
  // Reported like a stored read's drop (parseStoredDetails), so a repair leaves a trace.
  for (const path of dropped) {
    reportMessage(`Dropped an invalid diagram from stored details on event at ${path}`)
  }
  const merged = detailBlocksSchema.safeParse([...parsed.data, ...added])
  if (!merged.success) return { error: `Invalid details: ${z.prettifyError(merged.error)}` }
  return merged.data
}

/** A write's answer for the card: done, its own sentence, or plain words for anything else. */
function written(result: object): ConfirmChatActionResult {
  if (!('error' in result)) return DONE
  return { error: typeof result.error === 'string' ? result.error : CHAT_ACTION_FAILED }
}

/**
 * Makes the update or delete Cy proposed, as `userId`, once the checks pass:
 * the proposal parses, the event is the caller's, it is not fixed, and it is
 * the event Cy proposed against (same version). Writes nothing otherwise.
 */
export async function confirmChatAction(
  userId: string,
  input: unknown,
): Promise<ConfirmChatActionResult> {
  const parsed = confirmInputSchema.safeParse(input)
  if (!parsed.success) return { error: CHAT_ACTION_FAILED }
  const proposal = parsed.data
  const target = await readChatTarget(userId, proposal.entityId)
  if (target === undefined) return { error: CHAT_ACTION_NOT_FOUND }
  if (target.fixed) return { error: CHAT_FIXED_REFUSAL }
  if (eventVersion(target) !== proposal.version) return { error: CHAT_ACTION_CHANGED }
  if (proposal.operation === 'delete') {
    return written(await deleteChatEvent(userId, proposal.entityId))
  }
  const { addDetails, ...fields } = proposal.changes
  if (addDetails === undefined) {
    return written(await updateChatEvent(userId, { id: proposal.entityId, ...fields }))
  }
  const details = appendDetails(target.details, addDetails)
  if (!Array.isArray(details)) return details
  return written(await updateChatEvent(userId, { id: proposal.entityId, ...fields, details }))
}
