// The `edited` mark on a plan item: a person set it by hand, so progression
// leaves it alone (src/server/session-progression-plan.ts). And `ownPlan` on an
// exercise block: the session's plan was saved on it, apart from its series
// (src/server/core/edited-plans.ts). Only the server's writes set or drop
// either; one a caller sends counts for nothing. Pure and client-safe. Who marks
// and who drops: docs/agents/series-and-habits.md.
import { findExerciseBlock, MAX_DETAILS_CHARS, type DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SessionItem, SessionPlan } from '@/lib/schemas/session-plan'

/** The item without its mark. */
export function withoutMark(item: SessionItem): SessionItem {
  if (item.edited === undefined) return item
  const bare = { ...item }
  delete bare.edited
  return bare
}

/**
 * One text per content: keys sorted, and a flag that is off left out like one that
 * is missing (`perSide`, a shape's `emphasis`), since both say the same.
 */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, part: unknown) =>
    part !== null && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(
          Object.entries(part)
            .filter(([, field]) => field !== false)
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : part,
  )
}

/** Whether two parts of a plan say the same, whatever the order of their keys. */
export function sameContent(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)
}

/** The same item in every field but its mark. */
export function sameItem(a: SessionItem, b: SessionItem): boolean {
  return sameContent(withoutMark(a), withoutMark(b))
}

/** One text per plan, its items' marks left out; null is no plan. */
export function planContent(plan: SessionPlan | null): string {
  return canonical(
    plan && {
      ...plan,
      routes: plan.routes.map((route) => ({ ...route, items: route.items.map(withoutMark) })),
    },
  )
}

/** The same plan in every field but its items' marks; null is no plan. */
export function samePlan(a: SessionPlan | null, b: SessionPlan | null): boolean {
  return planContent(a) === planContent(b)
}

/** The list with every plan item put through `change`, which gets its route's id too. */
export function mapItems(
  details: readonly DetailBlock[],
  change: (item: SessionItem, routeId: string) => SessionItem,
): DetailBlock[] {
  return details.map((block) => {
    if (block.kind !== 'exercise') return block
    const routes = block.plan.routes.map((route) => ({
      ...route,
      items: route.items.map((item) => change(item, route.id)),
    }))
    return { ...block, plan: { ...block.plan, routes } }
  })
}

/** The item called `itemId` on the route called `routeId`. */
export function findItem(
  details: readonly DetailBlock[],
  routeId: string,
  itemId: string,
): SessionItem | undefined {
  const routes = findExerciseBlock(details)?.plan.routes
  return routes?.find(({ id }) => id === routeId)?.items.find(({ id }) => id === itemId)
}

/**
 * The list with its exercise block saying `ownPlan`, or not saying it. A list
 * that saying it would take over the size cap goes as it was, without.
 */
export function withOwnPlanFlag(
  details: readonly DetailBlock[],
  ownPlan: true | undefined,
): DetailBlock[] {
  const list = details.map((block) => {
    if (block.kind !== 'exercise') return block
    const bare = { ...block }
    delete bare.ownPlan
    return ownPlan ? { ...bare, ownPlan } : bare
  })
  return ownPlan && JSON.stringify(list).length > MAX_DETAILS_CHARS
    ? withOwnPlanFlag(list, undefined)
    : list
}

/** The list with no item marked and no plan its own: for whatever no person set by hand. */
export function dropMarks(details: readonly DetailBlock[]): DetailBlock[] {
  return withOwnPlanFlag(mapItems(details, withoutMark), undefined)
}

/**
 * The list a person sent, with every item that is new or differs from `stored`
 * marked; an unchanged one keeps the mark it had. `from` is the list the person
 * started from, when the stored one has moved since: what differs from it is their
 * change too, even where the stored item already says the same. A list the marks
 * would take over the size cap goes without them: past it the whole list reads
 * back empty. `ownPlan` stays as `stored` holds it.
 */
export function markEdited(
  sent: readonly DetailBlock[],
  stored: readonly DetailBlock[],
  from: readonly DetailBlock[] = stored,
): DetailBlock[] {
  const differsFrom = (before: SessionItem | undefined, item: SessionItem): boolean =>
    before === undefined || !sameItem(before, item)
  const marked = mapItems(sent, (item, routeId) => {
    const bare = withoutMark(item)
    const before = findItem(stored, routeId, item.id)
    const isMarked =
      before?.edited === true ||
      differsFrom(before, item) ||
      differsFrom(findItem(from, routeId, item.id), item)
    return isMarked ? { ...bare, edited: true } : bare
  })
  const fits = JSON.stringify(marked).length <= MAX_DETAILS_CHARS
  return withOwnPlanFlag(fits ? marked : dropMarks(sent), findExerciseBlock(stored)?.ownPlan)
}
