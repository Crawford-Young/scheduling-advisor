import type { ItemDraft } from '@/lib/check-in-draft'
import { valueField } from '@/lib/check-in-merge'

// What the person changed on the session check-in and has not had saved, laid
// over the check-in as the page last read it (`stored`). Pure and client-safe.

/** One changed field. */
export interface Touch {
  /** The field's text or answer; null is no answer chosen yet. */
  readonly value: string | null
  /** The item started again from a changed plan, so a save names the field whatever is stored. */
  readonly fresh: boolean
}

/** One item's changed fields, by the names a save gives them. */
export type ItemTouches = Readonly<Record<string, Touch>>
/** One route's, by item id. */
export type RouteTouches = Readonly<Record<string, ItemTouches>>

/** Each number is a field of its own, so two people's sets can both stay. */
function fieldsOf({ status, values, weight, note }: ItemDraft): Record<string, string | null> {
  return {
    status,
    weight,
    note,
    ...Object.fromEntries(values.map((value, i) => [valueField(i), value])),
  }
}

/** True when both save alike: spaces around a text say nothing, and 2.50 is 2.5. */
function sameValue(field: string, a: string | null, b: string | null | undefined): boolean {
  const [x, y] = [a?.trim(), b?.trim()]
  if (x === y) return true
  return Boolean(field.startsWith('value') && x && y) && Number(x) === Number(y)
}

/** A skipped item holds no numbers and no weight. */
function heldBySkip(field: string): boolean {
  return field === 'status' || field === 'note'
}

function filterTouches(
  touches: ItemTouches,
  keep: (field: string, touch: Touch) => boolean,
): ItemTouches {
  return Object.fromEntries(Object.entries(touches).filter(([field, touch]) => keep(field, touch)))
}

/** The item as the page shows it: each changed field over what is stored. */
export function withTouches(stored: ItemDraft, touches: ItemTouches): ItemDraft {
  return {
    status:
      touches.status === undefined
        ? stored.status
        : // `status` only ever takes its value from a draft's own status.
          (touches.status.value as ItemDraft['status']),
    values: stored.values.map((value, i) => touches[valueField(i)]?.value ?? value),
    weight: touches.weight?.value ?? stored.weight,
    note: touches.note?.value ?? stored.note,
  }
}

/**
 * An item that starts again from a changed plan: a save names every field of
 * `draft`. Its note is about the person and not the numbers, so that stays.
 */
export function startAgain(draft: ItemDraft, touches: ItemTouches): ItemTouches {
  const fresh = Object.entries(fieldsOf(draft))
    .filter(([field]) => field !== 'note')
    .map(([field, value]): [string, Touch] => [field, { value, fresh: true }])
  return { ...Object.fromEntries(fresh), ...filterTouches(touches, (field) => field === 'note') }
}

/**
 * The changed fields once the item is edited to `draft`. Taking a stored Skipped
 * back up drops the numbers typed meanwhile, since the item holds none.
 */
export function touchItem(stored: ItemDraft, touches: ItemTouches, draft: ItemDraft): ItemTouches {
  const before = fieldsOf(withTouches(stored, touches))
  const edited = Object.entries(fieldsOf(draft)).filter(([field, value]) => value !== before[field])
  const next: ItemTouches = {
    ...touches,
    ...Object.fromEntries(
      edited.map(([field, value]) => [field, { value, fresh: touches[field]?.fresh ?? false }]),
    ),
  }
  const backToSkipped =
    draft.status === 'skipped' && before.status !== 'skipped' && stored.status === 'skipped'
  return backToSkipped ? filterTouches(next, heldBySkip) : next
}

/** The names of the fields a save sends as changed. Numbers under a skip are not sent. */
export function changedFields(stored: ItemDraft, touches: ItemTouches): readonly string[] {
  const { status } = withTouches(stored, touches)
  return Object.entries(fieldsOf(stored)).flatMap(([field, value]) => {
    const touch = touches[field]
    if (touch === undefined || (status === 'skipped' && !heldBySkip(field))) return []
    return touch.fresh || !sameValue(field, touch.value, value) ? [field] : []
  })
}

/**
 * The changes left once the item is known to be stored as `stored`: one that says
 * the same is done, and so is one a save of `sent` named, unless it was changed
 * since. An item that started again from a changed plan keeps every field until
 * they are sent.
 */
export function settleItem(
  stored: ItemDraft,
  touches: ItemTouches,
  sent: ItemTouches = {},
  named: readonly string[] = [],
): ItemTouches {
  const now = fieldsOf(stored)
  const settled = Object.entries(touches).flatMap(([field, touch]): [string, Touch][] => {
    const before = sent[field]
    if (touch.fresh && touch !== before) return [[field, touch]]
    const saved = named.includes(field) && sameValue(field, touch.value, before?.value)
    return saved || sameValue(field, touch.value, now[field])
      ? []
      : [[field, { value: touch.value, fresh: false }]]
  })
  return Object.fromEntries(settled)
}
