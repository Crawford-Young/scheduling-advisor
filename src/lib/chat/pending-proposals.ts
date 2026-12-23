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

function writeStored(key: string, value: unknown): void {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Blocked or full: nothing is carried.
  }
}

function removeStored(key: string): void {
  try {
    window.sessionStorage.removeItem(key)
  } catch {
    // Blocked: nothing was stored either.
  }
}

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
  writeStored(storageKey(conversationId), proposals)
}

/** Read the carried proposals for `conversationId`. Returns [] under SSR, absent key, or invalid data. Does NOT delete. */
export function readPendingProposals(conversationId: string): readonly EventProposal[] {
  if (typeof window === 'undefined') return []
  const parsed = pendingProposalsSchema.safeParse(readStored(storageKey(conversationId)))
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

/** Serialize undecided habits for `conversationId`. No-op under SSR or when empty. */
export function writePendingHabits(conversationId: string, habits: readonly PendingHabit[]): void {
  if (typeof window === 'undefined' || habits.length === 0) return
  writeStored(`${HABITS_KEY_PREFIX}${conversationId}`, habits)
}

/** Read the carried habits, by the same rules as the events. */
export function readPendingHabits(conversationId: string): readonly PendingHabit[] {
  if (typeof window === 'undefined') return []
  const parsed = pendingHabitsSchema.safeParse(readStored(`${HABITS_KEY_PREFIX}${conversationId}`))
  return parsed.success ? parsed.data : []
}

/** Remove the carried proposals, events and habits, for `conversationId`. No-op under SSR. */
export function clearPendingProposals(conversationId: string): void {
  if (typeof window === 'undefined') return
  removeStored(storageKey(conversationId))
  removeStored(`${HABITS_KEY_PREFIX}${conversationId}`)
}
