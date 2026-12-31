import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '@/db'
import { conversations, eventSeries, measureEntries, measures, messages } from '@/db/schema'
import {
  API_ROUTES,
  chatPathIdSchema,
  type AnsweredChatCard,
  type ApiCardOutcome,
  type ApiErrorCode,
  type ConfirmChatCardsResponse,
} from '@/lib/api-v1/contract'
import { deleteCardView, updateCardView, type ActionCardTarget } from '@/lib/chat/action-card-view'
import {
  actionCardSummary,
  confirmedLine,
  deniedParts,
  isHiddenSignal,
  measureCardSummary,
  type ActionCardFields,
} from '@/lib/chat/card-signal'
import type { ConfirmChatActionInput } from '@/lib/chat/confirm-input'
import { contextClock } from '@/lib/chat/context-format'
import { conversationTitleFrom } from '@/lib/chat/conversation-title'
import { buildMeasureProposal, type MeasureEntryProposal } from '@/lib/chat/measure-proposal'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { eventChangeSchema } from '@/lib/schemas/event'
import { ENTRY_SAVE_FAILED } from '@/lib/schemas/goals'
import { NOTHING_SAVED } from '@/lib/refusals'

import { cardWrite, type CardWrite } from '@/server/api-v1/chat-cards'
import { refusalResponse, serveWrite, writtenResponse } from '@/server/api-v1/endpoint'
import {
  confirmChatActions,
  eventVersion,
  readChatTargets,
  type ChatTargetRow,
} from '@/server/chat-action-writes'
import { acquireChatTurnLock, getChatTurnInFlight } from '@/server/chat-turn-lock'
import { createEventFor } from '@/server/core/events'
import { logMeasureEntryFor, MEASURE_NOT_FOUND } from '@/server/core/measure-entries'
import { createSeriesFor } from '@/server/core/series'
import { withSettingNow } from '@/server/details-setting'
import { storeUserTurn } from '@/server/queries/chat-turns'
import { bumpConversationExpiryForUser } from '@/server/queries/conversation-expiry'
import { sessionLinkOf } from '@/server/session-walk'

// Saving the cards the app confirmed. Each one is saved through the function the
// website's card saves with, and then recorded in the chat as the website records
// it, under the card's id. A repeat after a lost answer saves nothing twice: the
// record says it is done; without one, the row made under the card's id does, or
// the event that already holds the change.

/** What became of a card, and the words to record it with once it is saved. */
type Saved =
  | { readonly outcome: 'done'; readonly summary: string }
  | { readonly outcome: Exclude<ApiCardOutcome, 'done'> }

type Write<To extends CardWrite['to']> = Extract<CardWrite, { readonly to: To }>

const FAILED: Saved = { outcome: 'failed' }

function logFailure(name: string, userId: string, error: unknown): void {
  logger.error({ userId, errorName: errorName(unwrapQueryError(error)) }, name)
}

/** A core's answer to a create: fields it refuses are an object, any failure a text. */
function created(result: object, summary: string): Saved {
  if (!('error' in result)) return { outcome: 'done', summary }
  return { outcome: typeof result.error === 'object' ? 'invalid' : 'failed' }
}

async function saveEvent(userId: string, { input, summary }: Write<'event'>): Promise<Saved> {
  // The create answers a repeat with the caller's own row.
  return created(await createEventFor(userId, input), summary)
}

async function saveSeries(userId: string, { input, summary }: Write<'series'>): Promise<Saved> {
  // Read first: the create takes a row that was edited since for another one.
  const [own] = await db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(and(eq(eventSeries.id, input.id), eq(eventSeries.userId, userId)))
    .limit(1)
  if (own !== undefined) return { outcome: 'done', summary }
  // As the website's `createSeries`: the sharing setting as it is now, not as Cy proposed under.
  return created(await createSeriesFor(userId, await withSettingNow(userId, input)), summary)
}

type SentEntry = Write<'measure'>['entry']

/** `entry` worded by the caller's own measure, as its card is, or why it cannot be. */
export async function wordedEntry(
  userId: string,
  entry: SentEntry,
): Promise<MeasureEntryProposal | 'missing' | 'invalid'> {
  const [measure] = await db
    .select({
      id: measures.id,
      name: measures.name,
      dimension: measures.dimension,
      freeUnit: measures.freeUnit,
    })
    .from(measures)
    .where(and(eq(measures.id, entry.measureId), eq(measures.userId, userId)))
    .limit(1)
  if (measure === undefined) return 'missing'
  const { value, unit, date } = entry
  const asked = { measureId: entry.measureId, value, ...(unit !== undefined && { unit }), date }
  // Worded for its own day: the write checks the day against today.
  const worded = buildMeasureProposal(measure, asked, date)
  return 'error' in worded ? 'invalid' : worded
}

async function saveEntry(
  userId: string,
  id: string,
  { entry, timeZone }: Write<'measure'>,
): Promise<Saved> {
  const worded = await wordedEntry(userId, entry)
  if (typeof worded === 'string') return { outcome: worded }
  const [own] = await db
    .select({ id: measureEntries.id })
    .from(measureEntries)
    .where(and(eq(measureEntries.id, id), eq(measureEntries.userId, userId)))
    .limit(1)
  if (own === undefined) {
    const logged = await logMeasureEntryFor(userId, entry, { timeZone, id })
    if ('error' in logged) return { outcome: entryRefusal(logged.error) }
  }
  return { outcome: 'done', summary: measureCardSummary(worded, true) }
}

function entryRefusal(error: unknown): Exclude<ApiCardOutcome, 'done'> {
  if (error === MEASURE_NOT_FOUND) return 'missing'
  return error === ENTRY_SAVE_FAILED || error === NOTHING_SAVED ? 'failed' : 'invalid'
}

function sameInstant(sent: string | null | undefined, stored: Date | null): boolean {
  return sent == null || new Date(sent).getTime() === stored?.getTime()
}

function hasBlocks(added: readonly { readonly id: string }[], stored: unknown): boolean {
  const ids = new Set(
    Array.isArray(stored) ? stored.map((block: { readonly id?: unknown }) => block.id) : [],
  )
  return added.every(({ id }) => ids.has(id))
}

/** Whether `row` is already as `proposal` would leave it. */
function holdsChange(row: ChatTargetRow, proposal: ConfirmChatActionInput): boolean {
  if (proposal.operation === 'delete') return false
  const { addDetails = [], startAt, endAt, ...rest } = proposal.changes
  const texts = eventChangeSchema.parse(rest)
  return (
    sameInstant(startAt, row.startAt) &&
    sameInstant(endAt, row.endAt) &&
    (rest.allDay ?? row.allDay) === row.allDay &&
    (rest.status ?? row.status) === row.status &&
    (['title', 'location', 'description', 'color'] as const).every(
      (key) => texts[key] === undefined || (texts[key] ?? '') === (row[key] ?? ''),
    ) &&
    hasBlocks(addDetails, row.details)
  )
}

/** The words of the change over the event as it is stored before it. */
function changeWords(row: ActionCardTarget, { proposal, timeZone }: Write<'change'>): string {
  const clock = contextClock(new Date(), timeZone)
  return actionCardSummary(
    proposal.operation === 'delete'
      ? deleteCardView(row, clock)
      : updateCardView(row, proposal.changes, clock),
  )
}

/** What a change comes to that no longer meets the event it was proposed for. */
function withoutItsEvent(row: ChatTargetRow | undefined, write: Write<'change'>): Saved | null {
  if (row === undefined) return { outcome: 'missing' }
  if (eventVersion(row) === write.proposal.version) return null
  // An earlier request saved it: the event has no words of before left, the card has.
  if (holdsChange(row, write.proposal)) {
    return { outcome: 'done', summary: actionCardSummary(write.shown as ActionCardFields) }
  }
  return { outcome: row.fixed ? 'fixed' : 'changed' }
}

/** Saves changes to events in the order asked, on one count of the confirm limit. */
async function saveChanges(
  userId: string,
  writes: readonly Write<'change'>[],
): Promise<readonly Saved[]> {
  const rows = await readChatTargets(
    userId,
    writes.map(({ proposal }) => proposal.entityId),
  )
  const settled = writes.map((write) => withoutItsEvent(rows.get(write.proposal.entityId), write))
  const open = writes.filter((_, index) => settled[index] === null)
  if (open.length === 0) return settled.map((saved) => saved ?? FAILED)
  const answer = await confirmChatActions(
    userId,
    open.map(({ proposal }) => proposal),
  )
  const results = 'results' in answer ? [...answer.results] : []
  return settled.map((saved, index): Saved => {
    if (saved !== null) return saved
    const result = results.shift()
    if (result === undefined) return FAILED
    if ('refused' in result) return { outcome: result.refused }
    const write = writes[index]!
    return { outcome: 'done', summary: changeWords(rows.get(write.proposal.entityId)!, write) }
  })
}

function saveOne(
  userId: string,
  id: string,
  write: Exclude<CardWrite, { readonly to: 'change' }>,
): Promise<Saved> {
  switch (write.to) {
    case 'event':
      return saveEvent(userId, write)
    case 'series':
      return saveSeries(userId, write)
    case 'measure':
      return saveEntry(userId, id, write)
  }
}

/** What the chat already says of a card, by its id. */
async function recordedOutcomes(
  chatId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string | null, ApiCardOutcome>> {
  const rows = await db
    .select({ id: messages.clientMessageId, content: messages.content })
    .from(messages)
    .where(and(eq(messages.conversationId, chatId), inArray(messages.clientMessageId, [...ids])))
  return new Map(
    rows.map(({ id, content }) => {
      const text = String(content)
      if (deniedParts(text) !== null) return [id, 'declined']
      // Typed words under this id: it cannot be the id of a card.
      return [id, isHiddenSignal(text) ? 'done' : 'failed']
    }),
  )
}

/** Saves the cards whose outcome the chat does not say yet; a thrown error is `failed`. */
async function saveCards(
  userId: string,
  cards: readonly AnsweredChatCard[],
): Promise<ReadonlyMap<string, Saved>> {
  const saved = new Map<string, Saved>()
  const changes: { readonly id: string; readonly write: Write<'change'> }[] = []
  try {
    for (const card of cards) {
      const write = cardWrite(card)
      if (write === null) saved.set(card.id, { outcome: 'invalid' })
      else if (write.to === 'change') changes.push({ id: card.id, write })
      else saved.set(card.id, await saveOne(userId, card.id, write))
    }
    if (changes.length > 0) {
      const results = await saveChanges(
        userId,
        changes.map(({ write }) => write),
      )
      changes.forEach(({ id }, index) => saved.set(id, results[index]!))
    }
  } catch (error) {
    logFailure('confirmChatCards save failed', userId, error)
  }
  return saved
}

/** Records a saved card. Without its record it is `failed`: a repeat adds the record alone. */
async function recorded(userId: string, chatId: string, id: string, saved: Saved) {
  if (saved.outcome !== 'done') return saved.outcome
  try {
    await storeUserTurn(chatId, confirmedLine(saved.summary), id)
    return 'done'
  } catch (error) {
    logFailure('confirmChatCards record failed', userId, error)
    return 'failed'
  }
}

async function confirmUnderLock(
  userId: string,
  chatId: string,
  cards: readonly AnsweredChatCard[],
): Promise<ConfirmChatCardsResponse> {
  const known = await recordedOutcomes(
    chatId,
    cards.map(({ id }) => id),
  )
  const saved = await saveCards(
    userId,
    cards.filter(({ id }) => !known.has(id)),
  )
  const results: ConfirmChatCardsResponse['results'] = []
  // One after another: the chat reads its lines in the order they were stored.
  for (const { id } of cards) {
    const outcome = known.get(id) ?? (await recorded(userId, chatId, id, saved.get(id) ?? FAILED))
    results.push({ id, outcome })
  }
  const lines = [...saved.values()].filter((card) => card.outcome === 'done')
  if (lines.length > 0) await keepChat(userId, chatId, confirmedLine(lines[0]!.summary))
  return { results }
}

/** Puts the chat's expiry off, as any turn does. The cards are saved: a failure changes no answer. */
async function keepChat(userId: string, chatId: string, line: string): Promise<void> {
  try {
    await bumpConversationExpiryForUser(userId, chatId, conversationTitleFrom(line))
  } catch (error) {
    logFailure('confirmChatCards expiry failed', userId, error)
  }
}

type ConfirmAnswer =
  { readonly data: ConfirmChatCardsResponse } | { readonly refusal: ApiErrorCode }

/** Why a chat waits for the turn in flight: its own, or the one of another chat. */
export function busyRefusal(
  inFlight: string | null,
  chatId: string,
): 'turn_in_flight' | 'turn_in_flight_elsewhere' {
  return inFlight !== null && inFlight !== chatId ? 'turn_in_flight_elsewhere' : 'turn_in_flight'
}

/** Saves `cards` in `userId`'s own chat and says what became of each. */
export async function confirmChatCardsFor(
  userId: string,
  sentChatId: string,
  cards: readonly AnsweredChatCard[],
): Promise<ConfirmAnswer> {
  // A chat that is not there, not the caller's, or deleted: one answer, so none tells of another.
  const parsed = chatPathIdSchema.safeParse(sentChatId)
  if (!parsed.success) return { refusal: 'not_found' }
  const chatId = parsed.data
  const [chat] = await db
    .select({ sessionEventId: sessionLinkOf(chatId) })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, chatId),
        eq(conversations.userId, userId),
        isNull(conversations.deletedAt),
      ),
    )
    .limit(1)
  if (chat === undefined) return { refusal: 'not_found' }
  if (chat.sessionEventId !== null) return { refusal: 'website_only' }
  const lock = await acquireChatTurnLock(userId, chatId)
  if (lock.status === 'unavailable') return { refusal: 'unavailable' }
  if (lock.status === 'busy') {
    return { refusal: busyRefusal(await getChatTurnInFlight(userId), chatId) }
  }
  try {
    return { data: await confirmUnderLock(userId, chatId, cards) }
  } finally {
    await lock.release()
  }
}

/** `POST /chats/{chatId}/cards/confirm` */
export function confirmChatCards(req: Request, chatId: string): Promise<Response> {
  const route = API_ROUTES.confirmChatCards
  return serveWrite(req, route.body, async (userId, { cards }) => {
    const answer = await confirmChatCardsFor(userId, chatId, cards)
    return 'data' in answer ? writtenResponse(route, answer.data) : refusalResponse(answer)
  })
}
