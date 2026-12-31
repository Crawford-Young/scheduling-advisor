import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import {
  DEFAULT_TIME_ZONE,
  generateSeriesSeeds,
  MINUTES_PER_HOUR,
  zonedWallClock,
  type GenerationSeries,
} from '@/lib/series-generation'
import type { SlotRule } from '@/lib/series-slots'
import { isStricter, stricterOf, type SharedParts } from '@/lib/sharing-strictness'

// The sharing a person chose for one session of a series (cybond-specs#64),
// kept by the session's original start so a new rule can still find it. Pure:
// no database and no auth.

const MS_PER_DAY = 86_400_000
/** How far from a choice's date a weekday that moved is looked for. */
const TIE_DAYS = 6
/** How far around an original start its sessions can lie: the tie's days and two for the zones. */
const REACH_MS = (TIE_DAYS + 2) * MS_PER_DAY
/** The same for a monthly or yearly rule: a leap year and a day. */
const LONG_REACH_MS = 367 * MS_PER_DAY

/** What a session shares, part by part. Stored as JSON, so the blocks are a list. */
export interface SharingLevel {
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly sharedBlockIds: readonly string[]
}

/**
 * A session a choice holds besides the one at its original start. Without
 * `moved`, a neighbour: when no session was left on the original's date, the
 * ones one to six days either side (monthly or yearly, the nearest on each
 * side). With it, the chosen session itself, where it last stood.
 */
export interface HeldDate {
  /** The held session's start, an ISO instant. */
  readonly startAt: string
  /** The series' zone at the time, which its date is read in. */
  readonly timeZone: string
  /**
   * What the session shares without any choice; null while it has no row, so its series' own.
   * With `moved`, what it shares held to the choice: only for a reader that takes it for a neighbour.
   */
  readonly base: SharingLevel | null
  /** Set where the chosen session itself last stood: it counts as that session, never as a neighbour. */
  readonly moved?: true
}

/** The parts a choice made stricter; null, false or empty for one it did not. */
export interface ChosenParts {
  readonly visibility: Exclude<Visibility, 'public'> | null
  readonly locationHidden: boolean
  readonly descriptionHidden: boolean
  readonly hiddenBlockIds: readonly string[]
}

const NOTHING_CHOSEN: ChosenParts = {
  visibility: null,
  locationHidden: false,
  descriptionHidden: false,
  hiddenBlockIds: [],
}

/** A `session_sharing_choices` row, without its owner, series and stamps. */
export interface SessionSharingChoice extends ChosenParts {
  readonly id: string
  readonly originalStartAt: Date
  readonly timeZone: string
  readonly seriesSlot: number
  readonly onRule: boolean
  readonly heldDates: readonly HeldDate[]
}

/** The rule fields of a series. Its start, end, mark and skipped dates are never read here. */
export interface SharingRule extends SlotRule {
  readonly dayOfMonth: number | null
  readonly nthOrdinal: number | null
  readonly nthWeekday: number | null
  readonly month: number | null
  readonly timeZone: string | null
}

/** Where a stored row of the series was first placed (`originalSlot`), not where it stands. */
export interface OriginalPlace {
  readonly originalStartAt: Date
  readonly seriesSlot: number
}

/** A stored row of the series and what it shares now. */
export interface StoredSession extends OriginalPlace {
  readonly level: SharingLevel
}

/** A row about to be written. A part it does not name is not shared. */
export interface PlannedSession {
  readonly startAt?: Date | null
  readonly visibility?: Visibility
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  readonly details?: readonly DetailBlock[]
  /** Whether the person set its sharing (`events.sharing_by_hand`). */
  readonly sharingByHand?: boolean | null
}

/** One session a choice holds, and every way it does. */
export interface HeldSession {
  readonly startAt: Date
  readonly seriesSlot: number
  /** On the instant or the date of the choice's own original start. */
  readonly original: boolean
  /** Near it, with no session of the rule on its date. */
  readonly neighbour: boolean
  /** On the instant or the date of these `heldDates`, neighbours all. */
  readonly entries: readonly HeldDate[]
  /** The same for the `moved` ones. */
  readonly trail: readonly HeldDate[]
}

interface Session {
  readonly at: number
  readonly slot: number
  /** False for a stored row's place the rule has no session at. */
  readonly onRule: boolean
}

/** The start sessions are looked for from: a choice's own or a held date's. */
interface Anchor {
  readonly at: number
  readonly timeZone: string
  readonly slot: number
}

/** Where an instant falls on a zone's clock: the day as a count, so two can be subtracted. */
interface LocalTime {
  readonly day: number
  readonly minutes: number
}

type ReadClock = (timeZone: string, at: number) => LocalTime

function localTime(timeZone: string, at: number): LocalTime {
  const { year, month, day, hour, minute } = zonedWallClock(timeZone, new Date(at))
  return {
    day: Date.UTC(year, month, day) / MS_PER_DAY,
    minutes: hour * MINUTES_PER_HOUR + minute,
  }
}

/** Reads local times, each once. */
function clockReader(): ReadClock {
  const read = new Map<string, LocalTime>()
  return (timeZone, at) => {
    const key = `${timeZone}/${at}`
    const known = read.get(key)
    if (known !== undefined) return known
    const time = localTime(timeZone, at)
    read.set(key, time)
    return time
  }
}

/** Every session the rule places from `from` until `to`, whatever its start, end and skips. */
function ruleSessions(rule: SharingRule, from: number, to: number): Session[] {
  const series: GenerationSeries = {
    title: rule.title,
    freq: rule.freq,
    weekdays: rule.weekdays,
    dayOfMonth: rule.dayOfMonth,
    nthOrdinal: rule.nthOrdinal,
    nthWeekday: rule.nthWeekday,
    month: rule.month,
    startMinutes: rule.startMinutes,
    durationMin: rule.durationMin,
    timeZone: rule.timeZone,
    slots: rule.slots,
    dayVariants: rule.dayVariants,
    until: null,
    generatedThrough: null,
    description: null,
    location: null,
    color: null,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null,
    fixed: false,
    remindMinutesBefore: null,
    details: [],
  }
  return generateSeriesSeeds({
    series,
    window: { from: new Date(from), to: new Date(to) },
  }).map(({ startAt, seriesSlot }) => ({ at: startAt.getTime(), slot: seriesSlot, onRule: true }))
}

function repeatsByMonth({ freq }: SharingRule): boolean {
  return freq === 'monthly' || freq === 'yearly'
}

/**
 * The sessions an anchor finds among `sessions`: the one at its instant, else
 * those on its date, else its neighbours. Only its own time of the day counts
 * (every time when the rule has that one no more), and one at its clock time.
 */
function finder(rule: SharingRule, sessions: readonly Session[], read: ReadClock) {
  const zone = rule.timeZone ?? DEFAULT_TIME_ZONE
  const reach = repeatsByMonth(rule) ? LONG_REACH_MS : REACH_MS

  const candidates = (anchor: Anchor): readonly Session[] => {
    const near = sessions.filter(({ at }) => Math.abs(at - anchor.at) <= reach)
    const kept = near.some(({ slot, onRule }) => onRule && slot === anchor.slot)
    const clocks = [anchor.timeZone, zone].map((one) => read(one, anchor.at).minutes)
    return near.filter(
      ({ at, slot }) => !kept || slot === anchor.slot || clocks.includes(read(zone, at).minutes),
    )
  }
  /** The days from the anchor to a session: in the old zone, in the new, and by calendar date. */
  const daysApart = (anchor: Anchor, { at }: Session): readonly number[] => {
    const day = read(zone, at).day
    const label = read(anchor.timeZone, anchor.at).day
    return [read(anchor.timeZone, at).day - label, day - read(zone, anchor.at).day, day - label]
  }

  return {
    onDate(anchor: Anchor): readonly Session[] {
      const same = sessions.filter(({ at }) => at === anchor.at)
      if (same.length > 0) return same
      return candidates(anchor).filter((session) => daysApart(anchor, session).includes(0))
    },
    around(anchor: Anchor): readonly Session[] {
      const all = candidates(anchor)
      if (!repeatsByMonth(rule)) {
        return all.filter((session) =>
          daysApart(anchor, session).some((days) => Math.abs(days) <= TIE_DAYS),
        )
      }
      const before = all.findLast(({ at }) => at < anchor.at)
      const after = all.find(({ at }) => at > anchor.at)
      const nearest = [before, after].map((one) => one && read(zone, one.at).day)
      return all.filter(({ at }) => nearest.includes(read(zone, at).day))
    },
  }
}

/** Whether a held date is a neighbour's, not where the chosen session itself last stood. */
export function isNeighbour({ moved }: HeldDate): boolean {
  return moved !== true
}

/** Whether a choice holds the session only by where its own session last stood. */
function onlyOnTrail({ original, neighbour, entries }: HeldSession): boolean {
  return !original && !neighbour && entries.length === 0
}

/**
 * Where the choice's own session stands under the new rule: each session found
 * from its original start or from where it last stood, with the level it has
 * there (`baseAt`) held to the choice. A place with no session on its date stays
 * until one is there again.
 */
function trailAfter(
  choice: SessionSharingChoice,
  held: readonly HeldSession[],
  timeZone: string,
  baseAt: (session: HeldSession) => SharingLevel | null,
): readonly HeldDate[] {
  const before = choice.heldDates.filter((entry) => !isNeighbour(entry))
  const lost = before.filter((entry) => !held.some(({ trail }) => trail.includes(entry)))
  const places = held
    .filter(({ original, trail }) => original || trail.length > 0)
    .filter(({ startAt }) => !isAt(startAt, choice.originalStartAt) || timeZone !== choice.timeZone)
    .map((session): HeldDate => {
      const at = session.startAt.toISOString()
      const same = before.find((entry) => entry.startAt === at && entry.timeZone === timeZone)
      const level = baseAt(session)
      const base = level && within(level, choice)
      if (same && (base === null || (same.base && sameLevel(same.base, base)))) return same
      return { startAt: at, timeZone, base, moved: true }
    })
  return [...new Set([...lost, ...places])]
}

/**
 * The sessions each choice holds under `rule`, by choice id and in time order:
 * its own, looked for from the original start and from where it last stood, and
 * its neighbours, worked out from the original start only. `stored` adds the
 * places of rows the rule may not have a session at; they are held by instant
 * and date, never as neighbours.
 */
export function mapChoices(
  rule: SharingRule,
  choices: readonly SessionSharingChoice[],
  stored: readonly OriginalPlace[] = [],
): ReadonlyMap<string, readonly HeldSession[]> {
  if (choices.length === 0) return new Map()
  const anchors = choices.map((choice) => ({
    own: anchorOf(choice, choice.originalStartAt, choice.timeZone),
    entries: choice.heldDates.map((entry) => ({
      entry,
      anchor: anchorOf(choice, new Date(entry.startAt), entry.timeZone),
    })),
  }))
  const times = anchors.flatMap(({ own, entries }) => [
    own.at,
    ...entries.map(({ anchor }) => anchor.at),
  ])
  const reach = repeatsByMonth(rule) ? LONG_REACH_MS : REACH_MS
  const placed = ruleSessions(rule, Math.min(...times) - reach, Math.max(...times) + reach)
  const placedAt = new Set(placed.map(({ at }) => at))
  const others = stored
    .map(({ originalStartAt, seriesSlot }) => ({
      at: originalStartAt.getTime(),
      slot: seriesSlot,
      onRule: false,
    }))
    .filter(({ at }) => !placedAt.has(at))
  const read = clockReader()
  const byRule = finder(rule, placed, read)
  const byPlace = others.length === 0 ? byRule : finder(rule, [...placed, ...others], read)

  return new Map(
    choices.map((choice, index) => {
      const { own, entries } = anchors[index]!
      const originals = byPlace.onDate(own)
      const tie = choice.onRule && byRule.onDate(own).length === 0
      const neighbours = tie ? byRule.around(own) : []
      const found = entries.map(({ entry, anchor }) => ({
        entry,
        sessions: byPlace.onDate(anchor),
      }))
      const all = [...originals, ...neighbours, ...found.flatMap(({ sessions }) => sessions)]
      const held = [...new Map(all.map((session) => [session.at, session])).values()]
        .sort((a, b) => a.at - b.at)
        .map((session) => {
          const by = found.flatMap((one) => (one.sessions.includes(session) ? [one.entry] : []))
          return {
            startAt: new Date(session.at),
            seriesSlot: session.slot,
            original: originals.includes(session),
            neighbour: neighbours.includes(session),
            entries: by.filter(isNeighbour),
            trail: by.filter((entry) => !isNeighbour(entry)),
          }
        })
      return [choice.id, held]
    }),
  )
}

export interface ApplyChoicesArgs<T extends PlannedSession> {
  readonly rule: SharingRule
  readonly choices: readonly SessionSharingChoice[]
  /** The rows this run writes, before any choice. */
  readonly rows: readonly T[]
  /** What a row shares without any choice, when that is not what it shares here. */
  readonly baseOf?: (row: T) => SharingLevel
  /** The series' rows this run keeps. */
  readonly stored?: readonly StoredSession[]
}

export interface AppliedChoices<T> {
  /** The rows, each held to every choice that maps to it; one that none does is the same object. */
  readonly rows: readonly T[]
  /** The new `heldDates` by choice id, for the choices whose dates changed only. */
  readonly heldDates: ReadonlyMap<string, readonly HeldDate[]>
  /**
   * The starts (epoch ms) any choice maps to, with a row or not, other than only
   * by where its session last stood.
   */
  readonly mapped: ReadonlySet<number>
}

/** Holds a run's new rows to the choices, and settles the dates each choice holds from now on. */
export function applyChoices<T extends PlannedSession>({
  rule,
  choices,
  rows,
  baseOf = levelOf,
  stored = [],
}: ApplyChoicesArgs<T>): AppliedChoices<T> {
  if (choices.length === 0) return { rows, heldDates: new Map(), mapped: new Set() }
  const sessions = mapChoices(rule, choices)
  const partsAt = new Map<number, ChosenParts>()
  const mapped = new Set<number>()
  for (const choice of choices) {
    for (const session of sessions.get(choice.id)!) {
      const at = session.startAt.getTime()
      partsAt.set(at, joinParts(partsAt.get(at) ?? NOTHING_CHOSEN, choice))
      if (!onlyOnTrail(session)) mapped.add(at)
    }
  }
  const writtenAt = new Map<number, SharingLevel>()
  for (const row of rows) {
    if (row.startAt) writtenAt.set(row.startAt.getTime(), baseOf(row))
  }
  const timeZone = rule.timeZone ?? DEFAULT_TIME_ZONE
  const dayAt = (at: Date): number => localTime(timeZone, at.getTime()).day
  /** The level a session has without a choice: its new row's, else its kept row's. */
  const baseAt = ({ startAt, seriesSlot }: HeldSession): SharingLevel | null => {
    const written = writtenAt.get(startAt.getTime())
    if (written !== undefined) return written
    const kept = stored.find(
      (row) =>
        row.originalStartAt.getTime() === startAt.getTime() ||
        (row.seriesSlot === seriesSlot && dayAt(row.originalStartAt) === dayAt(startAt)),
    )
    return kept?.level ?? null
  }

  const heldDates = new Map<string, readonly HeldDate[]>()
  for (const choice of choices) {
    const held = sessions.get(choice.id)!
    const before = choice.heldDates.filter(isNeighbour)
    const earlier = before.map((entry) => {
      const written = held.flatMap(({ startAt, entries }) =>
        entries.includes(entry) ? (writtenAt.get(startAt.getTime()) ?? []) : [],
      )
      if (written.length === 0) return entry
      const base = written.reduce(stricterLevel)
      return entry.base !== null && sameLevel(entry.base, base) ? entry : { ...entry, base }
    })
    const known = new Set(before.map(({ startAt }) => Date.parse(startAt)))
    const added = held
      .filter(({ startAt, neighbour }) => neighbour && !known.has(startAt.getTime()))
      .map((session) => ({
        startAt: session.startAt.toISOString(),
        timeZone,
        base: baseAt(session),
      }))
    const settled = [...earlier, ...added, ...trailAfter(choice, held, timeZone, baseAt)]
    if (
      settled.length !== choice.heldDates.length ||
      settled.some((entry) => !choice.heldDates.includes(entry))
    ) {
      heldDates.set(choice.id, settled)
    }
  }

  return {
    rows: rows.map((row) => {
      const parts = row.startAt && partsAt.get(row.startAt.getTime())
      return parts ? heldTo(row, parts) : row
    }),
    heldDates,
    mapped,
  }
}

export interface ContributionArgs {
  /** The stored rule the rows were made for. */
  readonly rule: SharingRule
  readonly choices: readonly SessionSharingChoice[]
  readonly rows: readonly StoredSession[]
  /** The stored series' own sharing. */
  readonly seriesLevel: SharingLevel
}

export interface Contribution {
  /** What the row counts as. */
  readonly level: SharingLevel
  /** The choices that hold the row as a neighbour by an entry. */
  readonly heldBy: readonly string[]
}

/**
 * How much each row counts, in order, when a rebuild works out its strictest
 * level: a part a choice made stricter on a neighbour counts as it would be
 * without that choice; any other part counts as it is.
 */
export function contributions({
  rule,
  choices,
  rows,
  seriesLevel,
}: ContributionArgs): readonly Contribution[] {
  const sessions = mapChoices(rule, choices, rows)
  return rows.map(({ originalStartAt, level }) => {
    const holders = choices.flatMap((choice) => {
      const session = sessionAt(sessions.get(choice.id)!, originalStartAt)
      if (session === undefined) return []
      const { original, entries, trail } = session
      return original || entries.length > 0 || trail.length > 0 ? [{ choice, entries }] : []
    })
    const byEntry = holders.filter(({ entries }) => entries.length > 0)
    if (byEntry.length === 0) return { level, heldBy: [] }
    const asked = holders.map(({ choice }) => choice).reduce(joinParts, NOTHING_CHOSEN)
    const without = holders
      .filter(({ entries }) => entries.length === 0)
      .reduce(
        (kept, { choice }) => within(kept, choice),
        byEntry
          .flatMap(({ entries }) => entries.map(({ base }) => base ?? seriesLevel))
          .reduce(stricterLevel, seriesLevel),
      )
    const explained = asked.visibility !== null && !isStricter(level.visibility, asked.visibility)
    return {
      level: {
        visibility: explained ? without.visibility : level.visibility,
        locationVisible: asked.locationHidden ? without.locationVisible : level.locationVisible,
        descriptionVisible: asked.descriptionHidden
          ? without.descriptionVisible
          : level.descriptionVisible,
        sharedBlockIds: [
          ...level.sharedBlockIds.filter((id) => !asked.hiddenBlockIds.includes(id)),
          ...asked.hiddenBlockIds.filter((id) => without.sharedBlockIds.includes(id)),
        ],
      },
      heldBy: byEntry.map(({ choice }) => choice.id),
    }
  })
}

/** The parts a save shares again; only a value that shares counts. */
export interface OpenedParts {
  readonly visibility?: Visibility
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  readonly sharedBlockIds?: readonly string[]
}

/** A stored row of the series as a save finds it. */
export interface LoosenedRow extends OriginalPlace {
  /** Where it stands now. */
  readonly startAt: Date
  /** From `originalSlot`. */
  readonly onRule: boolean
  /** Given for a row the save opens. */
  readonly opens?: OpenedParts
}

export interface LoosenChoicesArgs {
  readonly rule: SharingRule
  readonly choices: readonly SessionSharingChoice[]
  /** The rows the save opens and every other upcoming row of the series. */
  readonly rows: readonly LoosenedRow[]
  /** The series' own sharing. */
  readonly seriesLevel: SharingLevel
  /** How far the series has rows; its sessions after this are still to come. */
  readonly filledThrough: Date | null
  readonly now: Date
}

export type NewSharingChoice = Omit<SessionSharingChoice, 'id'>

/** What a save writes: the deletes go first, a new choice may take a deleted one's place. */
export interface ChoiceChanges {
  readonly updates: readonly SessionSharingChoice[]
  readonly inserts: readonly NewSharingChoice[]
  readonly deletes: readonly string[]
}

/** A choice to add on one row; `base` is null where the choice was made on the session itself. */
interface AddedChoice {
  readonly row: LoosenedRow
  readonly parts: ChosenParts
  readonly base: SharingLevel | null
}

/**
 * Takes the opened parts off every choice that holds an opened row. What the
 * choice still asks of its other sessions stays: on the choice while its own
 * original session is upcoming, else as a choice of its own on each upcoming
 * session it held. A session is upcoming with a row, or past the filled part.
 * One held only by where the choice's session last stood leaves the choice as it
 * is: opened, it takes that place off it.
 */
export function loosenChoices({
  rule,
  choices,
  rows,
  seriesLevel,
  filledThrough,
  now,
}: LoosenChoicesArgs): ChoiceChanges {
  const mapped = mapChoices(rule, choices, rows)
  const added = new Map<string, AddedChoice>()
  const loosened = choices.map((choice): SessionSharingChoice => {
    const sessions = mapped.get(choice.id)!
    const toCome = sessions
      .filter(
        ({ startAt }) =>
          filledThrough !== null &&
          startAt > filledThrough &&
          !rows.some((row) => isAt(row.originalStartAt, startAt)),
      )
      .map(({ startAt, seriesSlot }): LoosenedRow => ({
        startAt,
        originalStartAt: startAt,
        seriesSlot,
        onRule: true,
      }))
    const held = [...rows, ...toCome].flatMap((row) => {
      const session = sessionAt(sessions, row.originalStartAt)
      if (session === undefined || (row.opens === undefined && row.startAt <= now)) return []
      return [{ row, session, asks: openParts(choice, row.opens ?? {}) }]
    })
    if (held.every(({ asks }) => covers(asks, choice))) return choice
    const others = held.filter(({ session }) => !onlyOnTrail(session))
    const own = others.every(({ asks }) => covers(asks, choice))
      ? undefined
      : others.find(({ session }) => isAt(session.startAt, choice.originalStartAt))
    const parts = own
      ? own.asks
      : others.reduce<ChosenParts>((left, { row }) => openParts(left, row.opens ?? {}), choice)
    // The choice keeps all its parts for its own session, so it lets go of the others that opened.
    const heldDates = choice.heldDates.filter((entry) =>
      held.every(
        ({ session: { entries, trail }, asks }) =>
          ![...entries, ...trail].includes(entry) || covers(asks, parts),
      ),
    )
    for (const { row, session, asks } of held) {
      if (row === own?.row || asksNothing(asks)) continue
      const moved = onlyOnTrail(session)
      const entries = moved ? session.trail : session.entries
      const stays =
        (own === undefined && !moved) || entries.some((entry) => heldDates.includes(entry))
      if (stays && covers(parts, asks)) continue
      const itself = moved || (session.original && entries.length === 0)
      const base = entries
        .map((entry) => entry.base ?? seriesLevel)
        .reduce(stricterLevel, entries[0]?.base ?? seriesLevel)
      addChoice(added, { row, parts: asks, base: itself ? null : base })
    }
    const tie = own !== undefined && sessions.some(({ neighbour }) => neighbour)
    return { ...choice, ...parts, onRule: choice.onRule && !tie, heldDates }
  })

  const kept = loosened
    .filter((choice) => !asksNothing(choice))
    .map((choice) => {
      const key = placeKey(choice)
      const joins = added.get(key)
      added.delete(key)
      if (joins === undefined || covers(choice, joins.parts)) return choice
      return { ...choice, ...joinParts(choice, joins.parts) }
    })
  const timeZone = rule.timeZone ?? DEFAULT_TIME_ZONE
  return {
    updates: kept.filter((choice) => !choices.includes(choice)),
    inserts: [...added.values()].map(({ row, parts, base }) => ({
      ...parts,
      originalStartAt: row.originalStartAt,
      timeZone,
      seriesSlot: row.seriesSlot,
      onRule: row.onRule,
      heldDates:
        base === null ? [] : [{ startAt: row.originalStartAt.toISOString(), timeZone, base }],
    })),
    deletes: loosened.filter(asksNothing).map(({ id }) => id),
  }
}

/** One choice per place: a second one there joins the first. */
function addChoice(added: Map<string, AddedChoice>, choice: AddedChoice): void {
  const key = placeKey(choice.row)
  const prior = added.get(key)
  if (prior === undefined) {
    added.set(key, choice)
    return
  }
  added.set(key, {
    row: prior.row,
    parts: joinParts(prior.parts, choice.parts),
    base: prior.base && choice.base && stricterLevel(prior.base, choice.base),
  })
}

function placeKey({ originalStartAt, seriesSlot }: OriginalPlace): string {
  return `${originalStartAt.getTime()}/${seriesSlot}`
}

function isAt(a: Date, b: Date): boolean {
  return a.getTime() === b.getTime()
}

/** The parts still asked once a save opened some; a level that still restricts stays as that. */
function openParts(parts: ChosenParts, opens: OpenedParts): ChosenParts {
  const { visibility } = parts
  const lower = visibility !== null && opens.visibility !== undefined
  return {
    visibility:
      lower && isStricter(visibility, opens.visibility) ? chosenOf(opens.visibility) : visibility,
    locationHidden: parts.locationHidden && opens.locationVisible !== true,
    descriptionHidden: parts.descriptionHidden && opens.descriptionVisible !== true,
    hiddenBlockIds: parts.hiddenBlockIds.filter((id) => !opens.sharedBlockIds?.includes(id)),
  }
}

/** Whether `parts` asks everything `other` does. */
function covers(parts: ChosenParts, other: ChosenParts): boolean {
  return (
    !isStricter(other.visibility ?? 'public', parts.visibility ?? 'public') &&
    (parts.locationHidden || !other.locationHidden) &&
    (parts.descriptionHidden || !other.descriptionHidden) &&
    other.hiddenBlockIds.every((id) => parts.hiddenBlockIds.includes(id))
  )
}

function asksNothing(parts: ChosenParts): boolean {
  return covers(NOTHING_CHOSEN, parts)
}

/** Where a row of a series stands, and where it came from. */
export interface PlacedRow {
  /** Its start before the save. */
  readonly startAt: Date
  readonly movedFromAt: Date | null
  /** Its Google link's `original_start_at`; null without a link. */
  readonly linkOriginalStartAt: Date | null
  /** Whether that link is an extra date's. */
  readonly extraDate: boolean
}

/**
 * The place a choice on `row` is kept by. An extra date is on the rule only
 * where the rule has a session too.
 */
export function originalSlot(
  rule: SharingRule,
  row: PlacedRow,
): Pick<SessionSharingChoice, 'originalStartAt' | 'onRule'> {
  const originalStartAt = row.linkOriginalStartAt ?? row.movedFromAt ?? row.startAt
  const at = originalStartAt.getTime()
  return {
    originalStartAt,
    onRule: !row.extraDate || ruleSessions(rule, at, at + 1).length > 0,
  }
}

function sessionAt(sessions: readonly HeldSession[], at: Date): HeldSession | undefined {
  return sessions.find(({ startAt }) => isAt(startAt, at))
}

/** What a row shares, its blocks as the ids of the shared ones. */
export function levelOf(
  row: Omit<PlannedSession, 'details'> & Partial<Pick<SharedParts, 'details'>>,
): SharingLevel {
  return {
    visibility: row.visibility ?? 'private',
    locationVisible: row.locationVisible === true,
    descriptionVisible: row.descriptionVisible === true,
    sharedBlockIds: (row.details ?? []).filter(({ shared }) => shared).map(({ id }) => id),
  }
}

/** Both choices at once: the stricter of each part. */
function joinParts(a: ChosenParts, b: ChosenParts): ChosenParts {
  return {
    visibility: chosenOf(stricterOf(a.visibility ?? 'public', b.visibility ?? 'public')),
    locationHidden: a.locationHidden || b.locationHidden,
    descriptionHidden: a.descriptionHidden || b.descriptionHidden,
    hiddenBlockIds: [...new Set([...a.hiddenBlockIds, ...b.hiddenBlockIds])],
  }
}

function chosenOf(visibility: Visibility): ChosenParts['visibility'] {
  return visibility === 'public' ? null : visibility
}

/** The stricter of both, part by part; a block only one shares is unshared. */
export function stricterLevel(a: SharingLevel, b: SharingLevel): SharingLevel {
  return {
    visibility: stricterOf(a.visibility, b.visibility),
    locationVisible: a.locationVisible && b.locationVisible,
    descriptionVisible: a.descriptionVisible && b.descriptionVisible,
    sharedBlockIds: a.sharedBlockIds.filter((id) => b.sharedBlockIds.includes(id)),
  }
}

/** Whether both share the same. */
export function sameLevel(a: SharingLevel, b: SharingLevel): boolean {
  return (
    a.visibility === b.visibility &&
    a.locationVisible === b.locationVisible &&
    a.descriptionVisible === b.descriptionVisible &&
    a.sharedBlockIds.length === b.sharedBlockIds.length &&
    a.sharedBlockIds.every((id) => b.sharedBlockIds.includes(id))
  )
}

/** `level`, sharing no part the choice made stricter. */
function within(level: SharingLevel, parts: ChosenParts): SharingLevel {
  return {
    visibility: stricterOf(level.visibility, parts.visibility ?? 'public'),
    locationVisible: level.locationVisible && !parts.locationHidden,
    descriptionVisible: level.descriptionVisible && !parts.descriptionHidden,
    sharedBlockIds: level.sharedBlockIds.filter((id) => !parts.hiddenBlockIds.includes(id)),
  }
}

/** A row, sharing no part the choice made stricter, and marked as set by hand. */
function heldTo<T extends PlannedSession>(row: T, parts: ChosenParts): T {
  const { visibility, locationVisible, descriptionVisible } = within(levelOf(row), parts)
  return {
    ...row,
    visibility,
    locationVisible,
    descriptionVisible,
    details: (row.details ?? []).map((block) =>
      block.shared && parts.hiddenBlockIds.includes(block.id) ? { ...block, shared: false } : block,
    ),
    sharingByHand: true,
  }
}

function anchorOf({ seriesSlot }: SessionSharingChoice, startAt: Date, timeZone: string): Anchor {
  return { at: startAt.getTime(), timeZone, slot: seriesSlot }
}
