import { createHash } from 'node:crypto'
import { z } from 'zod'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'
import { reportError, reportMessage } from '@/lib/report-error'
import {
  detailBlocksSchema,
  parseModelDetailBlocks,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import { eventChangeSchema } from '@/lib/schemas/event'
import { NOT_FOUND } from '@/lib/refusals'
import { MAX_BULK_ACTIONS, type ChatActionRefusal } from '@/lib/chat/action-refusals'
import {
  CHAT_FIXED_REFUSAL,
  CHAT_GOAL_DONE_REFUSAL,
  countChatConfirm,
  deleteChatEvent,
  updateChatEvent,
} from '@/server/chat-event-writes'
import { blocksWithSettingNow } from '@/server/details-setting'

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

const confirmInputSchema = z.discriminatedUnion('operation', [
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

interface ChatActionDone {
  readonly done: true
}

/** A refusal or a failure, as a code the card turns into its own line. */
interface ChatActionRefused {
  readonly refused: ChatActionRefusal
}

/** An error a check answers to the tool, in words for the model. */
export interface ChatActionError {
  readonly error: string
}

export type ConfirmChatActionResult = ChatActionDone | ChatActionRefused

/** A write's own refusals that have a line on the card; any other error is a failure. */
const WRITE_REFUSALS: ReadonlyMap<unknown, ChatActionRefusal> = new Map([
  [CHAT_FIXED_REFUSAL, 'fixed'],
  [CHAT_GOAL_DONE_REFUSAL, 'goal'],
  [NOT_FOUND, 'missing'],
])

function refused(code: ChatActionRefusal): ChatActionRefused {
  return { refused: code }
}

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

/**
 * The columns a proposal's checks read of its target. A function, not a
 * module constant, so importing this module never reads the schema's columns.
 */
function targetColumns() {
  return {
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
  }
}

/** `userId`'s own event with this id (id AND user_id), or undefined. */
export async function readChatTarget(
  userId: string,
  eventId: string,
): Promise<ChatTargetRow | undefined> {
  const [row] = await db
    .select(targetColumns())
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    .limit(1)
  return row
}

/**
 * `userId`'s own events among these ids (id AND user_id), in one read, keyed
 * by id (cybond-specs#60). An id that is not the caller's is not in the map.
 */
export async function readChatTargets(
  userId: string,
  ids: readonly string[],
): Promise<Map<string, ChatTargetRow>> {
  if (ids.length === 0) return new Map()
  const rows = await db
    .select({ id: events.id, ...targetColumns() })
    .from(events)
    .where(and(inArray(events.id, [...ids]), eq(events.userId, userId)))
  return new Map(rows.map(({ id, ...row }) => [id, row]))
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

/** A write's answer for the card: done, or the code of its refusal; never its text. */
function written(result: object): ConfirmChatActionResult {
  if (!('error' in result)) return DONE
  return refused(WRITE_REFUSALS.get(result.error) ?? 'failed')
}

/**
 * Makes the update or delete Cy proposed, as `userId`, once the checks pass:
 * the proposal parses, the limiter allows it, the event is the caller's, it is
 * not fixed, and it is the event Cy proposed against (same version). Writes
 * nothing otherwise. The limiter runs once, before the read, and fails closed;
 * the write is told it is already counted.
 */
export async function confirmChatAction(
  userId: string,
  input: unknown,
): Promise<ConfirmChatActionResult> {
  const parsed = confirmInputSchema.safeParse(input)
  if (!parsed.success) return refused('failed')
  if (!(await countChatConfirm(userId))) return refused('failed')
  return confirmCounted(userId, parsed.data)
}

/** The result of "Confirm all": one answer per card, in order, or the batch's refusal. */
export type ConfirmChatActionsResult =
  { readonly results: readonly ConfirmChatActionResult[] } | ChatActionRefused

const bulkInputSchema = z.array(z.unknown()).min(1).max(MAX_BULK_ACTIONS)

/**
 * "Confirm all" on several of Cy's action cards (cybond-specs#50), as
 * `userId`. The list is capped and the limiter counts the batch once, before
 * any read, failing closed. Each item then takes the single confirm's checks
 * and write on its own: no transaction, so one refusal or failure leaves the
 * others standing, and a thrown write is reported and answered as failed.
 */
export async function confirmChatActions(
  userId: string,
  input: unknown,
): Promise<ConfirmChatActionsResult> {
  const list = bulkInputSchema.safeParse(input)
  if (!list.success) return refused('failed')
  const proposals = list.data.map((item) => confirmInputSchema.safeParse(item))
  if (!(await countChatConfirm(userId))) return refused('failed')
  const results: ConfirmChatActionResult[] = []
  for (const parsed of proposals) {
    results.push(parsed.success ? await confirmSafely(userId, parsed.data) : refused('failed'))
  }
  return { results }
}

async function confirmSafely(userId: string, proposal: Proposal): Promise<ConfirmChatActionResult> {
  try {
    return await confirmCounted(userId, proposal)
  } catch (error) {
    reportError(error)
    return refused('failed')
  }
}

type Proposal = z.infer<typeof confirmInputSchema>

/** The checks and write for one parsed proposal the limiter has already counted. */
async function confirmCounted(
  userId: string,
  proposal: Proposal,
): Promise<ConfirmChatActionResult> {
  const target = await readChatTarget(userId, proposal.entityId)
  if (target === undefined) return refused('missing')
  if (target.fixed) return refused('fixed')
  if (eventVersion(target) !== proposal.version) return refused('changed')
  if (proposal.operation === 'delete') {
    return written(await deleteChatEvent(userId, proposal.entityId, 'counted'))
  }
  const { addDetails, ...fields } = proposal.changes
  const update = { id: proposal.entityId, ...fields }
  if (addDetails === undefined) return written(await updateChatEvent(userId, update, 'counted'))
  // Only the added blocks: the event's own stay as they are stored.
  const added = proposal.sharingAsked ? addDetails : await blocksWithSettingNow(userId, addDetails)
  const details = appendDetails(target.details, added)
  if (!Array.isArray(details)) return refused('failed')
  return written(await updateChatEvent(userId, { ...update, details }, 'counted'))
}
