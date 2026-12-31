import { initialItemDraft } from '@/lib/check-in-draft'
import { type ItemTouches, type RouteTouches, startAgain } from '@/lib/check-in-touches'
import type { SessionItem, SessionRoute } from '@/lib/schemas/session-plan'

/**
 * A dose is plain JSON data, so its text with every object's keys in one order
 * is its value. A flag that is off, or an empty list, says the same as one that
 * is left out.
 */
function doseKey(item: SessionItem): string {
  return JSON.stringify(item.dose, (_key, value: unknown) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([, entry]) => entry !== false && !(Array.isArray(entry) && entry.length === 0))
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : value,
  )
}

/**
 * What a saved plan edit leaves of the route's changed check-in fields
 * (cybond-specs#2). An answer fits an exercise with the same id and the same
 * dose, whatever its name or cues. A swapped exercise has a new id, so an answer
 * never lands on another exercise. An exercise whose dose changed starts again
 * from its plan, with no result chosen, and a save names all its numbers, since
 * those stored are for the old dose; its note stays, since that is about the
 * person and not the numbers.
 */
export function afterPlanEdit(
  before: SessionRoute,
  after: SessionRoute,
  touches: RouteTouches,
): RouteTouches {
  const olds = new Map(before.items.map((item) => [item.id, item]))
  const next = after.items.flatMap((item): [string, ItemTouches][] => {
    const old = olds.get(item.id)
    if (old === undefined) return []
    const touched = touches[item.id] ?? {}
    return [
      [
        item.id,
        doseKey(old) === doseKey(item)
          ? touched
          : startAgain(initialItemDraft(item, undefined), touched),
      ],
    ]
  })
  return Object.fromEntries(next)
}
