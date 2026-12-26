import { createHash, randomUUID } from 'node:crypto'
import {
  applyPlanChange,
  type PlanChangeInput,
  type PlanChangeProposal,
} from '@/lib/chat/plan-change'
import { readyWalk, type SessionWalk, type WalkRefused } from '@/lib/chat/session-walk'
import { planContent } from '@/lib/edited-marks'
import type { SessionPlan } from '@/lib/schemas/session-plan'

// What the `proposePlanChange` tool answers (cybond-specs#2). Server only, for
// `node:crypto`; what the card shares with it is in `plan-change.ts`.

/** Names a plan by what it says, its marks left out: a save adds those to the same plan. */
export function planContentVersion(plan: SessionPlan | null): string {
  return createHash('sha256').update(planContent(plan)).digest('hex')
}

/** The card for a change to the walk's own session, or a refusal the model can act on. */
export function buildPlanChangeProposal(
  session: SessionWalk | null,
  change: PlanChangeInput,
): PlanChangeProposal | WalkRefused {
  const walk = readyWalk(session)
  if ('error' in walk) return walk
  const swaps = (change.changes ?? []).filter(({ action }) => action === 'swap')
  const newIds = swaps.map(() => randomUUID())
  const applied = applyPlanChange(walk.plan, change, newIds)
  if ('error' in applied) return applied
  const { plan, ...shown } = applied
  return {
    eventId: walk.eventId,
    title: walk.title,
    startAt: walk.startAt.toISOString(),
    planVersion: walk.planVersion,
    afterVersion: planContentVersion(plan),
    change,
    newIds,
    ...shown,
  }
}
