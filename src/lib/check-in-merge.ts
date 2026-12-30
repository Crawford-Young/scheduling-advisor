import { z } from 'zod'
import { actualValues, toActual } from '@/lib/check-in-draft'
import {
  type CheckInActual,
  checkInResultSchema,
  type CheckInResult,
  type CheckInResults,
  type Dose,
  MAX_ITEMS_PER_ROUTE,
  MAX_SETS,
  type SessionItem,
  type SessionRoute,
} from '@/lib/schemas/session-plan'
import { resultsMismatch } from '@/lib/session-results'

// How the session check-in saves: the page sends its results and names, per
// item, the fields changed on it; the server takes those from the page and
// keeps what is stored for the rest. Pure and client-safe.

const VALUE_PREFIX = 'value'
/** The answer, the weight, the note, and a value for each side of each set. */
const MAX_FIELDS = 3 + MAX_SETS * 2

const checkInItemChangeSchema = z.strictObject({
  itemId: checkInResultSchema.shape.itemId,
  /** `status`, `weight`, `note`, or `value0`, `value1`, … in the order of the item's fields. */
  fields: z
    .array(z.string().regex(/^(?:status|weight|note|value\d{1,2})$/))
    .max(MAX_FIELDS)
    .readonly(),
})
export type CheckInItemChange = z.infer<typeof checkInItemChangeSchema>

export const checkInChangesSchema = z
  .array(checkInItemChangeSchema)
  .max(MAX_ITEMS_PER_ROUTE)
  .refine(
    (changed) => new Set(changed.map((c) => c.itemId)).size === changed.length,
    'Each item may appear at most once',
  )

/** The name of an item's number field, by its place among them. */
export function valueField(index: number): string {
  return `${VALUE_PREFIX}${index}`
}

/** Every field of every result, for a save that is the person's whole answer. */
export function everyChange(results: CheckInResults): readonly CheckInItemChange[] {
  return results.map(({ itemId, actual }) => ({
    itemId,
    fields: [
      'status',
      'weight',
      'note',
      ...(actual === undefined ? [] : actualValues(actual).map((_, i) => valueField(i))),
    ],
  }))
}

function weightOf(actual: CheckInActual): string | undefined {
  return 'weight' in actual ? actual.weight : undefined
}

function mergeActual(
  dose: Dose,
  sent: CheckInActual,
  stored: CheckInActual,
  named: ReadonlySet<string>,
): CheckInActual {
  const values = actualValues(stored)
  const numbers = actualValues(sent).map((value, i) =>
    named.has(valueField(i)) ? value : values[i]!,
  )
  return toActual(dose, numbers, weightOf(named.has('weight') ? sent : stored) ?? '')
}

/** One item of the route, stored and sent: the named fields as sent, the others as stored. */
function mergeItem(
  item: SessionItem,
  sent: CheckInResult,
  stored: CheckInResult,
  named: ReadonlySet<string>,
): CheckInResult {
  const fits = (result: CheckInResult): boolean =>
    resultsMismatch({ id: '', name: '', items: [item] }, [result]) === null
  // A skipped item holds no numbers: one changed on a stored one brings the sent
  // answer along, and one named on a sent one says nothing.
  const numbersNamed =
    sent.status !== 'skipped' && [...named].some((field) => field !== 'status' && field !== 'note')
  const takesStatus = named.has('status') || (stored.status === 'skipped' && numbersNamed)
  const { status } = takesStatus ? sent : stored
  const { note } = named.has('note') ? sent : stored
  const answer = { itemId: item.id, status, ...(note !== undefined && { note }) }
  if (status === 'skipped') return answer

  const theirs = stored.actual
  if (sent.actual === undefined) {
    // Numbers named and not sent were taken away.
    if (numbersNamed) return answer
    const kept = { ...answer, ...(theirs !== undefined && { actual: theirs }) }
    return fits(kept) ? kept : answer
  }
  const comparable =
    theirs?.kind === sent.actual.kind &&
    actualValues(theirs).length === actualValues(sent.actual).length
  if (!comparable) return { ...answer, actual: sent.actual }

  const actual = mergeActual(item.dose, sent.actual, theirs, named)
  const partsOf = (from: CheckInActual) => (from.kind === 'circuit' ? from.parts : undefined)
  const parts = partsOf(sent.actual) ?? partsOf(theirs)
  if (actual.kind === 'circuit' && parts !== undefined) {
    const detailed = { ...answer, actual: { ...actual, parts } }
    if (fits(detailed)) return detailed
  }
  return { ...answer, actual }
}

/**
 * `sent` saved over `stored`, one result per item of the route in the plan's
 * order. Only the fields `changed` names are taken from `sent`; an item with
 * nothing stored is taken whole. `sent` already fits the route; anything stored
 * that no longer does is left out.
 */
export function mergeCheckInResults(
  route: SessionRoute,
  sent: CheckInResults,
  stored: CheckInResults,
  changed: readonly CheckInItemChange[],
): CheckInResults {
  const named = new Map(changed.map(({ itemId, fields }) => [itemId, new Set(fields)]))
  return route.items.flatMap((item): CheckInResult[] => {
    const mine = sent.find((result) => result.itemId === item.id)
    const theirs = stored.find((result) => result.itemId === item.id)
    if (mine !== undefined && theirs !== undefined) {
      return [mergeItem(item, mine, theirs, named.get(item.id) ?? new Set())]
    }
    if (mine !== undefined) return [mine]
    return theirs !== undefined && resultsMismatch(route, [theirs]) === null ? [theirs] : []
  })
}
