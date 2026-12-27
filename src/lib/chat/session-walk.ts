// "Walk me through it" (cybond-specs#5): what one chat knows of the session it
// was opened for. Pure and client-safe; `src/server/session-walk.ts` reads it.
import type { SessionItem, SessionPlan, SessionRoute } from '@/lib/schemas/session-plan'

/** The owner's session as it is now. Built field by field; never a spread row. */
export interface SessionWalk {
  readonly eventId: string
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly plan: SessionPlan | null
  /** Changes with any edit of the plan, so a card can tell it was built from an older one. */
  readonly planVersion: string
  /** The plan is this session's own, not its series'. */
  readonly ownPlan: boolean
  /** Of a series, so a check-in can move the plan of its later sessions. */
  readonly inSeries: boolean
  readonly checkedIn: boolean
}

/** What a walk-through's page shows of the session it is for. */
export interface WalkOfChat {
  readonly eventId: string
  readonly checkedIn: boolean
}

/** A session that can be walked through and checked in. */
export interface ReadyWalk extends SessionWalk {
  readonly startAt: Date
  readonly plan: SessionPlan
}

/** Why a session can't be walked through, said the same way by the start, Cy and the card. */
export const WALK_REFUSALS = {
  gone: 'This session is no longer on your calendar.',
  checkedIn: 'This session is already checked in.',
  untimed: "This session has no time, so it can't be checked in.",
  noPlan: 'This session has no plan to go through.',
} as const

export interface WalkRefused {
  readonly error: string
}

function isReady(walk: SessionWalk): walk is ReadyWalk {
  return walk.startAt !== null && walk.plan !== null
}

/** The session when it can still be checked in, or the plain reason it can't. */
export function readyWalk(walk: SessionWalk | null): ReadyWalk | WalkRefused {
  if (walk === null) return { error: WALK_REFUSALS.gone }
  if (walk.checkedIn) return { error: WALK_REFUSALS.checkedIn }
  if (isReady(walk)) return walk
  return { error: walk.startAt === null ? WALK_REFUSALS.untimed : WALK_REFUSALS.noPlan }
}

/** The longest ref a tool of the walk takes. */
export const MAX_ITEM_REF_LENGTH = 8

/** One plan item under the short ref Cy names it by. */
export interface WalkItem {
  readonly ref: string
  readonly route: SessionRoute
  readonly item: SessionItem
}

/**
 * Every item of every route, numbered i1, i2, … in plan order. An item id is
 * only unique within its route, so the ref names the route too, and the model
 * never handles a stored id.
 */
export function walkItems(plan: SessionPlan): WalkItem[] {
  return plan.routes
    .flatMap((route) => route.items.map((item) => ({ route, item })))
    .map((entry, index) => ({ ref: `i${index + 1}`, ...entry }))
}
