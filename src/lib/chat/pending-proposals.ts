import { z } from 'zod'
import { parseCheckInProposal, type CheckInProposal } from '@/lib/chat/check-in-proposal'
import { parseHabitProposal, type HabitProposal } from '@/lib/chat/habit-proposal'
import { parsePlanChangeProposal, type PlanChangeProposal } from '@/lib/chat/plan-change'
import { dayOfWeekSchema, recurrenceFrequencySchema } from '@/lib/chat/weekdays'
import { detailBlocksSchema } from '@/lib/schemas/detail-blocks'
import type { EventProposal } from '@/components/chat/tool-result-renderer'

// One-shot sessionStorage handoff for pending event and habit proposals across the
// chat popup → /chat "Expand" navigation. Persisted chat history is text-only (the
// proposal tool blocks are deliberately never stored — dangling tool_use
// blocks 400 the Anthropic API), so an unresolved ✓/✗ card would be lost on
// expand. This carries the live card across the reload without persisting any
// tool block. Keyed by conversation id; the /chat surface reads then clears once.
export const PENDING_PROPOSALS_KEY_PREFIX = 'chat-pending-proposals:'

// What `CarriedMarks` adds to any kind of card.
const marksShape = {
  outcome: z.enum(['confirmed', 'denied']).optional(),
  unfinished: z.boolean().optional(),
  questionId: z.string().optional(),
}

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
  createId: z.uuid().optional(),
  ...marksShape,
})

const pendingHabitSchema = z.object({
  toolCallId: z.string(),
  seriesId: z.uuid(),
  proposal: z.unknown().transform((value, ctx): HabitProposal => {
    const proposal = parseHabitProposal(value)
    if (proposal !== null) return proposal
    ctx.addIssue('Not a habit proposal')
    return z.NEVER
  }),
  ...marksShape,
})

const pendingCheckInSchema = z.object({
  toolCallId: z.string(),
  checkIn: z.unknown().transform((value, ctx): CheckInProposal => {
    const checkIn = parseCheckInProposal(value)
    if (checkIn !== null) return checkIn
    ctx.addIssue('Not a check-in proposal')
    return z.NEVER
  }),
  ...marksShape,
})

const pendingPlanChangeSchema = z.object({
  toolCallId: z.string(),
  planChange: z.unknown().transform((value, ctx): PlanChangeProposal => {
    const planChange = parsePlanChangeProposal(value)
    if (planChange !== null) return planChange
    ctx.addIssue('Not a plan change')
    return z.NEVER
  }),
  ...marksShape,
})

/** A walk-through's check-in card (cybond-specs#5). */
export interface PendingCheckIn {
  readonly toolCallId: string
  readonly checkIn: CheckInProposal
}

/** A walk-through's plan change card (cybond-specs#2). */
export interface PendingPlanChange {
  readonly toolCallId: string
  readonly planChange: PlanChangeProposal
}

/** Either card of a walk-through. */
export type PendingWalkCard = PendingCheckIn | PendingPlanChange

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

/** What was pressed on a card. */
export type CardOutcome = 'confirmed' | 'denied'

/** A card carried to /chat. One without the mark (an older hand-off) counts as answered. */
interface CarriedMarks {
  /** Its reply was still coming: if that fails, a Retry draws the card again. */
  readonly unfinished?: boolean
  /** The id of the user turn whose reply drew it. */
  readonly questionId?: string
  /** A decided card is kept too, to say what was pressed. */
  readonly outcome?: CardOutcome
}

export interface CarriedEvent extends EventProposal, CarriedMarks {}
export interface CarriedHabit extends PendingHabit, CarriedMarks {}
export interface CarriedCheckIn extends PendingCheckIn, CarriedMarks {}
export interface CarriedPlanChange extends PendingPlanChange, CarriedMarks {}
export type CarriedProposal = CarriedEvent | CarriedHabit | CarriedCheckIn | CarriedPlanChange

export function isHabitCard(card: CarriedProposal): card is CarriedHabit {
  return 'proposal' in card
}

export function isCheckInCard(card: CarriedProposal): card is CarriedCheckIn {
  return 'checkIn' in card
}

export function isPlanChangeCard(card: CarriedProposal): card is CarriedPlanChange {
  return 'planChange' in card
}

const pendingProposalsSchema = z
  .array(
    z.union([
      pendingHabitSchema,
      pendingCheckInSchema,
      pendingPlanChangeSchema,
      pendingProposalSchema,
    ]),
  )
  .readonly()

function storageKey(conversationId: string): string {
  return `${PENDING_PROPOSALS_KEY_PREFIX}${conversationId}`
}

/** Serialize unresolved proposals for `conversationId`. No-op under SSR or when empty. */
export function writePendingProposals(
  conversationId: string,
  proposals: readonly CarriedProposal[],
): void {
  if (typeof window === 'undefined') return
  if (proposals.length === 0) return
  try {
    window.sessionStorage.setItem(storageKey(conversationId), JSON.stringify(proposals))
  } catch {
    // Storage blocked or full: `open-cards.ts` still holds the cards in this tab.
  }
}

/** Read the carried proposals for `conversationId`. Returns [] under SSR, absent key, blocked storage, or invalid data. Does NOT delete. */
export function readPendingProposals(conversationId: string): readonly CarriedProposal[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.sessionStorage.getItem(storageKey(conversationId))
    if (raw === null) return []
    return pendingProposalsSchema.parse(JSON.parse(raw))
  } catch {
    return []
  }
}

/** Remove the carried proposals for `conversationId`. No-op under SSR. */
export function clearPendingProposals(conversationId: string): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(storageKey(conversationId))
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/** What a card's save state is kept under: the id its create is made under, or its tool call. */
export function cardSaveKey(card: CarriedProposal): string {
  if (isHabitCard(card)) return card.seriesId
  if (isCheckInCard(card) || isPlanChangeCard(card)) return card.toolCallId
  return card.createId ?? card.toolCallId
}
