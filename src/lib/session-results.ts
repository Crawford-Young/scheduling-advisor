import type {
  CheckInActual,
  CheckInResults,
  Dose,
  SessionPlan,
  SessionRoute,
} from '@/lib/schemas/session-plan'

// Whether a session check-in's results fit the session's plan, and what they do
// to its status. Pure: the session page's save (src/server/actions/check-ins.ts)
// and the phone app's (src/server/core/app-check-in.ts) hold one rule. Each
// answers a problem as the sentence the session page shows.

/** The route a check-in is on: the one it names, or the plan's only one. A string is the refusal. */
export function resolveRoute(
  plan: SessionPlan,
  routeId: string | undefined,
): SessionRoute | string {
  if (routeId === undefined) {
    return plan.routes.length > 1 ? 'Choose a route' : plan.routes[0]!
  }
  return plan.routes.find((r) => r.id === routeId) ?? 'Unknown route'
}

// Per-side doses record left then right, so each set or hold has two values.
const PER_SIDE_FACTOR = 2

/** Values a sets or hold actual must hold: one per set or hold, two when per side. */
function expectedValueCount(count: number, perSide: boolean | undefined): number {
  return perSide === true ? count * PER_SIDE_FACTOR : count
}

/**
 * A sets or hold actual must record exactly one value per planned set or hold,
 * two when per side. `perSide` is the dose's own flag, or — for a circuit
 * part — the part's flag OR its circuit's, since a per-side circuit runs every
 * part on each side.
 */
function countMismatch(
  name: string,
  dose: Dose,
  actual: CheckInActual,
  perSide: boolean | undefined = dose.perSide,
): string | null {
  let expected: number
  let actualCount: number
  if (dose.kind === 'sets' && actual.kind === 'sets') {
    expected = expectedValueCount(dose.sets, perSide)
    actualCount = actual.reps.length
  } else if (dose.kind === 'hold' && actual.kind === 'hold') {
    expected = expectedValueCount(dose.holds, perSide)
    actualCount = actual.holdSec.length
  } else {
    return null
  }
  return actualCount === expected ? null : `${name} needs ${expected} values`
}

function actualMismatch(name: string, dose: Dose, actual: CheckInActual): string | null {
  if (actual.kind !== dose.kind) return `${name} is measured as ${dose.kind}`
  if (actual.kind !== 'circuit' || dose.kind !== 'circuit') {
    return countMismatch(name, dose, actual)
  }
  for (const { partId, actual: partActual } of actual.parts ?? []) {
    const part = dose.parts.find((p) => p.id === partId)
    if (part === undefined) return `Unknown part: ${partId}`
    if (partActual.kind !== part.dose.kind) return `${part.name} is measured as ${part.dose.kind}`
    const partPerSide = part.dose.perSide === true || dose.perSide === true
    const count = countMismatch(part.name, part.dose, partActual, partPerSide)
    if (count !== null) return count
  }
  return null
}

/** Every result must name an item on the route, in that item's own measure. */
export function resultsMismatch(route: SessionRoute, results: CheckInResults): string | null {
  if (results.length === 0) return 'Nothing to check in'
  for (const result of results) {
    const item = route.items.find((i) => i.id === result.itemId)
    if (item === undefined) return `Unknown item: ${result.itemId}`
    if (result.actual !== undefined) {
      const mismatch = actualMismatch(item.name, item.dose, result.actual)
      if (mismatch !== null) return mismatch
    }
  }
  return null
}

/** The event's status after a check-in: `completed` once any item was done or partly done. */
export function sessionStatus(results: CheckInResults): 'completed' | 'pending' {
  return results.some((r) => r.status !== 'skipped') ? 'completed' : 'pending'
}
