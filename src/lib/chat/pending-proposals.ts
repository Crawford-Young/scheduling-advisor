import { z } from 'zod'
import { parseHabitProposal, type HabitProposal } from '@/lib/chat/habit-proposal'
import { dayOfWeekSchema, recurrenceFrequencySchema } from '@/lib/chat/weekdays'
import { detailBlocksSchema } from '@/lib/schemas/detail-blocks'
import type { EventProposal } from '@/components/chat/tool-result-renderer'

// One-shot sessionStorage handoff for pending event and habit proposals across the chat
// popup → /chat "Expand" navigation. Persisted chat history is text-only (the
// proposeEvent tool blocks are deliberately never stored — dangling tool_use
// blocks 400 the Anthropic API), so an unresolved ✓/✗ card would be lost on
// expand. This carries the live card across the reload without persisting any
// tool block. Keyed by conversation id; the /chat surface reads then clears once.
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

function storageKey(conversationId: string): string {
  return `${STORAGE_KEY_PREFIX}${conversationId}`
}

/** Serialize unresolved proposals for `conversationId`. No-op under SSR or when empty. */
export function writePendingProposals(
  conversationId: string,
  proposals: readonly EventProposal[],
): void {
  if (typeof window === 'undefined') return
  if (proposals.length === 0) return
  window.sessionStorage.setItem(storageKey(conversationId), JSON.stringify(proposals))
}

/** Read the carried proposals for `conversationId`. Returns [] under SSR, absent key, or invalid data. Does NOT delete. */
export function readPendingProposals(conversationId: string): readonly EventProposal[] {
  if (typeof window === 'undefined') return []
  const raw = window.sessionStorage.getItem(storageKey(conversationId))
  if (raw === null) return []
  try {
    return pendingProposalsSchema.parse(JSON.parse(raw))
  } catch {
    return []
  }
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

/** Serialize undecided habits for `conversationId`. No-op under SSR or when empty. */
export function writePendingHabits(conversationId: string, habits: readonly PendingHabit[]): void {
  if (typeof window === 'undefined' || habits.length === 0) return
  window.sessionStorage.setItem(`${HABITS_KEY_PREFIX}${conversationId}`, JSON.stringify(habits))
}

/** Read the carried habits, by the same rules as the events. */
export function readPendingHabits(conversationId: string): readonly PendingHabit[] {
  if (typeof window === 'undefined') return []
  const raw = window.sessionStorage.getItem(`${HABITS_KEY_PREFIX}${conversationId}`)
  if (raw === null) return []
  try {
    return pendingHabitsSchema.parse(JSON.parse(raw))
  } catch {
    return []
  }
}

/** Remove the carried proposals, events and habits, for `conversationId`. No-op under SSR. */
export function clearPendingProposals(conversationId: string): void {
  if (typeof window === 'undefined') return
  window.sessionStorage.removeItem(storageKey(conversationId))
  window.sessionStorage.removeItem(`${HABITS_KEY_PREFIX}${conversationId}`)
}
