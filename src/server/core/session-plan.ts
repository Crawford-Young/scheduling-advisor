import { revalidatePath } from 'next/cache'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { events } from '@/db/schema'
import { markEdited, sameContent, samePlan } from '@/lib/edited-marks'
import { NOT_FOUND, PLAN_CHANGED } from '@/lib/refusals'
import {
  MAX_DETAIL_BLOCKS,
  findExerciseBlock,
  parseModelDetailBlocks,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { saveSessionPlanSchema } from '@/lib/schemas/session-plan-save'
import { updateEventFor } from '@/server/core/events'

// The hand editor's save (cybond-specs#2). A PLAIN module, never 'use server':
// it takes the caller's `userId` (docs/agents/mcp-core.md). It changes one
// event's own plan, never the series' or another session's.

const UNREADABLE_DETAILS = "This session's details can't be read, so its plan can't be changed."
const NO_ROOM_FOR_PLAN = `This session already has ${MAX_DETAIL_BLOCKS} details. Remove one to add a plan.`

interface SaveSessionPlanSuccess {
  readonly data: { readonly success: true }
}

interface SaveSessionPlanError {
  readonly error: unknown
}

export type SaveSessionPlanResult = SaveSessionPlanSuccess | SaveSessionPlanError

/** The stored blocks, or null when they can't be read. An invalid diagram costs only itself. */
function readBlocks(stored: unknown): DetailBlock[] | null {
  if (stored === null) return []
  const parsed = parseModelDetailBlocks(stored, () => undefined)
  return parsed.success ? parsed.data : null
}

/** The blocks with `plan` in the exercise block's place, or in a new last block. */
function withPlan(blocks: readonly DetailBlock[], plan: SessionPlan): DetailBlock[] {
  const current = findExerciseBlock(blocks)
  if (current === null) {
    return [...blocks, { id: crypto.randomUUID(), kind: 'exercise', plan, shared: false }]
  }
  return blocks.map((block) => (block === current ? { ...current, plan } : block))
}

/** The page shows the plan now stored. */
function saved(eventId: string): SaveSessionPlanSuccess {
  revalidatePath(`/sessions/${eventId}`)
  return { data: { success: true } }
}

/**
 * Saves the plan of one event `userId` owns, only while the stored plan is
 * still the one the editor started from (`base`).
 */
export async function saveSessionPlanFor(
  userId: string,
  input: unknown,
): Promise<SaveSessionPlanResult> {
  const parsed = saveSessionPlanSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { eventId, base, plan } = parsed.data

  const [event] = await db
    .select({ details: events.details, seriesId: events.seriesId })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    .limit(1)
  if (!event) return { error: NOT_FOUND }

  const blocks = readBlocks(event.details)
  if (blocks === null) return { error: UNREADABLE_DETAILS }
  const stored = findExerciseBlock(blocks)?.plan ?? null
  const details = withPlan(blocks, plan)
  const editedFrom = base === null ? [] : withPlan(blocks, base)
  if (samePlan(stored, plan)) {
    // A retry after a lost answer: the first try saved it, so `base` is old. Not
    // one when a session of a series lacks a mark this save would set, or the
    // record that the plan is its own: another write stored the same values, and
    // the person's change still needs both.
    const isStored =
      event.seriesId === null ||
      (sameContent(markEdited(details, blocks, editedFrom), blocks) &&
        (samePlan(base, plan) || findExerciseBlock(blocks)?.ownPlan === true))
    if (isStored) return saved(eventId)
  } else if (!samePlan(stored, base)) {
    return { error: PLAN_CHANGED }
  }
  if (details.length > MAX_DETAIL_BLOCKS) return { error: NO_ROOM_FOR_PLAN }

  // The raw value read above, not the parsed one: that is what the row holds.
  const written = await updateEventFor(
    userId,
    { id: eventId, details },
    { ifDetails: event.details, editedFrom },
  )
  return 'error' in written ? written : saved(eventId)
}
