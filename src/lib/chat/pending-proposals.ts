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
// its conversation on every visit, and a card leaves only when it is decided or
// its reply is dropped.
const STORAGE_KEY_PREFIX = 'chat-pending-proposals:'
const HABITS_KEY_PREFIX = 'chat-pending-habits:'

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
  recurrenceCount: z.number().optional(),
  // A proposal built from a template (cybond-specs#45): the same strict list the
  // actions take, so a tampered block fails the read whole.
  details: detailBlocksSchema.optional(),
  color: z.string().nullable().optional(),
  templateName: z.string().optional(),
})

const pendingProposalsSchema = z.array(pendingProposalSchema).readonly()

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
  return `${STORAGE_KEY_PREFIX}${conversationId}`
}

function habitsKey(conversationId: string): string {
  return `${HABITS_KEY_PREFIX}${conversationId}`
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

/** The undecided event cards of `conversationId`; [] under SSR, with none kept, or for invalid data. */
export function readPendingProposals(conversationId: string): readonly EventProposal[] {
  const parsed = pendingProposalsSchema.safeParse(readStored(eventsKey(conversationId)))
  return parsed.success ? parsed.data : []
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

const pendingHabitsSchema = z.array(
  z.object({
    toolCallId: z.string(),
    seriesId: z.uuid(),
    proposal: z.unknown().transform((value, ctx): HabitProposal => {
      const proposal = parseHabitProposal(value)
      if (proposal !== null) return proposal
      ctx.addIssue('Not a habit proposal')
      return z.NEVER
    }),
  }),
)

/** Keep an undecided habit card for its conversation, in place of an older copy of it. */
export function keepPendingHabit(conversationId: string, habit: PendingHabit): void {
  const others = without(readPendingHabits(conversationId), habit.toolCallId)
  writeStored(habitsKey(conversationId), [...others, habit])
}

/** The undecided habit cards, by the same rules as the events. */
export function readPendingHabits(conversationId: string): readonly PendingHabit[] {
  const parsed = pendingHabitsSchema.safeParse(readStored(habitsKey(conversationId)))
  return parsed.success ? parsed.data : []
}

/** Drop a card, event or habit, that was decided or whose reply was dropped. */
export function forgetPending(conversationId: string, toolCallId: string): void {
  writeStored(eventsKey(conversationId), without(readPendingProposals(conversationId), toolCallId))
  writeStored(habitsKey(conversationId), without(readPendingHabits(conversationId), toolCallId))
}
