import { initialItemDraft, type ItemDraft } from '@/lib/check-in-draft'
import type { SessionItem, SessionRoute } from '@/lib/schemas/session-plan'

/** Edited check-in drafts of one route, by item id. */
export type RouteEdits = Readonly<Record<string, ItemDraft>>

interface AfterPlanEdit {
  /** The drafts of exercises that kept their dose, and a fresh one for each whose dose changed. */
  readonly edits: RouteEdits
  /** True when a check-in saved before the plan edit is still what the form holds. */
  readonly keepsCheckIn: boolean
}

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
 * What a saved plan edit leaves of the route's check-in (cybond-specs#2). A
 * result fits an exercise with the same id and the same dose, whatever its name
 * or cues. A swapped exercise has a new id, so a result never lands on another
 * exercise. An exercise whose dose changed starts again from its plan, with no
 * result chosen; its note stays, since that is about the person and not the
 * numbers. `shown` is what the form holds for an exercise of `before`.
 */
export function afterPlanEdit(
  before: SessionRoute,
  after: SessionRoute,
  edits: RouteEdits,
  shown: (item: SessionItem) => ItemDraft,
): AfterPlanEdit {
  const olds = new Map(before.items.map((item) => [item.id, item]))
  const fits = (item: SessionItem): boolean => {
    const old = olds.get(item.id)
    return old !== undefined && doseKey(old) === doseKey(item)
  }
  const next = after.items.flatMap((item): [string, ItemDraft][] => {
    const old = olds.get(item.id)
    if (old === undefined) return []
    if (!fits(item)) {
      return [[item.id, { ...initialItemDraft(item, undefined), note: shown(old).note }]]
    }
    const draft = edits[item.id]
    return draft === undefined ? [] : [[item.id, draft]]
  })
  return {
    edits: Object.fromEntries(next),
    keepsCheckIn: before.items.length === after.items.length && after.items.every(fits),
  }
}
