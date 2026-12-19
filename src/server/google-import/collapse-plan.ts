// Google Calendar import (#377 PR 2b): the pure half of the collapse of
// duplicate imports already stored, from before "import once" (`readUidOwners`
// in sync.ts) held a meeting to one calendar. Given one person's links that
// share a uid key with a link in another calendar, it picks the keeper of each
// group and what becomes of the others, as data. No database access here, so
// every rule is unit-tested on plain values; `collapse.ts` reads and logs.
// docs/agents/google-import.md, "Collapsing stored duplicates".
import type { GoogleLinkKind, GoogleLinkState } from '@/lib/google-import'
import { uidKeyOf } from '@/server/google-import/plan'

/** One stored link as the collapse reads it, with what the person added to its row. */
export interface CollapseLink {
  /** The link row's own id. */
  readonly id: string
  readonly calendarId: string
  readonly kind: string
  readonly state: GoogleLinkState
  readonly eventId: string | null
  readonly seriesId: string | null
  readonly icalUid: string | null
  readonly recurringEventId: string | null
  readonly originalStartAt: Date | null
  /** Set when its calendar let the meeting go (#377): it owns nothing. */
  readonly releasedAt: Date | null
  /** When the link was written: the first imported is the default keeper. */
  readonly createdAt: Date
  /** Check-ins on its event, its series' rows, or a fallback master's child rows. */
  readonly checkIns: number
  /**
   * A field the import never writes was changed (completed, tracked, details,
   * ...) on its row, its series' rows or a fallback master's child (instance, override) rows,
   * or a goal of the person's ties to it (#377 ruling: one bit, never which goal or kind).
   * Never a title, time or `updated_at` change: system writers stamp rows too.
   */
  readonly edited: boolean
  /** Its event or series is fixed: never deleted or moved by the collapse. */
  readonly fixed: boolean
}

/**
 * What would become of a loser: `retire` hands a row with no data of the
 * person's to the sync's guarded delete path; `detach` keeps the row and
 * stops the sync writing it; `already-detached` is a loser the sync already
 * leaves alone (a no-op). A loser with data is never retired.
 */
export type LoserAction = 'retire' | 'detach' | 'already-detached'

export interface CollapseLoser {
  readonly link: CollapseLink
  readonly action: LoserAction
}

/** One meeting held in more than one calendar. */
export interface CollapseGroup {
  /** The keeper, or every link of a held group. */
  readonly keep: readonly CollapseLink[]
  readonly losers: readonly CollapseLoser[]
}

export interface CollapsePlan {
  readonly groups: readonly CollapseGroup[]
  /** Groups left whole because two or more of their links have check-ins. */
  readonly held: number
  /** The read hit its limit: the meeting it cut was left for a later run. */
  readonly truncated: boolean
}

/** Owning states: a suppressed link holds no row, so it is no duplicate. */
export const HOLDING_STATES = ['active', 'detached'] as const satisfies GoogleLinkState[]
/** A cancelled slot has no row of its own: it goes with its master. */
export const SLOT_ONLY_KIND = 'cancelled' satisfies GoogleLinkKind
/** Two links of one group with check-ins: keep all of them (owner ruling). */
const HELD_CHECK_INS = 2

/** The link's uid key when it takes part in a collapse, else null. */
export function collapseKey(link: CollapseLink): string | null {
  const holding: readonly GoogleLinkState[] = HOLDING_STATES
  if (link.releasedAt !== null || !holding.includes(link.state)) return null
  if (link.kind === SLOT_ONLY_KIND) return null
  return uidKeyOf(link)
}

/** Whether the person put something on the link's row that a retire could lose. */
export function hasUserData(link: CollapseLink): boolean {
  return link.checkIns > 0 || link.edited || link.fixed
}

/**
 * Whether the link holds a Cybond row: a target, and not a fallback master
 * (its rows are its children's own). A link that holds none is never the
 * keeper; a fallback master's child-row data still makes it a `detach` loser
 * and counts toward a held group.
 */
export function holdsRow(link: CollapseLink): boolean {
  return link.kind !== 'fallback' && (link.eventId !== null || link.seriesId !== null)
}

function hasCheckIns(link: CollapseLink): boolean {
  return link.checkIns > 0
}

function firstImported(a: CollapseLink, b: CollapseLink): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)
}

function loserAction(link: CollapseLink): LoserAction {
  if (link.state === 'detached') return 'already-detached'
  return hasUserData(link) ? 'detach' : 'retire'
}

function isActive(link: CollapseLink): boolean {
  return link.state === 'active'
}

/**
 * The keeper, among the links that hold a row, active ones first (director
 * ruling, 16:23Z, Q1: an active copy always wins over a detached one, which is
 * left as it is): (a child, Q2: children follow an active master) its copy in
 * the calendar its master's active keeper sits in, even over a copy with
 * check-ins elsewhere, which then becomes a `detach` loser; else the one with
 * check-ins, else the first imported with data, else the first imported. Null
 * when no link holds a row: nothing is planned for the group. Two links with
 * check-ins hold the group whole, a detached one or a fallback master's
 * included (its instance and override rows' check-ins), though a fallback
 * master can never be the keeper.
 */
function planGroup(
  members: readonly CollapseLink[],
  masterCalendar: string | undefined,
): CollapseGroup | null {
  const ordered = [...members].sort(firstImported)
  const holding = ordered.filter(holdsRow)
  if (holding.length === 0) return null
  if (ordered.filter(hasCheckIns).length >= HELD_CHECK_INS) return { keep: ordered, losers: [] }
  const active = holding.filter(isActive)
  const candidates = active.length > 0 ? active : holding
  const keeper =
    candidates.find((link) => link.calendarId === masterCalendar) ??
    candidates.find(hasCheckIns) ??
    candidates.find(hasUserData) ??
    candidates[0]!
  return {
    keep: [keeper],
    losers: ordered
      .filter((link) => link !== keeper)
      .map((link) => ({ link, action: loserAction(link) })),
  }
}

/**
 * The link's place in the read's order (`ical_uid`, then `original_start_at`):
 * every link of a meeting shares it, a child with no original start too,
 * whose uid key is null, so a cut on it drops the meeting it splits whole.
 */
function sortKeyOf(link: CollapseLink): string {
  return JSON.stringify([link.icalUid, link.originalStartAt?.toISOString() ?? null])
}

/** A child's master key: the iCalUID alone (`uidKeyOf` of a master). */
function masterKeyOf(link: CollapseLink): string | null {
  return uidKeyOf({ icalUid: link.icalUid, recurringEventId: null, originalStartAt: null })
}

/**
 * Plans the collapse of one person's links. A group is the links of one uid
 * key (`uidKeyOf`: a one-off or master by its iCalUID, an instance by its
 * iCalUID and original start) held in two or more calendars, leaving out
 * released and suppressed links, cancelled slots and links with no iCalUID;
 * a group where no link holds a row (`holdsRow`) is not planned.
 * `links` come sorted by iCalUID and original start; when there are more than
 * `limit` of them (the reader asks for one more than it plans), the last
 * meeting may be cut, so every link sharing the first unplanned link's sort
 * key (`sortKeyOf`, never its uid key, which a child with no original start
 * lacks) is left out and `truncated` is set.
 */
export function planCollapse(
  links: readonly CollapseLink[],
  limit = Number.POSITIVE_INFINITY,
): CollapsePlan {
  const truncated = links.length > limit
  const cut = truncated ? sortKeyOf(links[limit]!) : null
  const byKey = new Map<string, CollapseLink[]>()
  for (const link of truncated ? links.slice(0, limit) : links) {
    const key = collapseKey(link)
    if (key === null || sortKeyOf(link) === cut) continue
    byKey.set(key, [...(byKey.get(key) ?? []), link])
  }
  const multi = [...byKey.values()].filter(
    (members) => new Set(members.map((link) => link.calendarId)).size > 1,
  )
  // Masters first: each child keeps its copy in the calendar its master keeps.
  const masterCalendars = new Map<string, string>()
  for (const members of multi) {
    if (members[0]!.recurringEventId !== null) continue
    const group = planGroup(members, undefined)
    // Q2 follows an active master only: a detached master keeper sets nothing.
    if (group?.keep.length === 1 && isActive(group.keep[0]!))
      masterCalendars.set(masterKeyOf(group.keep[0]!)!, group.keep[0]!.calendarId)
  }
  const groups = multi.flatMap((members) => {
    const child = members[0]!.recurringEventId !== null
    const group = planGroup(
      members,
      child ? masterCalendars.get(masterKeyOf(members[0]!)!) : undefined,
    )
    return group === null ? [] : [group]
  })
  return {
    groups,
    held: groups.filter((group) => group.losers.length === 0).length,
    truncated,
  }
}
