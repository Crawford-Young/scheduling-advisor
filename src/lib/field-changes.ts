// How a form saves only what the person changed.
// A save names only the fields changed on the page, and a field left alone
// then shows what is stored. Pure helpers over flat records of fields.

/** Values are plain data, so equal content is an equal value. */
function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** The fields of `to` whose value differs from `from`. */
export function changedValues<T extends object>(from: T, to: T): Partial<T> {
  const changed: Partial<T> = {}
  for (const key of Object.keys(to) as (keyof T)[]) {
    if (!sameValue(from[key], to[key])) changed[key] = to[key]
  }
  return changed
}

/**
 * `current` after a save of `sent` answered with `stored`: a field unchanged
 * since it was sent takes its stored value, one edited meanwhile keeps the edit.
 */
export function settleFields<T extends object>(current: T, sent: T, stored: Partial<T>): T {
  const settled: T = { ...current }
  for (const key of Object.keys(stored) as (keyof T)[]) {
    if (sameValue(current[key], sent[key])) settled[key] = stored[key] as T[keyof T]
  }
  return settled
}
