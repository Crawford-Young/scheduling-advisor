import type { ItemDraft } from '@/lib/check-in-draft'
import type { SessionItem, SessionRoute } from '@/lib/schemas/session-plan'

/**
 * Edited check-in drafts of one route, by item id. Null starts the item from
 * its plan: the stored check-in's result answered a dose it no longer has.
 */
export type RouteEdits = Readonly<Record<string, ItemDraft | null>>

interface AfterPlanEdit {
  /** The drafts of exercises that kept their dose, and null for each whose dose changed. */
  readonly edits: RouteEdits
  /** True when a check-in saved before the plan edit is still what the form holds. */
  readonly keepsCheckIn: boolean
}

/** A dose is plain JSON data, so its text with every object's keys in one order is its value. */
function doseKey(item: SessionItem): string {
  return JSON.stringify(item.dose, (_key, value: unknown) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  )
}

/**
 * What a saved plan edit leaves of the route's check-in (cybond-specs#2). A
 * result fits an exercise with the same id and the same dose, whatever its name
 * or cues. A swapped exercise has a new id, so a result never lands on another
 * exercise.
 */
export function afterPlanEdit(
  before: SessionRoute,
  after: SessionRoute,
  edits: RouteEdits,
): AfterPlanEdit {
  const doses = new Map(before.items.map((item) => [item.id, doseKey(item)]))
  const fits = (item: SessionItem): boolean => doses.get(item.id) === doseKey(item)
  const next = after.items.flatMap((item): [string, ItemDraft | null][] => {
    if (!doses.has(item.id)) return []
    if (!fits(item)) return [[item.id, null]]
    const draft = edits[item.id]
    return draft === undefined ? [] : [[item.id, draft]]
  })
  return {
    edits: Object.fromEntries(next),
    keepsCheckIn: before.items.length === after.items.length && after.items.every(fits),
  }
}
