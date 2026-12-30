// A form sends its whole list of detail blocks. These work out which of them
// the person did something to, and put that over the list stored now. Pure and
// client-safe.
import { sameDetails } from '@/lib/detail-blocks-draft'
import { detailBlocksSchema, type DetailBlock, type DetailsBase } from '@/lib/schemas/detail-blocks'

/** What the person did to the list a form `opened` with, to leave it as `typed`. */
export function detailsBase(
  typed: readonly DetailBlock[],
  opened: readonly DetailBlock[],
): DetailsBase {
  const before = new Map(opened.map((block) => [block.id, block]))
  return {
    opened: opened.map(({ id }) => id),
    edited: typed
      .filter((block) => {
        const was = before.get(block.id)
        return was !== undefined && !sameContent(block, was)
      })
      .map(({ id }) => id),
  }
}

// Shared apart: it has its own record (`sharedChanges`).
function sameContent(a: DetailBlock, b: DetailBlock): boolean {
  return sameDetails([{ ...a, shared: false }], [{ ...b, shared: false }])
}

/**
 * The list to store for a form's `sent` one, over the list `stored` now. A block
 * the person added or edited is as sent, one they removed stays removed, and
 * every other is as stored: gone once removed elsewhere, and one added
 * elsewhere follows the sent ones. A block edited here and removed elsewhere
 * comes back, shared only if the person switched that on in this form. Null when
 * the two together are over a list's limits.
 */
export function mergeDetails(
  sent: readonly DetailBlock[],
  stored: readonly DetailBlock[],
  base: DetailsBase,
  sharedChanged: readonly string[] = [],
): DetailBlock[] | null {
  const opened = new Set(base.opened)
  const edited = new Set(base.edited)
  const switched = new Set(sharedChanged)
  const now = new Map(stored.map((block) => [block.id, block]))
  const typed = sent.flatMap((block): DetailBlock[] => {
    if (!opened.has(block.id)) return [block]
    const held = now.get(block.id)
    if (edited.has(block.id)) {
      if (held !== undefined) return [block]
      return [{ ...block, shared: switched.has(block.id) && block.shared }]
    }
    if (held === undefined) return []
    return [switched.has(block.id) ? { ...held, shared: block.shared } : held]
  })
  const listed = new Set(sent.map(({ id }) => id))
  const added = stored.filter(({ id }) => !listed.has(id) && !opened.has(id))
  const merged = detailBlocksSchema.safeParse([...typed, ...added])
  return merged.success ? merged.data : null
}

/** A list as a series-wide save stores it, and the blocks whose sent Shared stands. */
export interface SeriesDetailsMerge {
  readonly details: DetailBlock[]
  readonly sharedChanged: string[]
  /** The series' own blocks the form never showed, for the series row alone. */
  readonly seriesOnly?: DetailBlock[]
}

/** `extras`, while they fit in one list with `list`, or none of them. */
export function keptBeside(
  list: readonly DetailBlock[],
  extras: readonly DetailBlock[],
): DetailBlock[] {
  return detailBlocksSchema.safeParse([...list, ...extras]).success ? [...extras] : []
}

/**
 * `mergeDetails` for a save that writes every session: over the edited session's
 * list, plus the series' own blocks the form showed that only that session has
 * lost. A block the form never showed reaches the other sessions private unless
 * the series has it shared. One that only the series has stays there
 * (`seriesOnly`); an exercise block is the plan, which the write keeps by its
 * own rule.
 */
export function mergeSeriesDetails(
  sent: readonly DetailBlock[],
  session: readonly DetailBlock[],
  series: readonly DetailBlock[],
  base: DetailsBase,
  sharedChanged: readonly string[] = [],
): SeriesDetailsMerge | null {
  const onSession = new Set(session.map(({ id }) => id))
  const shown = series.filter(({ id }) => base.opened.includes(id) && !onSession.has(id))
  const merged = mergeDetails(sent, [...session, ...shown], base, sharedChanged)
  if (merged === null) return null
  const listed = new Set(sent.map(({ id }) => id))
  const open = new Set(series.filter(({ shared }) => shared).map(({ id }) => id))
  const unseen = new Set(
    merged.filter(({ id }) => !listed.has(id) && !open.has(id)).map(({ id }) => id),
  )
  const known = new Set([...base.opened, ...listed, ...merged.map(({ id }) => id)])
  const seriesOnly = keptBeside(
    merged,
    series.filter(({ id, kind }) => kind !== 'exercise' && !known.has(id)),
  )
  return {
    details: merged.map((block) => (unseen.has(block.id) ? { ...block, shared: false } : block)),
    sharedChanged: [...sharedChanged, ...unseen],
    ...(seriesOnly.length === 0 ? {} : { seriesOnly }),
  }
}
