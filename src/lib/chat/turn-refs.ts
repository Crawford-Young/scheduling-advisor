/**
 * Short refs for the ids Cy reads in one turn (cybond-specs#52): `e1`, `e2`, …
 * for events and `s1`, `s2`, … for series, in the order the turn first shows
 * them. A ref is a few bytes where an id is 36, on every context line and tool
 * result. Pure, with no database and no auth: the chat route builds one table
 * per request and hands the same one to the context block and the tools, so a
 * ref resolves only to an id the server itself showed this caller this turn.
 */

/** One kind's refs: a ref per id, given in the order the ids are shown. */
export interface RefTable {
  /** The id's ref, numbered the first time the id is shown and kept after. */
  refFor(id: string): string
  /** The id behind a ref this table gave, matched exactly; undefined for any other text. */
  idFor(ref: string): string | undefined
}

/** One request's refs. Never stored, never sent to the browser, never shared between requests. */
export interface TurnRefs {
  readonly events: RefTable
  readonly series: RefTable
}

export const EVENT_REF_PREFIX = 'e'
export const SERIES_REF_PREFIX = 's'

/**
 * The tool error for an event ref this turn's table never gave: a raw id, a
 * series ref or a ref from another turn included. It echoes nothing the model
 * sent, and nothing is read or written.
 */
export const UNKNOWN_EVENT_REF =
  'Unknown event ref: name the event by the ref (e.g. e3) its context line or a tool result gave it this turn'

function createRefTable(prefix: string): RefTable {
  const refs = new Map<string, string>()
  const ids = new Map<string, string>()
  return {
    refFor(id) {
      const known = refs.get(id)
      if (known !== undefined) return known
      const ref = `${prefix}${refs.size + 1}`
      refs.set(id, ref)
      ids.set(ref, id)
      return ref
    },
    idFor: (ref) => ids.get(ref),
  }
}

export function createTurnRefs(): TurnRefs {
  return {
    events: createRefTable(EVENT_REF_PREFIX),
    series: createRefTable(SERIES_REF_PREFIX),
  }
}
