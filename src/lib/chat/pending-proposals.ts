import { z } from 'zod'
import { parseHabitProposal, type HabitProposal } from '@/lib/chat/habit-proposal'
import { dayOfWeekSchema, recurrenceFrequencySchema } from '@/lib/chat/weekdays'
import { detailBlocksSchema } from '@/lib/schemas/detail-blocks'
import type { EventProposal } from '@/components/chat/tool-result-renderer'

// The undecided event and habit cards of each conversation, in sessionStorage:
// the one record of them that outlives the chat view they were proposed in.
// Persisted chat history is text-only (the proposeEvent tool blocks are
// deliberately never stored: dangling tool_use blocks 400 the Anthropic API), so
// without it an unresolved card is lost when the popup closes or expands to
// /chat. The popup keeps a card here as it opens, /chat draws what is kept for
// its conversation on every visit, and a card leaves only when it is decided,
// its reply is dropped for a retry or the user signs out (`clearKeptChat`). An
// event card leaves as its Confirm is sent (`takePendingProposal`).
export const PENDING_PROPOSALS_KEY_PREFIX = 'chat-pending-proposals:'
export const PENDING_HABITS_KEY_PREFIX = 'chat-pending-habits:'

// Mirrors the EventProposal shape (tool-result-renderer). Zod-validated on read
// per the system-boundary rule — sessionStorage is untrusted input.
const pendingProposalSchema = z.object({
  toolCallId: z.string(),
  title: z.string(),
  date: z.string(),
  start: z.string(),
  end: z.string(),
  description: z.string().optional(),
  recurrence: recurrenceFrequencySchema.optional(),
  recurrenceDays: z.array(dayOfWeekSchema).readonly().optional(),
  recurrenceCount: z.number().int().min(1).optional(),
  // A proposal built from a template (cybond-specs#45): the same strict list the
  // actions take, so a tampered block fails the whole card.
  details: detailBlocksSchema.optional(),
  color: z.string().nullable().optional(),
  templateName: z.string().optional(),
})

/**
 * Session storage can be blocked or full, and then even naming it can throw.
 * The cards are lost in that case; Expand and /chat go on without them.
 */
function readStored(key: string): unknown {
  try {
    return JSON.parse(window.sessionStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

/** The stored entries `schema` can read; one that it cannot costs only itself. */
function readCards<T>(key: string, schema: z.ZodType<T>): readonly T[] {
  const stored = readStored(key)
  if (!Array.isArray(stored)) return []
  return stored.flatMap((entry: unknown) => {
    const parsed = schema.safeParse(entry)
    return parsed.success ? [parsed.data] : []
  })
}

interface PendingCard {
  readonly toolCallId: string
}

function writeStored(key: string, cards: readonly PendingCard[]): void {
  try {
    if (cards.length === 0) window.sessionStorage.removeItem(key)
    else window.sessionStorage.setItem(key, JSON.stringify(cards))
  } catch {
    // Blocked or full: nothing is carried.
  }
}

function eventsKey(conversationId: string): string {
  return `${PENDING_PROPOSALS_KEY_PREFIX}${conversationId}`
}

function habitsKey(conversationId: string): string {
  return `${PENDING_HABITS_KEY_PREFIX}${conversationId}`
}

/** Everything in `cards` but `toolCallId`. */
function without<T extends PendingCard>(cards: readonly T[], toolCallId: string): readonly T[] {
  return cards.filter((card) => card.toolCallId !== toolCallId)
}

/** Keep an undecided event card for its conversation, in place of an older copy of it. */
export function keepPendingProposal(conversationId: string, proposal: EventProposal): void {
  const others = without(readPendingProposals(conversationId), proposal.toolCallId)
  writeStored(eventsKey(conversationId), [...others, proposal])
}

/** The undecided event cards of `conversationId`; [] under SSR, with none kept, or with none readable. */
export function readPendingProposals(conversationId: string): readonly EventProposal[] {
  return readCards(eventsKey(conversationId), pendingProposalSchema)
}

// The event cards whose Confirm is on its way, by `takenKey`. Forgetting a card
// takes it out of here too, so a refusal that lands later cannot bring it back.
// In memory only: a reload ends the calls that could put a card back.
const takenCards = new Map<string, EventProposal>()

function takenKey(conversationId: string, toolCallId: string): string {
  return `${conversationId}/${toolCallId}`
}

/**
 * Drop an event card as its Confirm is sent, and return the way to put it back
 * when it is sure that no event was made. A second createEvent makes a second
 * event, so until the answer is known, or for good when it is lost, no later
 * visit may offer Confirm again: a missing card is better than a doubled event.
 * A card forgotten in the meantime stays forgotten.
 */
export function takePendingProposal(conversationId: string, toolCallId: string): () => void {
  const taken = readPendingProposals(conversationId).find((card) => card.toolCallId === toolCallId)
  forgetPending(conversationId, toolCallId)
  const key = takenKey(conversationId, toolCallId)
  if (taken) takenCards.set(key, taken)
  return () => {
    const card = takenCards.get(key)
    takenCards.delete(key)
    if (card) keepPendingProposal(conversationId, card)
  }
}

/** Lets no card back whose Confirm is on its way: for sign-out, which clears them all. */
export function forgetTakenProposals(): void {
  takenCards.clear()
}

/** An undecided habit card, with the id its series is made under. */
export interface PendingHabit {
  readonly toolCallId: string
  /**
   * Carried, never made again: when the first card's Confirm reached the server
   * and its answer was lost, the same id makes the second Confirm a repeat.
   */
  readonly seriesId: string
  readonly proposal: HabitProposal
}

const pendingHabitSchema = z.object({
  toolCallId: z.string(),
  seriesId: z.uuid(),
  proposal: z.unknown().transform((value, ctx): HabitProposal => {
    const proposal = parseHabitProposal(value)
    if (proposal !== null) return proposal
    ctx.addIssue('Not a habit proposal')
    return z.NEVER
  }),
})

/** Keep an undecided habit card for its conversation, in place of an older copy of it. */
export function keepPendingHabit(conversationId: string, habit: PendingHabit): void {
  const others = without(readPendingHabits(conversationId), habit.toolCallId)
  writeStored(habitsKey(conversationId), [...others, habit])
}

/** The undecided habit cards, by the same rules as the events. */
export function readPendingHabits(conversationId: string): readonly PendingHabit[] {
  return readCards(habitsKey(conversationId), pendingHabitSchema)
}

/** Drop a card, event or habit, that was decided or whose reply was dropped. */
export function forgetPending(conversationId: string, toolCallId: string): void {
  takenCards.delete(takenKey(conversationId, toolCallId))
  writeStored(eventsKey(conversationId), without(readPendingProposals(conversationId), toolCallId))
  writeStored(habitsKey(conversationId), without(readPendingHabits(conversationId), toolCallId))
}
