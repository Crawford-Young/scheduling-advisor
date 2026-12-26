// Google Calendar import (cybond-specs#44): the sync's pure half. Given the
// listed Google items and the calendar's stored links and Cybond rows, it
// decides every write and returns them as data; `sync.ts` reads the state,
// sends the writes as one `db.batch` and owns the lease. No database access
// here, so every rule below is unit-tested on plain values. Server-only like
// its caller (it is reached only from sync.ts). State machine:
// docs/agents/google-import.md.
import type { eventSeries, events } from '@/db/schema'
import {
  DESELECTED_ETAG,
  FIRST_SYNC_PAST_DAYS,
  hasCybondEventRow,
  type GoogleImportSummary,
  type GoogleLinkKind,
  type GoogleLinkState,
  type GoogleLinkSuppression,
} from '@/lib/google-import'
import {
  MAPPER_VERSION,
  mapGoogleRecurrence,
  providerSlotOn,
  type GoogleEventDateTime,
  type MappedGoogleSeries,
  type RruleUnsupportedReason,
} from '@/lib/google-rrule'
import { MAX_DESCRIPTION_LENGTH, MAX_LOCATION_LENGTH, MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { BASE_SLOT } from '@/lib/schemas/series-variants'
import type { Visibility } from '@/lib/schemas/visibility'
import {
  applyChoices,
  levelOf,
  mapChoices,
  sameLevel,
  type SharingLevel,
} from '@/lib/session-sharing'
import {
  DEFAULT_TIME_ZONE,
  HORIZON_WEEKS,
  MINUTES_PER_HOUR,
  generateSeriesSeeds,
  localDayStart,
  localDayKeys,
  ruleEditWindow,
  skippedDays,
  slotEnd,
  wallClockToUtc,
  zonedWallClock,
  type GenerationWindow,
  type KeptSlotStart,
  type KeptSpan,
} from '@/lib/series-generation'
import { ruleWeekdays } from '@/lib/series-slots'
import { isStricter } from '@/lib/sharing-strictness'
import { movedSeriesStarts, seriesOccurrenceStarts } from '@/lib/wall-clock-shift'
import type { GenerationOptions, GenerationPlan } from '@/server/generation'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import type {
  CountedSession,
  ReadSharingChoice,
  SettledChoice,
  StoredSessionRow,
} from '@/server/sharing-choice-rows'

type SeriesRow = (typeof eventSeries)['$inferSelect']
/**
 * A series as the plan holds it, insert stamps left out: a new one takes the
 * columns' UTC default (#545), never the run's clock.
 */
type PlannedSeries = Omit<SeriesRow, 'createdAt' | 'updatedAt'>

/** The columns a Google master sets on a series, complete, so a missing or extra one fails tsc. */
type SeriesFields = Pick<
  PlannedSeries,
  | 'title'
  | 'description'
  | 'location'
  | 'freq'
  | 'weekdays'
  | 'dayOfMonth'
  | 'nthOrdinal'
  | 'nthWeekday'
  | 'month'
  | 'startMinutes'
  | 'durationMin'
  | 'timeZone'
  | 'until'
  | 'startsAt'
  | 'importOffsetMin'
>
type EventInsert = (typeof events)['$inferInsert']

const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 86_400_000
const MS_PER_WEEK = 7 * MS_PER_DAY
/** A fallback master is re-expanded only once its expansion is this close to the horizon. */
export const FALLBACK_SLIDE_MS = MS_PER_DAY
/** The title an untitled Google event gets. */
export const UNTITLED = '(No title)'
/**
 * The etag of an RDATE occurrence's link (#756): an `override` the import made
 * itself, not one Google sent. Google's etags are quoted, so a later Google
 * exception of that instance never matches it and is always applied.
 */
export const RDATE_ETAG = 'rdate'
/**
 * The etag of a link that goes on holding the slot of an occurrence put back at
 * the provider until its series is generated that far (cybond-specs#62): no
 * item has it, so the next exception of that occurrence is always applied.
 */
const HELD_ETAG = 'held'
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** A stored `google_event_links` row, as the sync reads it. */
export interface LinkRow {
  readonly googleEventId: string
  /** Typed loosely: a kind this code does not know is never written. */
  readonly kind: string
  readonly state: GoogleLinkState
  readonly eventId: string | null
  readonly seriesId: string | null
  readonly recurringEventId: string | null
  readonly originalStartAt: Date | null
  readonly etag: string
  readonly exdates: unknown
  readonly expandedThrough: Date | null
  /** Google's iCalUID; null on a link written before #377 or for an item Google sent none. */
  readonly icalUid: string | null
  /**
   * Set when a Google delete or a deselect freed the link (`LinkWrite.releasedAt`);
   * read for this calendar's own links, absent elsewhere (read as unreleased).
   */
  readonly releasedAt?: Date | null
}

/**
 * A link a deselect released in another of the person's calendars (#377):
 * `detached`, stamped, with `DESELECTED_ETAG`. This calendar takes it over
 * (a move) instead of importing its meeting again.
 */
export interface DonorLink extends LinkRow {
  /** The link row's own id: the move rewrites that one row. */
  readonly id: string
  readonly calendarId: string
  readonly createdAt: Date
  /**
   * The donor calendar's zone, when the read has it (#751): an all-day child's
   * stored original start is that day's midnight in it. Null or absent: unknown.
   */
  readonly calendarTimeZone?: string | null
}

/** One donor link the batch moves into this calendar, under this calendar's Google ids. */
export interface LinkMove {
  readonly linkId: string
  readonly fromCalendarId: string
  readonly googleEventId: string
  readonly recurringEventId: string | null
}

/** A Cybond event the sync may touch: a link's target or a linked series' occurrence. */
export interface TargetEvent {
  readonly id: string
  readonly seriesId: string | null
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly status: 'pending' | 'completed'
  readonly fixed: boolean
  /**
   * A link target the person changed after the sync last wrote it (#733): its
   * `updated_at` is later than its link's. Read only for a link's own target,
   * this calendar's or a donor's (#901); a donor's is also marked when its
   * link is a legacy release, whose stamp no longer tells (`readTargets`).
   */
  readonly editedSinceSync?: boolean
  /**
   * A check-in names the row (#771, `hasCheckIn()`): a rebuild's series clear
   * keeps it, and the sync never deletes it (#813). Read for every row the
   * plan reads: link targets and a linked series' occurrences and slot rows, and a
   * donor's target and its series' occurrences (#901).
   */
  readonly checkedIn?: boolean
  /** The row's text, read only for an RDATE occurrence's link (`holdsFields`). */
  readonly title?: string | null
  readonly description?: string | null
  readonly location?: string | null
  /**
   * The time of its series' day the row is (cybond-specs#58), read for a
   * linked series' occurrences. Absent: the series' own.
   */
  readonly seriesSlot?: number
  /**
   * The row's own sharing, read for a linked series' occurrences: a rebuild
   * regenerates no session looser than the one it replaces (`SharingFloor`).
   * Absent (a target read elsewhere): it sets no floor.
   */
  readonly visibility?: Visibility
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  /** The stored detail blocks, read loosely: only each block's `id` and `shared` count. */
  readonly details?: unknown
}

/**
 * The strictest sharing of the loose rows a rebuild's clear removes at one time
 * of one local day (`dayTimeKey`): the row generation writes there again shows no more than they
 * did. The level is the strictest of theirs; location, description and a
 * block are shown only where every one of them showed it.
 */
export interface SharingFloor {
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  /** The ids of the blocks every one of them shared. */
  readonly sharedBlockIds: ReadonlySet<string>
}

/** The floor of a removed row whose own sharing is not known: nothing of it may show. */
const HIDDEN_FLOOR: SharingFloor = {
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
  sharedBlockIds: new Set(),
}

/** An upcoming row a rebuild's floors are made of, and the day and time each holds it under. */
export interface FloorRow {
  readonly eventId: string
  readonly floor: SharingFloor
  /** Its key in `floors`. */
  readonly storedKey: string
  /** Its key in `newZoneFloors`. */
  readonly newZoneKey: string
  /**
   * Where its session stands under the new rule (epoch ms, `placesUnder`), in a
   * series whose every sharing choice is stored (`fullReads`): one that no
   * choice holds counts there alone (`heldRows`).
   */
  readonly places?: readonly number[]
  /**
   * Set where the rebuild removes the row and writes none in its place, which is
   * past what it generates or gone from the rule. The link goes on holding the
   * slot until a later run fills it (`HELD_ETAG`), and is written only where the
   * sweep would show more than the row did (`heldLinks`).
   */
  readonly late?: LateRow
}

/** A removed row's place under the new rule, its old start when that has none, and the link for it. */
interface LateRow {
  readonly at: Date
  readonly link: LinkWrite
}

/**
 * The sharing chosen for sessions of a series this run rebuilds or puts an
 * occurrence back in (cybond-specs#64), and its stored rows at what each counts
 * as without a choice made for the session beside it. Read by sync.ts after the
 * plan.
 */
export interface SeriesSharing {
  readonly choices: readonly ReadSharingChoice[]
  readonly rows: readonly CountedSession<StoredSessionRow>[]
  /** The rows a choice holds, by event id. */
  readonly chosen: ReadonlySet<string>
}

/** One fallback master's expansion, fetched by the caller. */
export interface FallbackExpansion {
  readonly masterId: string
  readonly from: Date
  readonly through: Date
  /** The master changed: an instance link missing from `instances` inside the window goes. */
  readonly full: boolean
}

export interface FetchedExpansion extends FallbackExpansion {
  readonly instances: readonly GoogleEvent[]
}

export interface SyncState {
  readonly userId: string
  readonly calendarId: string
  readonly now: Date
  /** The calendar's zone, for all-day dates and masters without a TZID. */
  readonly timeZone: string
  /** No `first_synced_at` yet: the title-and-start match runs. */
  readonly firstSync: boolean
  /**
   * `items` is a full list (no token, or the one 410 resync), not a list of
   * changes: a live link missing from it was deleted on Google's side.
   */
  readonly fullList: boolean
  readonly items: readonly GoogleEvent[]
  /** Every link of this calendar, by Google id. */
  readonly links: ReadonlyMap<string, LinkRow>
  /**
   * Deselected calendars' released links for the listed meetings (#377), any
   * number per uid key; the plan picks one per item (`withDonors`).
   */
  readonly donors?: readonly DonorLink[]
  /**
   * The iCalUIDs this run listed whole (the adoption lookups, #377, list every
   * live item of a meeting), so a donor of one left unlisted is no exception.
   */
  readonly wholeUids?: ReadonlySet<string>
  /**
   * The instants a series Google's delete released still fills, by iCalUID
   * (#735): its kept upcoming rows (fixed, completed or checked in, the last as
   * one-offs since) and its kept overrides' original slots. A series of the
   * same meeting this run generates or rebuilds, and its RDATEs, leave them.
   */
  readonly releasedKept?: ReadonlyMap<string, ReadonlySet<number>>
  /**
   * The starts of the timed fixed rows among them (#898), by iCalUID: each holds
   * its whole local day, as a series' own fixed row does (`skipFixedDays`).
   */
  readonly releasedFixed?: ReadonlyMap<string, ReadonlySet<number>>
  /** The spans of the all-day ones, by iCalUID: each holds the slots inside it (#898). */
  readonly releasedSpans?: ReadonlyMap<string, readonly KeptSpan[]>
  /**
   * Link targets, the occurrences of linked series (any status, #880), and the series'
   * rows of any status and age at a listed override's slot (#420), by id.
   */
  readonly events: ReadonlyMap<string, TargetEvent>
  /** The series linked masters point at, by id. */
  readonly series: ReadonlyMap<string, SeriesRow>
  /**
   * The linked series' occurrences by id, a linked one too, with the sharing
   * its `events` entry lacks: the floor of a row put back in its place (`Refill`).
   */
  readonly occurrences?: ReadonlyMap<string, TargetEvent>
  /** Unlinked Cybond events by `matchKey` (first sync only): one-offs' and fallback instances'. */
  readonly matches: ReadonlyMap<string, string>
  /** Unlinked Cybond series by `seriesMatchKey` (first sync only, #415). */
  readonly seriesMatches?: ReadonlyMap<string, string>
  readonly expansions: readonly FetchedExpansion[]
  /**
   * Set for a provider with no list of changes, read in full on every run
   * (cybond-specs#62). `revived` holds the links the caller has already taken
   * out of `links` (`revivedLinks`); the plan drops them. `since` is when its
   * calendar was added: every sharing choice made in a series created from then
   * on is stored (cybond-specs#64).
   */
  readonly fullReads?: { readonly revived: ReadonlySet<string>; readonly since?: Date }
  readonly newId: () => string
}

/** A link as the sync writes it (an upsert on the unique key). */
export interface LinkWrite {
  readonly googleEventId: string
  readonly kind: GoogleLinkKind
  readonly state: GoogleLinkState
  readonly eventId: string | null
  readonly seriesId: string | null
  readonly recurringEventId: string | null
  readonly originalStartAt: Date | null
  readonly etag: string
  readonly exdates: readonly string[]
  readonly expandedThrough: Date | null
  /** The item's iCalUID, or the stored one when this run's item carries none. */
  readonly icalUid: string | null
  /**
   * Set when Google's delete frees the link (#377): a series link detached as
   * its series ends, and any link a Google delete suppresses. It owns nothing,
   * so the meeting comes in through another calendar; a suppressed link without
   * it (the person deleted the row in Cybond) still owns. Never cleared by the upsert.
   */
  readonly releasedAt?: Date
  /**
   * Why a suppressed link maps to nothing (#406): `deleted` when its row is
   * gone, which Restore brings back; `match` when a row the import does not own
   * stands for it, which Restore keeps. Every write to `suppressed` names one.
   */
  readonly suppression?: GoogleLinkSuppression
  /**
   * The person edited the link's row and this run leaves it as they did (#908):
   * the link is stamped older than the row, so a later run still reads the edit
   * (`editedSinceSync`).
   */
  readonly keepsEdit?: true
}

/** A link suppressed because its row is gone (#406): Restore brings the item back. */
const DELETED = {
  state: 'suppressed',
  suppression: 'deleted',
} as const satisfies Partial<LinkWrite>
/** A link suppressed because a row the import does not own stands for it (#406): Restore keeps it. */
const MATCH = { state: 'suppressed', suppression: 'match' } as const satisfies Partial<LinkWrite>

/** A stored link whose null iCalUID this run's listed item fills (#377), whatever its state. */
export interface UidFill {
  readonly googleEventId: string
  readonly icalUid: string
}

export type EventFields = Pick<
  EventInsert,
  'title' | 'description' | 'location' | 'startAt' | 'endAt' | 'allDay'
> &
  GooglePrivacy

/**
 * Google's own private or confidential flag, as the level it sets: the
 * stricter of Google's and Cybond's wins, and none is stricter than private,
 * so Google's sets it and any other Google level leaves the person's own.
 */
interface GooglePrivacy {
  readonly visibility?: 'private'
}

/**
 * One series whose occurrences sync.ts plans with `planSeriesGeneration`
 * (src/server/generation.ts) before its batch: a new series, or a changed rule.
 */
export interface SeriesGeneration {
  /** The series as this run stores it, its mark reset so the whole window is planned. */
  readonly series: PlannedSeries
  readonly window: GenerationWindow
  /** Slots Google does not hold: EXDATEs, cancelled and moved instances (epoch ms). */
  readonly skipStartAtMs: ReadonlySet<number>
  /** Local days a released series' kept fixed rows hold (`releasedFixed`). */
  readonly skipLocalDays?: ReadonlySet<string>
  /** The spans its kept all-day ones hold (`releasedSpans`). */
  readonly keptAllDaySpans?: readonly KeptSpan[]
  /**
   * Where the series' linked rows stand once the batch has run (epoch ms): the
   * rows the series clear spares, moved as this run moves them, and the
   * overrides it inserts (#475). Each takes its own instant.
   */
  readonly keptStartAtMs: ReadonlySet<number>
  /** A changed rule: the series' upcoming loose occurrences are replaced by the batch. */
  readonly rebuild: boolean
  /**
   * A rebuild's floors, by the day in the STORED series' zone (null is UTC) and
   * the time of it (`dayTimeKey`), of the series' upcoming rows the clear
   * removes and the ones it keeps (completed, checked in or fixed): the row
   * generated for that time of such a day is never looser than what stood there
   * (`withGenerations`, with `newZoneFloors`). Absent or empty: no floor.
   */
  readonly floors?: ReadonlyMap<string, SharingFloor>
  /** A rebuild's stored series' zone (null is UTC), the one `floors` keys. */
  readonly storedTimeZone?: string | null
  /** `floors`, keyed by each row's day in the series' NEW zone (`series.timeZone`). */
  readonly newZoneFloors?: ReadonlyMap<string, SharingFloor>
  /** By start (epoch ms), the floor of each occurrence put back in an undone exception's place. */
  readonly freedFloors?: ReadonlyMap<number, SharingFloor>
  /** The rows both are made of, one by one. */
  readonly floorRows?: readonly FloorRow[]
  /**
   * The NEW-zone days (`skipLocalDays`) of the all-day ones of the upcoming
   * rows a rebuild's clear keeps (completed, checked in or fixed,
   * `clearKeptRows`): generation puts no row there.
   */
  readonly newZoneKeptDays?: ReadonlySet<string>
  /**
   * The timed ones, each holding its own time of its NEW-zone day
   * (`keptSlotStarts`): generation puts no second row of that time there, and
   * still makes the day's other times (cybond-specs#58).
   */
  readonly newZoneKeptSlots?: readonly KeptSlotStart[]
  /**
   * The kept rows whose new-zone day the new rule does not repeat their time on
   * (a weekday or zone change): each holds back the one generated row of its
   * time on its stored-zone day nearest it instead (`withGenerations`), so no
   * second row of that time stands beside it that day; a kept row holds back
   * one row at most.
   */
  readonly offRuleKept?: readonly KeptSlotStart[]
}

/**
 * A stored fallback instance's row the batch moves into a new series (#756):
 * it sets the row's `series_id`, so the row, its id and what hangs off it stay.
 */
export interface Adoption {
  readonly eventId: string
  readonly seriesId: string
}

/**
 * An occurrence the provider put back in its place (`undoneChildren`): sync.ts
 * inserts the one the stored series generates at the first of `starts` it
 * generates at. The series is not rebuilt, so its other rows stay as they are,
 * and none is past the part already generated.
 */
export interface Refill {
  readonly series: PlannedSeries
  readonly starts: readonly Date[]
  /** The sharing of the row it replaces, the strictest when that is not known. */
  readonly floor: SharingFloor
}

/** A row this run rewrites from Google. */
export interface EventUpdate {
  readonly id: string
  /** Every field for a Google item's edit; only `visibility` for its master's private flag. */
  readonly fields: Partial<EventFields>
  /**
   * The series' text an adoption (#756) gives its exact row, or its master's
   * private flag (`holdPrivate`), not the row's own Google item's edit: the
   * sync leaves its link as the plan wrote it (#419).
   */
  readonly adoption?: true
}

export interface SyncPlan {
  readonly seriesInserts: PlannedSeries[]
  readonly seriesUpdates: { readonly id: string; readonly fields: Partial<PlannedSeries> }[]
  /**
   * Series rebuilt by this run: their upcoming, pending, unfixed, unlinked
   * occurrences named by no check-in are deleted (#771); the rest stay.
   */
  readonly seriesClears: string[]
  /**
   * Series this run ends (`endSeries`): their upcoming, pending, unfixed,
   * unlinked occurrences are deleted, since nothing of an ended series stands
   * past its end. A checked-in one is detached instead (#876): it leaves the
   * series as a one-off with its id, and its check-in keeps its `event_id`.
   */
  readonly seriesEnds: string[]
  readonly eventDeletes: string[]
  readonly eventInserts: EventInsert[]
  readonly eventUpdates: EventUpdate[]
  readonly links: LinkWrite[]
  /**
   * Google ids of stored active `instance` or `override` links the batch
   * deletes before it writes `links`: an RDATE link Google dropped, or one a
   * Google exception under another id takes over (its row moves to that id).
   */
  readonly linkDeletes: string[]
  /**
   * Google ids of the stored links a full read frees (cybond-specs#62), deleted
   * before the batch writes `links`: a released one whose item is back
   * (`revivedLinks`), and a live `override` or `cancelled` one undone
   * (`undoneChildren`). Always empty for a provider that sends its changes.
   */
  readonly linkDrops: string[]
  /** The occurrences put back in their place, which sync.ts generates and inserts. */
  readonly refills: Refill[]
  /** Null iCalUIDs of stored links filled from this run's items: the upsert skips a non-active one. */
  readonly uidFills: UidFill[]
  /** Rows of a fallback master's instances that join the series it now maps to (#756). */
  readonly adoptions: Adoption[]
  /**
   * Google ids of stored suppressed or detached `instance` links with no row
   * (the person deleted it) of a fallback master that becomes a series (#765):
   * the batch retags each a suppressed `override`, which the upsert, acting on
   * active links only, cannot, so its original slot stays held on later runs.
   */
  readonly instanceRetags: string[]
  /**
   * Donor links the batch moves here before its other writes, each one the
   * plan writes or drops (`linkDeletes`, #773).
   */
  readonly moves: LinkMove[]
  readonly generations: SeriesGeneration[]
  /** The dates sharing choices hold from this run on (`withGenerations`), where they changed. */
  readonly settledChoices?: readonly Required<SettledChoice>[]
  readonly summary: GoogleImportSummary
  /** Links whose stored kind this code does not know: left alone. */
  readonly unknownKinds: number
  /** How many of the run's masters fell back, by why the mapper could not repeat them. */
  readonly fallbackReasons: Partial<Record<RruleUnsupportedReason, number>>
}

/** The first-sync match key: an exact title and start instant. */
export function matchKey(title: string, startAt: Date): string {
  return `${title}\u0000${startAt.toISOString()}`
}

/** What the first sync's series match reads of a series (#415): its title, first start and rule. */
export type SeriesMatchFields = Pick<
  SeriesRow,
  | 'title'
  | 'startsAt'
  | 'freq'
  | 'weekdays'
  | 'dayOfMonth'
  | 'nthOrdinal'
  | 'nthWeekday'
  | 'month'
  | 'timeZone'
  | 'until'
>

/**
 * How far before `until` the end's walk starts: every rule `event_series`
 * holds repeats at least once in any 366 days, so the last occurrence lies in
 * this span and a long series costs no more than a short one.
 */
const MATCH_END_WALK_MS = 367 * MS_PER_DAY

/** The last end the walk reads by its days: past it, the day after would overflow a Date. */
const MAX_WALKED_END_MS = 8.64e15 - 2 * MS_PER_DAY

/** What generation reads of a series besides its rule and time, blank: a match reads only starts. */
const ONLY_TIMES = {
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
  durationMin: 0,
  generatedThrough: null,
  slots: [],
  dayVariants: [],
} as const

/**
 * The start of the last occurrence a series' `until` allows (the instant
 * itself when there is none to find), so two rules with the same occurrences
 * have one end: Google's UNTIL has whole seconds or sits at the last slot's
 * start, Cybond's is the end of a day.
 */
function lastOccurrenceMs(series: SeriesMatchFields): number | null {
  const { until, startsAt } = series
  if (until === null) return null
  if (startsAt === null || until.getTime() > MAX_WALKED_END_MS) return until.getTime()
  const timeZone = series.timeZone
  const first = zonedWallClock(timeZone ?? 'UTC', startsAt)
  const seeds = generateSeriesSeeds({
    series: {
      ...series,
      ...ONLY_TIMES,
      startMinutes: first.hour * MINUTES_PER_HOUR + first.minute,
    },
    window: {
      from: new Date(Math.max(startsAt.getTime(), until.getTime() - MATCH_END_WALK_MS)),
      to: new Date(until.getTime() + 1),
    },
  })
  return seeds.at(-1)?.startAt.getTime() ?? until.getTime()
}

/** How far past its series' first day a weekly time first runs, at most, DST included. */
export const FIRST_TIME_WALK_MS = 8 * MS_PER_DAY

/**
 * A series as the calendars it may be copied in hold it (cybond-specs#58): one
 * series per time of the day, since a Google master has one. The series
 * itself, then each extra time with its own title, its own weekdays as a
 * weekly rule when it lists some, and its first start on or after the series'
 * first day. An extra time that never runs, or whose series has no first
 * start, is left out: it could match nothing.
 */
export function seriesTimes(
  series: SeriesMatchFields & Pick<SeriesRow, 'slots'>,
): SeriesMatchFields[] {
  const { startsAt } = series
  if (startsAt === null) return [series]
  const from = localDayStart(series.timeZone, startsAt)
  const window = { from, to: new Date(from.getTime() + FIRST_TIME_WALK_MS) }
  const extra = series.slots.flatMap(({ title, startMinutes, weekdays }) => {
    const time: SeriesMatchFields = {
      ...series,
      title: title ?? series.title,
      ...(weekdays !== undefined && {
        freq: 'weekly',
        weekdays: ruleWeekdays(series).filter((day) => weekdays.includes(day)),
      }),
    }
    const [first] = generateSeriesSeeds({
      series: { ...time, ...ONLY_TIMES, startMinutes },
      window,
    })
    return first === undefined ? [] : [{ ...time, startsAt: first.startAt }]
  })
  return [series, ...extra]
}

/**
 * The first sync's series match key (#415): the title trimmed and in lower
 * case, the first occurrence's start (`startsAt`), and the rule in
 * `event_series` terms, the form `mapGoogleRecurrence` maps a master's RRULE
 * to: the frequency, its day fields (weekdays sorted and deduplicated) and the
 * end (`until`, COUNT included) as the start of the last occurrence it allows,
 * not the instant, so Google's `...59Z` and Cybond's `...59.999Z` end of the
 * same day match. Text and length are not compared; the zone only places the
 * end's days.
 */
export function seriesMatchKey(series: SeriesMatchFields): string {
  const weekdays = series.weekdays ? [...new Set(series.weekdays)].sort((a, b) => a - b) : null
  return JSON.stringify([
    series.title.trim().toLowerCase(),
    series.startsAt?.getTime() ?? null,
    series.freq,
    weekdays,
    series.dayOfMonth,
    series.nthOrdinal,
    series.nthWeekday,
    series.month,
    lastOccurrenceMs(series),
  ])
}

/**
 * The generation options of one planned series. Every import skips a day the
 * person fixed, the slots Google does not hold, and the instants of the
 * series' linked rows (#475). A rebuild plans as the batch's series clear will
 * leave the rows: it reads every loose one but a checked-in (#771) or
 * completed (#797) one as removed, keeps the fixed ones,
 * and is told where the linked ones the clear spares stand
 * (`replacing.keptStartAtMs`, as a rule edit is, src/server/core/series.ts);
 * it also skips a day already started. A new series has no rows to read: its
 * linked ones are the overrides the batch inserts, skipped by their instants.
 */
export function generationOptions(generation: SeriesGeneration, now: Date): GenerationOptions {
  const { skipStartAtMs, skipLocalDays, keptAllDaySpans, keptStartAtMs } = generation
  const days = {
    sharingChoices: 'afterwards' as const,
    skipFixedDays: true,
    ...(skipLocalDays && { skipLocalDays }),
    ...(keptAllDaySpans && { keptAllDaySpans }),
  }
  if (!generation.rebuild) {
    return { ...days, skipStartAtMs: new Set([...skipStartAtMs, ...keptStartAtMs]) }
  }
  return {
    ...days,
    skipStartAtMs,
    skipStartedDay: true,
    replacing: { after: now, keepFixed: true, keptStartAtMs },
    // Generation walks the new zone; `withGenerations` holds back an off-rule kept row's one row.
    ...(generation.newZoneKeptDays && generation.newZoneKeptDays.size > 0
      ? { skipLocalDays: generation.newZoneKeptDays }
      : {}),
    ...(generation.newZoneKeptSlots && generation.newZoneKeptSlots.length > 0
      ? { keptSlotStarts: generation.newZoneKeptSlots }
      : {}),
  }
}

/** Visibility levels, loosest first. */
const STRICTNESS: readonly Visibility[] = ['public', 'friends', 'busy', 'private']

/** The stricter of two visibility levels. */
export function stricterVisibility(a: Visibility, b: Visibility): Visibility {
  return STRICTNESS.indexOf(a) >= STRICTNESS.indexOf(b) ? a : b
}

/** The ids of the stored blocks marked shared; a malformed list shares none. */
function sharedBlockIds(details: unknown): Set<string> {
  const ids = new Set<string>()
  if (!Array.isArray(details)) return ids
  for (const block of details as unknown[]) {
    if (typeof block !== 'object' || block === null) continue
    const { id, shared } = block as { readonly id?: unknown; readonly shared?: unknown }
    if (shared === true && typeof id === 'string') ids.add(id)
  }
  return ids
}

/** A row's sharing as a floor, or null when the read carried none. */
function floorOf(row: TargetEvent): SharingFloor | null {
  if (row.visibility === undefined) return null
  return {
    visibility: row.visibility,
    locationVisible: row.locationVisible === true,
    descriptionVisible: row.descriptionVisible === true,
    sharedBlockIds: sharedBlockIds(row.details),
  }
}

/** The stricter of two floors: each field the stricter way. */
function stricterFloor(a: SharingFloor, b: SharingFloor): SharingFloor {
  return {
    visibility: stricterVisibility(a.visibility, b.visibility),
    locationVisible: a.locationVisible && b.locationVisible,
    descriptionVisible: a.descriptionVisible && b.descriptionVisible,
    sharedBlockIds: new Set([...a.sharedBlockIds].filter((id) => b.sharedBlockIds.has(id))),
  }
}

/** Whether `floor` shows less than `level` does. */
function isUnder(floor: SharingFloor, level: SharingLevel): boolean {
  return (
    isStricter(floor.visibility, level.visibility) ||
    (level.locationVisible && !floor.locationVisible) ||
    (level.descriptionVisible && !floor.descriptionVisible) ||
    level.sharedBlockIds.some((id) => !floor.sharedBlockIds.has(id))
  )
}

/** A generated row, shown no more than `floor` allows. */
export function withinFloor(row: EventInsert, floor: SharingFloor): EventInsert {
  return {
    ...row,
    visibility: stricterVisibility(row.visibility ?? 'private', floor.visibility),
    locationVisible: row.locationVisible === true && floor.locationVisible,
    descriptionVisible: row.descriptionVisible === true && floor.descriptionVisible,
    details: (row.details ?? []).map((block) =>
      block.shared && !floor.sharedBlockIds.has(block.id) ? { ...block, shared: false } : block,
    ),
  }
}

/** How far either side of an instant `repeatsOnDayOf` walks: its local day lies inside. */
const DAY_AROUND_MS = 2 * MS_PER_DAY

/** The local day (`localDayKeys`) of the instant `at` in `timeZone`. */
function dayOf(timeZone: string | null, at: number): string {
  return [...localDayKeys(timeZone, [at])][0]!
}

/** One time of a local day as a floor's key: the day's own for the series' own time. */
export function dayTimeKey(day: string, slot: number): string {
  return slot === BASE_SLOT ? day : `${day}/${slot}`
}

/**
 * Whether `series` repeats its time `slot` on the local day, in its own zone,
 * of the instant `at`: one falls there, whatever generation then skips.
 */
function repeatsOnDayOf(series: PlannedSeries, at: number, slot: number): boolean {
  const day = dayOf(series.timeZone, at)
  const window = { from: new Date(at - DAY_AROUND_MS), to: new Date(at + DAY_AROUND_MS) }
  return generateSeriesSeeds({ series, window, onlySlots: [slot] }).some(
    (seed) => dayOf(series.timeZone, seed.startAt.getTime()) === day,
  )
}

/**
 * A rebuild's generated rows, read in both zones a Google zone change spans,
 * each time of the day on its own (cybond-specs#58). Each kept row whose
 * new-zone day the rule skips (`offRuleKept`; generation skipped the others'
 * new-zone days, `generationOptions`) holds back the one row of its time on its
 * stored-zone day nearest it, so one kept row empties one slot at most. Each
 * other row is held to the stricter of the floors of its stored-zone day
 * (`floors`) and of its new-zone day (`newZoneFloors`), so a neighbouring day
 * may come out stricter, never looser. A row of a time no upcoming row stood at
 * that day in either zone (a weekday change, or a day past the old mark) takes
 * the strictest floor of the rebuild, kept rows' and every time's included, so
 * a moved rule never loses a level the person set by hand.
 *
 * An occurrence put back in the place of an exception undone at the provider is
 * held to that one's own floor first (`freedFloors`), which no other row takes.
 *
 * With a sharing choice (`sharing`, cybond-specs#64) that strictest floor
 * counts each row as it would be without a choice made for the session beside
 * it (`countedFloors`); a day's own floor still counts it as it stands. The
 * choices are applied last (`heldToChoices`).
 *
 * Where every choice is stored, a row that none holds has the level an import
 * gave it. It counts for its own session (`FloorRow.places`), never for others.
 */
function heldRows(
  generation: SeriesGeneration | undefined,
  generated: EventInsert[],
  sharing: SeriesSharing | undefined,
): HeldRows {
  if (generation?.storedTimeZone === undefined) {
    return { rows: generated, settled: [], nearby: 0 }
  }
  const { storedTimeZone, series, freedFloors } = generation
  const rows = generated.map((row) => {
    const floor = freedFloors?.get(row.startAt!.getTime())
    return floor ? withinFloor(row, floor) : row
  })
  // Non-null: a planned row always has its start and its slot.
  const storedKey = (row: EventInsert): string =>
    dayTimeKey(dayOf(storedTimeZone, row.startAt!.getTime()), row.seriesSlot!)
  const heldBack = new Set<EventInsert>()
  for (const kept of generation.offRuleKept!) {
    const keptAt = kept.startAt.getTime()
    const key = dayTimeKey(dayOf(storedTimeZone, keptAt), kept.slot!)
    const distance = (row: EventInsert): number => Math.abs(row.startAt!.getTime() - keptAt)
    const nearest = rows
      .filter((row) => !heldBack.has(row) && storedKey(row) === key)
      .reduce<EventInsert | null>((a, b) => (a && distance(a) <= distance(b) ? a : b), null)
    if (nearest) heldBack.add(nearest)
  }
  const standing = rows
    .filter((row) => !heldBack.has(row))
    .map((row) => ({
      row,
      storedKey: storedKey(row),
      newZoneKey: dayTimeKey(dayOf(series.timeZone, row.startAt!.getTime()), row.seriesSlot!),
    }))
  const isAlone = ({ eventId, places }: FloorRow): boolean =>
    places !== undefined && !sharing?.chosen.has(eventId)
  const aloneRows = generation.floorRows!.filter(isAlone)
  const aloneDays = countedFloors(aloneRows)
  const alone = new Map<number, SharingFloor>()
  for (const { places, floor } of aloneRows) {
    for (const place of places!) {
      const prior = alone.get(place)
      alone.set(place, prior ? stricterFloor(prior, floor) : floor)
    }
  }
  const spread = generation.floorRows!.filter((row) => !isAlone(row))
  const floors: DayFloors =
    aloneRows.length > 0
      ? countedFloors(spread)
      : { stored: generation.floors!, newZone: generation.newZoneFloors! }
  const counted = sharing ? countedFloors(spread, sharing) : floors
  const strictest =
    counted.stored.size > 0 ? [...counted.stored.values()].reduce(stricterFloor) : null
  const floored = standing.map((one): FlooredRow => {
    const under = ({ stored, newZone }: DayFloors): EventInsert => {
      const held = [stored.get(one.storedKey), newZone.get(one.newZoneKey)].filter(
        (floor) => floor !== undefined,
      )
      const stood =
        held.length > 0 ||
        aloneDays.stored.has(one.storedKey) ||
        aloneDays.newZone.has(one.newZoneKey)
      const rest = !stood && strictest ? [strictest] : held
      const own = alone.get(one.row.startAt!.getTime())
      return (own ? [...rest, own] : rest).reduce(withinFloor, one.row)
    }
    return { ...one, row: under(floors), unchosen: under(counted) }
  })
  return sharing
    ? heldToChoices(series, floored, generation.floorRows!, sharing)
    : { rows: floored.map(({ row }) => row), settled: [], nearby: 0 }
}

/** A rebuild's floors by day and time, in the stored series' zone and in the new one. */
interface DayFloors {
  readonly stored: ReadonlyMap<string, SharingFloor>
  readonly newZone: ReadonlyMap<string, SharingFloor>
}

/** A generated row under its day's floor, and as it would be without any sharing choice. */
interface FlooredRow extends Pick<FloorRow, 'storedKey' | 'newZoneKey'> {
  readonly row: EventInsert
  readonly unchosen: EventInsert
}

/** A series' generated rows as they are written. */
interface HeldRows {
  readonly rows: readonly EventInsert[]
  /** The sharing choices whose held dates changed. */
  readonly settled: readonly Required<SettledChoice>[]
  /** How many of the rows a choice newly holds, as made for the session beside them. */
  readonly nearby: number
}

/** Adds `floor` to the one under `key`: the stricter of both. */
function holdFloor(floors: Map<string, SharingFloor>, key: string, floor: SharingFloor): void {
  const prior = floors.get(key)
  floors.set(key, prior ? stricterFloor(prior, floor) : floor)
}

/** The floors with each row at what it counts as; one read no more counts as it stood. */
function countedFloors(floorRows: readonly FloorRow[], sharing?: SeriesSharing): DayFloors {
  const levels = new Map(sharing?.rows.map(({ eventId, level }) => [eventId, level]))
  const stored = new Map<string, SharingFloor>()
  const newZone = new Map<string, SharingFloor>()
  for (const { eventId, floor, storedKey, newZoneKey } of floorRows) {
    const level = levels.get(eventId)
    const counted = level ? { ...level, sharedBlockIds: new Set(level.sharedBlockIds) } : floor
    holdFloor(stored, storedKey, counted)
    holdFloor(newZone, newZoneKey, counted)
  }
  return { stored, newZone }
}

/**
 * The floored rows held to the series' sharing choices, and the dates each
 * choice holds from now on. A row its day's floor made stricter only because
 * the row before it was held beside a choice's own session, and that no choice
 * maps to, stays such a session: its date goes to the choices that held that
 * row.
 */
function heldToChoices(
  series: PlannedSeries,
  floored: readonly FlooredRow[],
  floorRows: readonly FloorRow[],
  { choices, rows: stored }: SeriesSharing,
): HeldRows {
  const levels = new Map<EventInsert, SharingLevel>(
    floored.map(({ row, unchosen }) => [row, levelOf(unchosen)]),
  )
  const applied = applyChoices({
    rule: series,
    choices,
    rows: floored.map(({ row }) => row),
    baseOf: (row) => levels.get(row)!,
    stored,
  })
  const heldDates = new Map(applied.heldDates)
  const holders = new Map(stored.map(({ eventId, heldBy }) => [eventId, heldBy]))
  for (const { row, storedKey, newZoneKey } of floored) {
    const base = levels.get(row)!
    if (applied.mapped.has(row.startAt!.getTime()) || sameLevel(base, levelOf(row))) continue
    const heldBy = new Set(
      floorRows
        .filter((one) => one.storedKey === storedKey || one.newZoneKey === newZoneKey)
        .flatMap(({ eventId }) => holders.get(eventId) ?? []),
    )
    const startAt = row.startAt!.toISOString()
    const timeZone = series.timeZone ?? DEFAULT_TIME_ZONE
    for (const { id, heldDates: before } of choices.filter((one) => heldBy.has(one.id))) {
      heldDates.set(id, [...(heldDates.get(id) ?? before), { startAt, timeZone, base }])
    }
  }
  const settled = choices.flatMap(({ id, seriesId, version }) => {
    const dates = heldDates.get(id)
    return dates ? [{ id, seriesId, version, heldDates: dates }] : []
  })
  const known = new Set(
    choices.flatMap((choice) => choice.heldDates.map(({ startAt }) => Date.parse(startAt))),
  )
  const added = new Set(
    settled.flatMap((one) =>
      one.heldDates.map(({ startAt }) => Date.parse(startAt)).filter((at) => !known.has(at)),
    ),
  )
  return {
    rows: applied.rows,
    settled,
    nearby: applied.rows.filter(
      (row, index) =>
        added.has(row.startAt!.getTime()) &&
        !sameLevel(levelOf(row), levelOf(floored[index]!.unchosen)),
    ).length,
  }
}

/**
 * The links that hold the place of a removed row the sweep would write looser:
 * at its series' own sharing under the choices for that session, which it reads
 * itself. One for each id, as two rows can have one place under the new rule.
 */
function heldLinks(
  { series, floorRows = [] }: SeriesGeneration,
  sharing: ReadonlyMap<string, SeriesSharing>,
): LinkWrite[] {
  const choices = sharing.get(series.id)?.choices ?? []
  const { visibility, locationVisible, descriptionVisible, details } = series
  const parts = { visibility, locationVisible, descriptionVisible, details }
  const links = new Map<string, LinkWrite>()
  for (const { floor, late } of floorRows) {
    if (!late) continue
    const rows = [{ ...parts, startAt: late.at }]
    const [swept] = applyChoices({ rule: series, choices, rows }).rows
    if (isUnder(floor, levelOf(swept!))) links.set(late.link.googleEventId, late.link)
  }
  return [...links.values()]
}

/**
 * The plan with each series' generated rows appended, held to the `sharing`
 * chosen for its sessions, and its mark stored.
 * The rows of its `refills` come as they are: their series keep their marks.
 */
export function withGenerations(
  plan: SyncPlan,
  results: ReadonlyMap<string, GenerationPlan>,
  sharing: ReadonlyMap<string, SeriesSharing> = new Map(),
  refilled: readonly EventInsert[] = [],
): SyncPlan {
  const mark = (id: string): { generatedThrough?: Date } => {
    const result = results.get(id)
    return result ? { generatedThrough: result.generatedThrough } : {}
  }
  const held = [...results].map(([id, { rows }]) =>
    heldRows(
      plan.generations.find((g) => g.series.id === id),
      rows,
      sharing.get(id),
    ),
  )
  const heldNearby = held.reduce((total, { nearby }) => total + nearby, 0)
  return {
    ...plan,
    links: [...plan.links, ...plan.generations.flatMap((one) => heldLinks(one, sharing))],
    seriesInserts: plan.seriesInserts.map((row): PlannedSeries => ({ ...row, ...mark(row.id) })),
    seriesUpdates: plan.seriesUpdates.map((u): SyncPlan['seriesUpdates'][number] => ({
      ...u,
      fields: { ...u.fields, ...mark(u.id) },
    })),
    eventInserts: [...plan.eventInserts, ...held.flatMap(({ rows }) => rows), ...refilled],
    settledChoices: held.flatMap(({ settled }) => settled),
    summary: { ...plan.summary, ...(heldNearby > 0 && { heldNearby }) },
  }
}

/** Midnight of an ISO date (YYYY-MM-DD) in `timeZone`, or null when malformed. */
function dateMidnight(date: string, timeZone: string): Date | null {
  const m = ISO_DATE.exec(date)
  if (!m) return null
  return wallClockToUtc(timeZone, Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0)
}

/** A Google date or dateTime as an instant (an all-day date: midnight in `timeZone`). */
export function instantOf(
  value: GoogleEventDateTime | null | undefined,
  timeZone: string,
): Date | null {
  if (value?.dateTime) {
    const at = new Date(value.dateTime)
    return Number.isNaN(at.getTime()) ? null : at
  }
  return value?.date ? dateMidnight(value.date, timeZone) : null
}

function clip(value: string | null | undefined, max: number): string | null {
  return value ? value.slice(0, max) : null
}

/**
 * A Google event's Cybond fields, or null without a readable start. An all-day
 * event spans its first day's 00:00 to its last day's 23:59 in the calendar's
 * zone (Google's end date is exclusive), as Cybond stores all-day events.
 */
export function eventFields(item: GoogleEvent, timeZone: string): EventFields | null {
  const startAt = instantOf(item.start, timeZone)
  if (startAt === null) return null
  const allDay = !item.start?.dateTime
  const end = instantOf(item.end, timeZone)
  const endAt =
    end === null || end.getTime() < startAt.getTime()
      ? startAt
      : allDay
        ? new Date(Math.max(startAt.getTime(), end.getTime() - MS_PER_MINUTE))
        : end
  return {
    title: clip(item.summary?.trim(), MAX_TITLE_LENGTH) ?? UNTITLED,
    description: clip(item.description, MAX_DESCRIPTION_LENGTH),
    location: clip(item.location, MAX_LOCATION_LENGTH),
    startAt,
    endAt,
    allDay,
    ...googlePrivacy(item),
  }
}

/** Google's private or confidential flag as a level (`GooglePrivacy`); nothing for any other. */
export function googlePrivacy(item: GoogleEvent): GooglePrivacy {
  return item.visibility === 'private' || item.visibility === 'confidential'
    ? { visibility: 'private' }
    : {}
}

/** What a uid key is built from: a stored link's columns, or a listed item's. */
export interface UidKeyParts {
  readonly icalUid: string | null | undefined
  readonly recurringEventId: string | null | undefined
  readonly originalStartAt: Date | null
}

/**
 * One meeting's key across calendars (#377): its iCalUID, plus the original
 * start for an instance or override, so two instances of one recurring
 * meeting never share a key and a master is matched by its iCalUID alone.
 * Null without an iCalUID, or for an instance with no original start (it
 * must never stand for its master). Never logged.
 */
export function uidKeyOf({
  icalUid,
  recurringEventId,
  originalStartAt,
}: UidKeyParts): string | null {
  if (!icalUid) return null
  if (!recurringEventId) return `${icalUid}\u0000`
  return originalStartAt ? `${icalUid}\u0000${originalStartAt.toISOString()}` : null
}

/** A listed Google item's uid key (`uidKeyOf`), its original start read in `timeZone`. */
export function uidKey(item: GoogleEvent, timeZone: string): string | null {
  return uidKeyOf({
    icalUid: item.iCalUID,
    recurringEventId: item.recurringEventId,
    originalStartAt: instantOf(item.originalStartTime, timeZone),
  })
}

/** A listed item with its id and etag read once. */
type Item = GoogleEvent & { readonly id: string; readonly etag: string }

/** The items the sync acts on: an id-less item and Cybond's own inserts are left out. */
function normalise(items: readonly GoogleEvent[]): Item[] {
  const out: Item[] = []
  for (const item of items) {
    if (!item.id || hasCybondEventRow(item)) continue
    out.push({ ...item, id: item.id, etag: item.etag ?? '' })
  }
  return out
}

function isMaster(item: GoogleEvent): boolean {
  return (item.recurrence?.length ?? 0) > 0
}

/**
 * The series `item` maps to when it is a master stored as a live fallback that
 * the mapper now repeats (#756), or null: it converts to a series under any
 * etag and adopts its rows.
 */
function remappedFallback(
  item: GoogleEvent,
  link: LinkRow | undefined,
  timeZone: string,
): MappedGoogleSeries | null {
  if (link?.kind !== 'fallback' || !isLive(link) || !isMaster(item)) return null
  const mapping = mapGoogleRecurrence(item, timeZone)
  return mapping.kind === 'series' ? mapping.series : null
}

/**
 * Whether a series ending at `until` (null: never) with RDATE occurrences at
 * `rdates` still runs at or after `from`: Google's list from `from` holds its
 * master. An RDATE past the rule's UNTIL still counts (`rdatesFor` keeps it).
 */
function runsFrom(until: Date | null, rdates: readonly Date[], from: Date): boolean {
  return (
    until === null ||
    until.getTime() >= from.getTime() ||
    rdates.some((at) => at.getTime() >= from.getTime())
  )
}

/** The RDATE occurrences a stored series master still holds: its live RDATE links' starts. */
function storedRdates(links: ReadonlyMap<string, LinkRow>, masterId: string): Date[] {
  const out: Date[] = []
  for (const link of links.values()) {
    if (link.recurringEventId !== masterId || !isRdateLink(link) || link.state !== 'active')
      continue
    if (link.originalStartAt) out.push(link.originalStartAt)
  }
  return out
}

/**
 * Whether a delta must be listed again in full before it is planned (#756): it
 * lists a fallback master that now maps (`remappedFallback`), whose rows only a
 * full list adopts as plain occurrences (an instance it leaves out is
 * unmodified, its text the master's); a delta's adoption would leave each one
 * an override for good, following no later master edit. Only while the master
 * holds a live `instance` link a full list would hold it for (`hasInstanceFrom`)
 * and its mapped series still runs at or after the window's start, its rule or
 * an RDATE (`runsFrom`, as `inListedWindow`'s `series` case): a full list leaves
 * out a master whose instances all ended before its window, so relisting for
 * one would repeat every run, and a master whose edit ended its rule and every
 * RDATE before the window would be missing from it and retired, its rows
 * detached (#778). Its delta remaps it instead: a row on the new series' slots
 * is adopted as an override, and one off them goes as a gone master's instance
 * does. `links` holds the donors
 * the delta's masters take (#377 move).
 */
export function needsAdoptionList(
  items: readonly GoogleEvent[],
  links: ReadonlyMap<string, LinkRow>,
  timeZone: string,
  now: Date,
): boolean {
  const { from } = expansionWindow(now)
  return items.some((item) => {
    const link = links.get(item.id ?? '')
    const mapped = remappedFallback(item, link, timeZone)
    return (
      mapped !== null &&
      runsFrom(mapped.until, mapped.rdates, from) &&
      hasInstanceFrom(links, link!, from)
    )
  })
}

/** Whether a fallback master holds a live `instance` link starting at or after `from`. */
function hasInstanceFrom(
  links: ReadonlyMap<string, LinkRow>,
  master: LinkRow,
  from: Date,
): boolean {
  return [...links.values()].some(
    (child) =>
      child.kind === 'instance' &&
      child.state === 'active' &&
      child.recurringEventId === master.googleEventId &&
      child.originalStartAt !== null &&
      child.originalStartAt.getTime() >= from.getTime(),
  )
}

/** The window a fallback master's instances are expanded into. */
export function expansionWindow(now: Date): { readonly from: Date; readonly through: Date } {
  return {
    from: new Date(now.getTime() - FIRST_SYNC_PAST_DAYS * MS_PER_DAY),
    through: new Date(now.getTime() + HORIZON_WEEKS * MS_PER_WEEK),
  }
}

/** A link with a live target, or a fallback master; anything else is never written. */
function isLive(link: LinkRow): boolean {
  return (
    link.state === 'active' &&
    (link.kind === 'fallback' || link.eventId !== null || link.seriesId !== null)
  )
}

/** A link the provider's own delete freed, not a deselect's donor (`DESELECTED_ETAG`). */
function isReleased(link: LinkRow): boolean {
  return link.state !== 'active' && !!link.releasedAt && link.etag !== DESELECTED_ETAG
}

/**
 * The released links whose item a full read lists again (cybond-specs#62): it
 * came back (an event moved to the past and back, an ended series extended),
 * and a link no longer active is never written, so each is dropped and its item
 * imported as new. A master brings its released children's links with it. A
 * link the person's own delete suppressed is not released, and stays.
 */
export function revivedLinks(
  items: readonly GoogleEvent[],
  links: ReadonlyMap<string, LinkRow>,
): Set<string> {
  const revived = new Set<string>()
  for (const item of normalise(items)) {
    const link = links.get(item.id)
    if (item.status !== 'cancelled' && link && isReleased(link)) revived.add(item.id)
  }
  for (const link of links.values()) {
    if (link.recurringEventId !== null && revived.has(link.recurringEventId) && isReleased(link))
      revived.add(link.googleEventId)
  }
  return revived
}

interface UndoneChild {
  readonly link: LinkRow
  /** Its master's stored link. */
  readonly master: LinkRow
  readonly restored: boolean
}

/** A slot an undone exception freed, and the floor of the row put back there. */
interface FreedSlot {
  readonly link: LinkRow
  readonly floor: SharingFloor
}

/**
 * Where the occurrence that stands at `originalStartAt` in `stored` stands once
 * a run has changed its series to `next`: at its own instant, else on its own
 * date, else at the nearest session beside it. Read as a sharing choice for it
 * is (`mapChoices`), but of the sessions beside its date only one is its own.
 */
function placesUnder(
  stored: PlannedSeries,
  next: PlannedSeries,
  originalStartAt: Date,
  seriesSlot = BASE_SLOT,
): readonly Date[] {
  const place = {
    id: stored.id,
    visibility: null,
    locationHidden: false,
    descriptionHidden: false,
    hiddenBlockIds: [],
    originalStartAt,
    timeZone: stored.timeZone ?? DEFAULT_TIME_ZONE,
    seriesSlot,
    onRule: false,
    heldDates: [],
  }
  const startsOf = (onRule: boolean): Date[] =>
    mapChoices(next, [{ ...place, onRule }])
      .get(place.id)!
      .map(({ startAt }) => startAt)
  const own = startsOf(false)
  if (own.length > 0) return own
  const apart = (at: Date): number => Math.abs(at.getTime() - originalStartAt.getTime())
  return startsOf(true)
    .sort((a, b) => apart(a) - apart(b))
    .slice(0, 1)
}

/**
 * The exceptions a full read no longer lists under a master it does list
 * (cybond-specs#62): the provider sends no cancellation for one, so an
 * occurrence put back in its place, or a deleted one restored, just stops being
 * listed. `restored` tells whether the occurrence is back at its slot. The list
 * leaves out an exception that was and is before its window, so one from before
 * it says something only by a row standing inside it, which the person has not
 * edited: the move was undone or the occurrence deleted, and the row is stale
 * either way. A day's margin covers an all-day date read in two zones.
 */
function undoneChildren(items: readonly Item[], state: SyncState): UndoneChild[] {
  const listed = new Set(items.map((item) => item.id))
  const masters = new Map(
    items
      .filter((item) => item.status !== 'cancelled' && isMaster(item))
      .map((item) => [item.id, item]),
  )
  const edge = expansionWindow(state.now).from.getTime() + MS_PER_DAY
  return [...state.links.values()].flatMap((link): UndoneChild[] => {
    if (link.kind !== 'override' && link.kind !== 'cancelled') return []
    if (!isLive(link) || listed.has(link.googleEventId)) return []
    const item = masters.get(link.recurringEventId!)
    const master = state.links.get(link.recurringEventId!)
    if (!item || !master || !isLive(master)) return []
    // A fallback master's expansion lists the occurrence and moves its row back.
    if (master.kind === 'fallback' && link.kind === 'override') return []
    // A changed master detaches from a fixed series, which stays whole.
    if (master.etag !== item.etag && state.series.get(master.seriesId!)?.fixed) return []
    if (link.originalStartAt!.getTime() >= edge) return [{ link, master, restored: true }]
    const row = link.eventId === null ? undefined : state.events.get(link.eventId)
    const stale = !row?.editedSinceSync && (row?.endAt?.getTime() ?? 0) >= edge
    return stale ? [{ link, master, restored: false }] : []
  })
}

/** An RDATE occurrence's link, which the import wrote itself (`RDATE_ETAG`). */
function isRdateLink(link: LinkRow): boolean {
  return link.kind === 'override' && link.etag === RDATE_ETAG
}

/** Google's id for a timed instance of `masterId` starting at `at`: `<masterId>_YYYYMMDDTHHMMSSZ`. */
function instanceIdOf(masterId: string, at: Date): string {
  return `${masterId}_${at.toISOString().replaceAll(/[-:]|\.\d{3}/g, '')}`
}

function isKnownKind(kind: string): kind is GoogleLinkKind {
  return ['event', 'series', 'override', 'instance', 'cancelled', 'fallback'].includes(kind)
}

/**
 * The fallback masters whose instances the caller must fetch before planning:
 * a new or changed master Cybond cannot repeat (the whole window), and an
 * unchanged one whose expansion falls behind the horizon (only the new days).
 * On a full list an unlisted master is not unchanged but gone, so it never slides.
 * A provider read in full on every run (`fullReads`) lists every live master, and
 * its etag need not change with one instance's: each is expanded whole, every run.
 */
export function fallbackExpansions(
  items: readonly GoogleEvent[],
  links: ReadonlyMap<string, LinkRow>,
  timeZone: string,
  now: Date,
  fullList = false,
  fullReads = false,
): FallbackExpansion[] {
  const { from, through } = expansionWindow(now)
  const out: FallbackExpansion[] = []
  const listed = new Set<string>()
  for (const item of normalise(items)) {
    if (item.status === 'cancelled' || !isMaster(item)) continue
    listed.add(item.id)
    if (mapGoogleRecurrence(item, timeZone).kind !== 'unsupported') continue
    const link = links.get(item.id)
    if (link && (!isLive(link) || (link.etag === item.etag && !fullReads))) continue
    out.push({ masterId: item.id, from, through, full: true })
  }
  if (fullList) return out
  for (const link of links.values()) {
    if (link.kind !== 'fallback' || !isLive(link) || listed.has(link.googleEventId)) continue
    const done = link.expandedThrough ?? from
    if (through.getTime() - done.getTime() < FALLBACK_SLIDE_MS) continue
    out.push({ masterId: link.googleEventId, from: done, through, full: false })
  }
  return out
}

/**
 * Whether the sync may change this event: upcoming (strictly after `now`, so
 * one starting at `now` has begun), pending and unfixed. The rule for both a
 * delete and an update; any other target stays as it is and its link detaches.
 */
function changeable(event: TargetEvent, now: Date): boolean {
  return (
    event.status === 'pending' &&
    !event.fixed &&
    event.startAt !== null &&
    event.startAt.getTime() > now.getTime()
  )
}

/**
 * The plain columns of a series' schedule a master sets (`seriesFields`).
 * Weekdays, start and end are compared on their own, its text not at all.
 */
const SCHEDULE_COLUMNS = [
  'freq',
  'dayOfMonth',
  'nthOrdinal',
  'nthWeekday',
  'month',
  'startMinutes',
  'durationMin',
  'timeZone',
  'importOffsetMin',
] as const satisfies readonly (keyof SeriesFields)[]

const sameInstant = (a: Date | null, b: Date | null): boolean => a?.getTime() === b?.getTime()

/** Whether a row already holds what a rewrite would write; false when its text was not read. */
const holdsFields = (row: TargetEvent, fields: EventFields): boolean =>
  row.title === fields.title &&
  row.description === fields.description &&
  row.location === fields.location &&
  row.allDay === fields.allDay &&
  sameInstant(row.startAt, fields.startAt ?? null) &&
  sameInstant(row.endAt, fields.endAt ?? null)

/** A list as an order-free key: the same members (null for none) read the same. */
const listKey = (list: readonly unknown[] | null): string =>
  JSON.stringify(list === null ? null : [...list].sort())

const sameList = (a: readonly unknown[] | null, b: readonly unknown[] | null): boolean =>
  listKey(a) === listKey(b)

/**
 * Whether a stored series still stands as a master with these fields and
 * EXDATEs (ISO) would import it (#909): the same schedule, start, end and
 * EXDATEs (the link's, as the sync last wrote them), its text aside, and no
 * looser than Google's private flag sets it. A schedule the person changed in
 * Cybond (a rule edit, an "All in series" move: `importOffsetMin`) reads as a
 * Google change, as it cannot be told apart from one without the etag a
 * deselect drops.
 */
function importedAs(
  series: SeriesRow,
  fields: SeriesFields & GooglePrivacy,
  storedExdates: unknown,
  exdates: readonly string[],
): boolean {
  return (
    (fields.visibility === undefined || series.visibility === 'private') &&
    SCHEDULE_COLUMNS.every((column) => series[column] === fields[column]) &&
    sameList(series.weekdays, fields.weekdays) &&
    sameInstant(series.until, fields.until) &&
    sameInstant(series.startsAt, fields.startsAt) &&
    Array.isArray(storedExdates) &&
    sameList(storedExdates, exdates)
  )
}

/**
 * Whether sync.ts must read the rows of any status and age at this child's slot
 * (#420), read conservatively from `applyItem` and `applyChild` below: every
 * child that may reach `seriesRowAt`, so its plan never turns on which other
 * children the run lists (#587). That is one with no link of its own here, or
 * with a live link (`active`) whose etag changed, bar an override Google did
 * not cancel, which is rewritten where it stands (a cancelled instance Google
 * restores looks up its slot again). A cancellation counts: it deletes only a
 * changeable row, but a held row at an earlier candidate, or beside the
 * changeable one, is the occurrence and keeps it. A plan test fails if a held
 * row at any candidate slot, single or several, moved or rewritten, changes
 * the plan of a child this leaves out (#577, #587).
 */
export function needsSlot(item: GoogleEvent, link: LinkRow | undefined): boolean {
  if (!link) return true
  if (link.state !== 'active' || link.etag === item.etag) return false
  return item.status === 'cancelled' || link.kind !== 'override'
}

/** What `inListedWindow` and `needsUidBackfill` read: a calendar's stored state. */
type StoredState = Pick<SyncState, 'links' | 'events' | 'series'>

/**
 * Whether a full list from `from` on would have held this link's item, so
 * its absence means Google deleted it. Google's list (`timeMin = from`,
 * masters unexpanded) holds a one-off starting in the window and any master
 * with an instance after `from`, however old its start: so a series with no
 * end, one ending at or after `from` or one holding a live RDATE link at or
 * after it (`runsFrom`, #778), and a fallback master with a live
 * `instance` link at or after `from` (a fallback link stores no end, so its
 * instance links stand in for one). Children retire with their master.
 */
function inListedWindow(
  link: LinkRow,
  state: StoredState,
  from: Date,
  countEdited = false,
): boolean {
  const at = (date: Date | null | undefined): boolean =>
    date !== null && date !== undefined && date.getTime() >= from.getTime()
  switch (link.kind) {
    case 'event': {
      // A row the person edited may have been moved away from Google's start,
      // which the link does not store, so its absence says nothing (#733).
      const target = state.events.get(link.eventId!)
      return (countEdited || target?.editedSinceSync !== true) && at(target?.startAt)
    }
    case 'series': {
      const series = state.series.get(link.seriesId!)
      return (
        series !== undefined &&
        runsFrom(series.until, storedRdates(state.links, link.googleEventId), from)
      )
    }
    case 'fallback':
      return hasInstanceFrom(state.links, link, from)
    default:
      return false
  }
}

/**
 * The live one-offs and masters a provider's full list leaves out though it
 * should hold them (cybond-specs#62), for the caller to ask about by id: a list
 * read while the calendar changes can miss an item, so its absence alone retires
 * nothing. A row edited here is asked about too, as the answer, unlike an
 * absence, does not depend on where the row stands.
 */
export function absentLinks(
  items: readonly GoogleEvent[],
  state: StoredState,
  now: Date,
): LinkRow[] {
  const { from } = expansionWindow(now)
  const listed = new Set(items.map((item) => item.id))
  return [...state.links.values()].filter(
    (link) =>
      !listed.has(link.googleEventId) && isLive(link) && inListedWindow(link, state, from, true),
  )
}

/**
 * Whether this run must list the calendar in full rather than from its token,
 * to backfill iCalUIDs (#377): some live link with no iCalUID (written before
 * #377) is one a full list would hold. It is bounded by the same rule the full
 * list retires by (`inListedWindow`): after one full list each such link was
 * either listed, so the plan fills its iCalUID (`uidFills`), or missing, so the
 * plan retires it and it is no longer live. Only Google listing a live event
 * with no iCalUID would ask again, so a calendar whose backfill list already ran
 * (`backfilled`, stored in its summary) never asks again (#736): otherwise every
 * run would list in full and read no adoption page. A link outside
 * the window, a child (it retires with its master) and a detached or suppressed
 * link never ask: no full list would fill or retire them, so asking would
 * repeat forever. They are still filled whenever a run lists their item.
 */
export function needsUidBackfill(state: StoredState, now: Date, backfilled?: boolean): boolean {
  if (backfilled === true) return false
  const { from } = expansionWindow(now)
  return [...state.links.values()].some(
    (link) => !link.icalUid && isLive(link) && inListedWindow(link, state, from),
  )
}

/**
 * Whether an empty full list would take events the calendar still holds away
 * from the person (cybond-specs#62): some live link is one the list would have
 * held. A provider that answers a broken read with an empty list looks the
 * same as an emptied calendar, so the run asks again before it believes it.
 */
export function holdsListed(state: StoredState, now: Date): boolean {
  const { from } = expansionWindow(now)
  return [...state.links.values()].some((link) => isLive(link) && inListedWindow(link, state, from))
}

/**
 * Whether this run must list the calendar in full to remap its fallback masters
 * (#756): the stored summary predates the current mapper (`MAPPER_VERSION`) and
 * some fallback master is still live, so the new mapper may now repeat it (its
 * etag is unchanged, so no delta would bring it). The batch stores the current
 * version, so it asks once per raise; a master the mapper still cannot repeat
 * stays a fallback and never asks again.
 */
export function needsRemap(state: StoredState, storedVersion: number | undefined): boolean {
  return (
    (storedVersion ?? 0) < MAPPER_VERSION &&
    [...state.links.values()].some((link) => link.kind === 'fallback' && isLive(link))
  )
}

interface Counts {
  created: number
  updated: number
  removed: number
  fallbackEvents: number
  fallbackMasters: number
}

/** A donor that is a deselect's release, of a kind this code knows (#377). */
function isDonor(link: DonorLink): boolean {
  return link.state === 'detached' && link.etag === DESELECTED_ETAG && isKnownKind(link.kind)
}

/** Oldest first: `created_at`, then id. */
function byAge(a: DonorLink, b: DonorLink): number {
  // Link ids are unique: two donors never tie on both.
  return a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1)
}

/** This calendar's links with the donors it takes, and the donor behind each taken item. */
export interface DonorMerge {
  readonly links: ReadonlyMap<string, LinkRow>
  readonly donated: ReadonlyMap<string, DonorLink>
}

/**
 * The links the plan reads (#377 move): this calendar's own link for an item
 * by its Google id first, else the oldest unused donor with the item's uid key
 * (`uidKeyOf`), keyed by this calendar's Google id and planned as an active
 * link of its own. A cancelled one-off or master takes none. A child (an
 * override, a cancelled slot or an expanded instance) takes one only when its
 * master is this calendar's own link, or takes a donor here too, from the same
 * calendar: so a child never moves without its series. `whole`: whether the
 * run listed every live item of a master's meeting (a full list, or its
 * iCalUID looked up), so an unlisted child of it is no Google exception.
 */
export function withDonors(
  items: readonly GoogleEvent[],
  expansions: readonly FetchedExpansion[],
  links: ReadonlyMap<string, LinkRow>,
  donors: readonly DonorLink[],
  timeZone: string,
  whole: (master: GoogleEvent) => boolean,
): DonorMerge {
  const merged = new Map(links)
  const donated = new Map<string, DonorLink>()
  const byKey = new Map<string, DonorLink[]>()
  const ordered = donors.filter(isDonor).sort(byAge)
  for (const donor of ordered) {
    const key = uidKeyOf(donor)
    if (key !== null) byKey.set(key, [...(byKey.get(key) ?? []), donor])
  }
  // An all-day child's original start is a bare date, read as midnight in a
  // calendar's own zone: a donor stored it in its calendar's zone, so the item
  // is also tried in each donor zone (#751). A timed one has one instant.
  const donorZones = new Set(
    ordered.flatMap((d) => (d.calendarTimeZone ? [d.calendarTimeZone] : [])),
  )
  const keysOf = (item: Item): string[] => {
    const zones = item.originalStartTime?.date ? [timeZone, ...donorZones] : [timeZone]
    return [
      ...new Set(zones.map((zone) => uidKey(item, zone)).filter((k): k is string => k !== null)),
    ]
  }
  const used = new Set<string>()
  const take = (item: Item, masterId: string | null): void => {
    if (merged.has(item.id)) return
    const master = masterId === null ? undefined : donated.get(masterId)
    if (masterId !== null && !master && !links.has(masterId)) return
    const donor = keysOf(item)
      .flatMap((key) => byKey.get(key) ?? [])
      .find((d) => !used.has(d.id) && (!master || d.calendarId === master.calendarId))
    if (!donor) return
    used.add(donor.id)
    donated.set(item.id, donor)
    merged.set(item.id, {
      ...donor,
      googleEventId: item.id,
      recurringEventId: masterId,
      state: 'active',
    })
  }
  const listed = normalise(items)
  for (const item of listed) {
    if (!item.recurringEventId && item.status !== 'cancelled') take(item, null)
  }
  for (const item of listed) if (item.recurringEventId) take(item, item.recurringEventId)
  for (const expansion of expansions) {
    for (const instance of normalise(expansion.instances)) take(instance, expansion.masterId)
  }
  // A listed master's RDATE links move with it (#756), whether the master moved
  // in this run or an earlier one: Google never lists an RDATE occurrence, so
  // each is taken by the master's iCalUID and the RDATE. Listed whole, an
  // unlisted one is the import's own RDATE link, so it is planned as one, its
  // row rewritten, never copied; a delta's may be a Google exception, so it
  // only holds its slot, unwritten, until a whole list moves it. A listed
  // child taken above keeps its own etag.
  for (const item of listed) {
    if (!isMaster(item)) continue
    const mapping = mapGoogleRecurrence(item, timeZone)
    if (mapping.kind !== 'series') continue
    for (const at of mapping.series.rdates) {
      const rdate: Item = {
        ...item,
        id: instanceIdOf(item.id, at),
        recurringEventId: item.id,
        originalStartTime: { dateTime: at.toISOString() },
      }
      if (merged.has(rdate.id)) continue
      take(rdate, item.id)
      const taken = merged.get(rdate.id)
      if (taken?.kind === 'override' && whole(item)) {
        merged.set(rdate.id, { ...taken, etag: RDATE_ETAG })
      }
    }
    // A moved-in fallback master that now maps takes its unlisted `instance`
    // links too (#773), each under this calendar's instance id, so `adoptRows`
    // adopts their rows instead of leaving them beside the series' own.
    const master = donated.get(item.id)
    if (master?.kind !== 'fallback') continue
    for (const donor of ordered) {
      const at = donor.originalStartAt
      if (used.has(donor.id) || donor.kind !== 'instance' || !at) continue
      if (donor.calendarId !== master.calendarId) continue
      if (donor.recurringEventId !== master.googleEventId) continue
      const id = instanceIdOf(item.id, at)
      if (merged.has(id)) continue
      used.add(donor.id)
      donated.set(id, donor)
      merged.set(id, { ...donor, googleEventId: id, recurringEventId: item.id, state: 'active' })
    }
  }
  return { links: merged, donated }
}

/**
 * Whether a run listed every live item of a master's meeting (`withDonors`):
 * a full list, or the master's iCalUID looked up (`wholeUids`).
 */
export function listedWhole(
  state: Pick<SyncState, 'fullList' | 'wholeUids'>,
): (master: GoogleEvent) => boolean {
  return (master) => state.fullList || (state.wholeUids?.has(master.iCalUID ?? '') ?? false)
}

/** Plans one sync run. Pure: every write is returned, none is made. */
export function planSync(input: SyncState): SyncPlan {
  const { now, timeZone } = input
  const merge = withDonors(
    input.items,
    input.expansions,
    input.links,
    input.donors ?? [],
    timeZone,
    listedWhole(input),
  )
  const links = new Map(merge.links)
  const state: SyncState = { ...input, links }
  const items = normalise(state.items)
  const plan: SyncPlan = {
    seriesInserts: [],
    seriesUpdates: [],
    seriesClears: [],
    seriesEnds: [],
    eventDeletes: [],
    eventInserts: [],
    eventUpdates: [],
    links: [],
    linkDeletes: [],
    linkDrops: [...(input.fullReads?.revived ?? [])],
    refills: [],
    uidFills: [],
    adoptions: [],
    instanceRetags: [],
    moves: [],
    generations: [],
    summary: { created: 0, updated: 0, removed: 0, fallbackEvents: 0, fallbackMasters: 0 },
    unknownKinds: 0,
    fallbackReasons: {},
  }
  const counts: Counts = { ...plan.summary }
  let unknownKinds = 0
  const written = new Map<string, LinkWrite>()
  /** Each listed item's iCalUID (the run's items and expanded instances), by Google id. */
  const uids = new Map<string, string>()
  for (const item of [...items, ...state.expansions.flatMap((e) => normalise(e.instances))]) {
    if (item.iCalUID) uids.set(item.id, item.iCalUID)
  }

  const write = (link: LinkWrite): void => {
    written.set(link.googleEventId, link)
  }
  /** The link as it stands after this run's writes so far. */
  const current = (id: string): LinkRow | LinkWrite | undefined =>
    written.get(id) ?? state.links.get(id)
  const linkWrite = (
    from: LinkRow | LinkWrite,
    changes: Partial<LinkWrite>,
    etag: string = from.etag,
  ): LinkWrite => ({
    googleEventId: from.googleEventId,
    kind: from.kind as GoogleLinkKind,
    state: from.state,
    eventId: from.eventId,
    seriesId: from.seriesId,
    recurringEventId: from.recurringEventId,
    originalStartAt: from.originalStartAt,
    etag,
    exdates:
      from.kind === 'series' && Array.isArray(from.exdates) ? (from.exdates as string[]) : [],
    expandedThrough: from.expandedThrough,
    icalUid: uids.get(from.googleEventId) ?? from.icalUid ?? null,
    ...changes,
  })
  const fresh = (
    googleEventId: string,
    kind: GoogleLinkKind,
    etag: string,
    changes: Partial<LinkWrite> = {},
  ): LinkWrite => ({
    googleEventId,
    kind,
    state: 'active',
    eventId: null,
    seriesId: null,
    recurringEventId: null,
    originalStartAt: null,
    etag,
    exdates: [],
    expandedThrough: null,
    icalUid: uids.get(googleEventId) ?? null,
    ...changes,
  })

  /** The link of this calendar that names each Cybond row, by event id. */
  const rowLinks = new Map<string, string>()
  for (const link of state.links.values()) {
    if (link.eventId !== null) rowLinks.set(link.eventId, link.googleEventId)
  }

  /**
   * The series' row at the first of `instants` (tried in order) that holds
   * one, leaving out a row another link names (#513): an override Google moved
   * there is its own link's to change. `ownId`'s link may name the row. Of
   * several rows at one instant, one the sync may not change (completed, fixed
   * or past) comes first (#420), and so does a checked-in one (#813): it holds
   * the slot, so a pending row dragged beside it is never deleted for an
   * override that would then be suppressed.
   */
  const seriesRowAt = (
    seriesId: string,
    instants: readonly Date[],
    ownId: string,
  ): TargetEvent | undefined => {
    const rows = [...state.events.values()].filter(
      (e) => e.seriesId === seriesId && (rowLinks.get(e.id) ?? ownId) === ownId,
    )
    for (const at of instants) {
      const here = rows.filter((e) => e.startAt?.getTime() === at.getTime())
      const row = here.find((e) => e.checkedIn === true || !changeable(e, now)) ?? here[0]
      if (row) return row
    }
    return undefined
  }

  /**
   * Deletes an event target when it is upcoming, pending and unfixed, and no
   * check-in names it (#813): a checked-in row stays, as a rebuild keeps it (#771).
   */
  const removeEvent = (eventId: string | null): boolean => {
    const event = eventId === null ? undefined : state.events.get(eventId)
    if (!event || plan.eventDeletes.includes(event.id)) return true
    if (event.checkedIn === true || !changeable(event, now)) return false
    plan.eventDeletes.push(event.id)
    counts.removed++
    return true
  }

  /**
   * An override Google moved onto another slot takes that instant alone, as
   * the first sync and a rebuild leave it (`keptStartAtMs`, #520, #525): every
   * loose occurrence of the series there goes (upcoming, pending, unfixed and
   * named by no link), whatever row stands beside it; a fixed or linked row,
   * the override's own included, stays.
   */
  const clearSlot = (seriesId: string, startAt: Date): void => {
    for (const row of state.events.values()) {
      if (row.seriesId !== seriesId || rowLinks.has(row.id)) continue
      if (row.startAt?.getTime() === startAt.getTime()) removeEvent(row.id)
    }
  }

  /**
   * Ends a series: its upcoming occurrences go, its past ones stay. A series
   * that already ended (`until` at or before `now`) is left as it is, so an
   * ended series never moves forward. False for a fixed one.
   */
  const endSeries = (seriesId: string | null): boolean => {
    const series = seriesId === null ? undefined : state.series.get(seriesId)
    if (!series) return true
    if (series.fixed) return false
    if (series.until !== null && series.until.getTime() <= now.getTime()) return true
    plan.seriesEnds.push(series.id)
    plan.seriesUpdates.push({ id: series.id, fields: { until: now } })
    counts.removed++
    return true
  }

  const clearSeries = (seriesId: string): void => {
    plan.seriesClears.push(seriesId)
  }

  /**
   * The series' upcoming rows its clear keeps (#771, #880):
   * named by no link, and completed, checked in or fixed, which is what the
   * clear's `status = 'pending'`, `noCheckIn()`, `fixed = false` and
   * `notLinked()` spare; not one this run deletes. The one notion of such a
   * kept row for both `applyRdates` and `keptStarts`; the occurrence read
   * lists every status, so a completed row holds its instant.
   */
  const clearKeptRows = (seriesId: string): TargetEvent[] =>
    [...state.events.values()].filter(
      (row) =>
        row.seriesId === seriesId &&
        row.startAt !== null &&
        row.startAt.getTime() > now.getTime() &&
        (row.status === 'completed' || row.checkedIn === true || row.fixed) &&
        !rowLinks.has(row.id) &&
        // Matters for `keptStarts` only: `applyRdates` runs before any child deletes a row.
        !plan.eventDeletes.includes(row.id),
    )

  /** The instants of those rows. */
  const clearKeptStarts = (seriesId: string): number[] =>
    clearKeptRows(seriesId).map((row) => row.startAt!.getTime())

  /**
   * Retires a gone master's live child links of `kinds` (bar the ones `keep`
   * holds): each one's event is deleted when it can be and `drop` allows, and
   * the link suppressed (a suppressed link holds no target, so a cancelled
   * slot drops its series id); otherwise the row stays and the link is detached.
   */
  const retireChildren = (
    masterId: string,
    kinds: readonly GoogleLinkKind[],
    drop = true,
    keep: (link: LinkRow) => boolean = () => false,
  ): void => {
    for (const link of state.links.values()) {
      if (link.recurringEventId !== masterId || !isLive(link)) continue
      if (!kinds.includes(link.kind as GoogleLinkKind) || keep(link)) continue
      write(
        drop && removeEvent(link.eventId)
          ? linkWrite(link, { ...DELETED, eventId: null, seriesId: null, releasedAt: now })
          : linkWrite(link, { state: 'detached' }),
      )
    }
  }

  /**
   * Retires a live link's target before the link changes kind or Google
   * deletes it. False when the target must stay (fixed, past or completed).
   * A fallback master retires only its `instance` links here: on a kind change
   * (series → fallback included) its `override` and `cancelled` links stay
   * active on purpose, for fallback expansion to reuse; `applyDelete` retires
   * them when Google later deletes the master.
   */
  const retire = (link: LinkRow): boolean => {
    switch (link.kind) {
      case 'series':
        return endSeries(link.seriesId)
      case 'fallback':
        retireChildren(link.googleEventId, ['instance'])
        return true
      case 'cancelled':
        return true
      default:
        return removeEvent(link.eventId)
    }
  }

  /** Inserts a pending Cybond row for an imported item; its id. */
  const insertEvent = (fields: EventFields, seriesId: string | null): string => {
    const id = state.newId()
    plan.eventInserts.push({
      id,
      userId: state.userId,
      seriesId,
      ...fields,
      status: 'pending',
      fixed: false,
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
      // A new override or RDATE row joins the check-in of a series the person tracks (#798).
      tracked: seriesId !== null && (state.series.get(seriesId)?.tracked ?? false),
      weeklyTarget: null,
      createdAt: now,
      updatedAt: now,
    })
    counts.created++
    return id
  }

  const createEvent = (
    item: Item,
    fields: EventFields,
    kind: 'event' | 'override' | 'instance',
    extra: Partial<LinkWrite> = {},
    seriesId: string | null = null,
  ): void => {
    const id = insertEvent(fields, seriesId)
    if (kind === 'instance') counts.fallbackEvents++
    write(fresh(item.id, kind, item.etag, { ...extra, eventId: id }))
  }

  /**
   * Rewrites a live event link's target, or detaches the link when the target
   * must stay (fixed, past or completed: `changeable`). A donor's row the
   * person edited since the sync last wrote it (#901) is left as they left it,
   * its link active with Google's etag, as this calendar's own edited row's
   * is: a later Google edit or cancel still reaches it. True when rewritten.
   */
  const updateEvent = (link: LinkRow, etag: string, fields: EventFields): boolean => {
    const event = state.events.get(link.eventId!)
    if (!event || !changeable(event, now)) {
      write(linkWrite(link, event ? { state: 'detached' } : DELETED, etag))
      return false
    }
    if (event.editedSinceSync === true && merge.donated.has(link.googleEventId)) {
      write(linkWrite(link, { keepsEdit: true }, etag))
      return false
    }
    plan.eventUpdates.push({ id: event.id, fields: { ...fields } })
    // An RDATE row is rewritten with its master, changed or not: only a change counts.
    if (etag !== RDATE_ETAG || !holdsFields(event, fields)) counts.updated++
    write(linkWrite(link, {}, etag))
    return true
  }

  /**
   * The slots an old fallback master's `instance` links hold once it becomes a
   * series (#756), by master id: each adopted row's original slot, and that of
   * an instance link with no live row. Where the links' rows stand is read
   * from the links themselves (`instanceRows`), on this run and every later one.
   */
  const heldSlots = new Map<string, Set<number>>()
  /** Instance links this run retags as overrides (#756): the same run's children read these. */
  const retagged = new Map<string, LinkWrite>()

  /**
   * Carries the slot of a converting fallback master's instance whose row the
   * person deleted (the link has an original start, its `event_id` went null
   * with the row, and no Google delete released it: an instance Google dropped
   * follows Google) into the series as a suppressed `override` (#765), which
   * every later run and a rule edit in Cybond hold (`instanceSlots`,
   * `importedSkipSlots`), so a rebuild never fills it again. An active link
   * goes through the upsert, the same run's children reading it; a suppressed
   * or detached one through its own UPDATE (`instanceRetags`), since the upsert
   * never writes a link no longer active.
   */
  const keepDeleted = (link: LinkRow): void => {
    if (link.state !== 'active') {
      plan.instanceRetags.push(link.googleEventId)
      return
    }
    const suppressed = linkWrite(link, { kind: 'override', ...DELETED })
    retagged.set(link.googleEventId, suppressed)
    write(suppressed)
  }

  /**
   * The rows a master's stored `instance` links point at, none this run has
   * deleted so far (#756, #904): on the adoption run, the rows it adopts and
   * the off-rule ones it keeps; on every later run, the kept ones, whose links
   * stay `instance` links, detached. A kept row never joins the series, so the
   * series' own read never sees it: its start is held from here (`keptStarts`,
   * `applyRdates`), or a row the person moved onto a slot of the rule gets a
   * twin beside it, after any later rule edit too.
   */
  const instanceRows = (masterId: string): TargetEvent[] =>
    [...state.links.values()].flatMap((link) => {
      if (link.kind !== 'instance' || link.recurringEventId !== masterId) return []
      const row = link.eventId === null ? undefined : state.events.get(link.eventId)
      return row && !plan.eventDeletes.includes(row.id) ? [row] : []
    })

  /** The original slots of a master's children this run lists. */
  const listedSlots = (masterId: string): Set<number> =>
    new Set(
      items.flatMap((item) => {
        const original = instantOf(item.originalStartTime, timeZone)
        return item.recurringEventId === masterId && original ? [original.getTime()] : []
      }),
    )

  /**
   * The original slots of a master's listed children and of its stored
   * `override` and `cancelled` links, the import's own RDATE links only with
   * `withRdates`, and the slots its adopted `instance` rows hold (`heldSlots`).
   * A link this run drops holds none (#1116): its RDATE is gone, so a rule that
   * covers the same start fills it.
   * A detached `instance` link holds its slot on every later run too: its row
   * is the person's, wherever they moved it, and stands in for the slot (#898).
   */
  const instanceSlots = (masterId: string, withRdates: boolean): Set<number> => {
    const slots = new Set<number>([...(heldSlots.get(masterId) ?? []), ...listedSlots(masterId)])
    for (const link of state.links.values()) {
      const slotKind =
        link.kind === 'override' ||
        link.kind === 'cancelled' ||
        (link.kind === 'instance' && link.state === 'detached')
      if (!slotKind || link.recurringEventId !== masterId || !link.originalStartAt) continue
      if (plan.linkDeletes.includes(link.googleEventId)) continue
      if (withRdates || !isRdateLink(link)) slots.add(link.originalStartAt.getTime())
    }
    return slots
  }

  /** The instants a released series of the master's meeting still fills (`releasedKept`, #735). */
  const releasedStarts = (item: Item): Iterable<number> =>
    (item.iCalUID && state.releasedKept?.get(item.iCalUID)) || []

  /**
   * Slots of a series master that Google does not hold (EXDATEs, cancelled and
   * moved instances), and the ones a released series' kept rows fill (#735).
   */
  const skipSlots = (item: Item, mapped: MappedGoogleSeries): Set<number> => {
    const slots = instanceSlots(item.id, true)
    for (const exdate of mapped.exdates) slots.add(exdate.getTime())
    for (const at of releasedStarts(item)) slots.add(at)
    return slots
  }

  /** A master's title, description and location, as its series and RDATE rows hold them. */
  const masterText = (item: Item): Pick<SeriesFields, 'title' | 'description' | 'location'> => ({
    title: clip(item.summary?.trim(), MAX_TITLE_LENGTH) ?? UNTITLED,
    description: clip(item.description, MAX_DESCRIPTION_LENGTH),
    location: clip(item.location, MAX_LOCATION_LENGTH),
  })

  const seriesFields = (item: Item, mapped: MappedGoogleSeries): SeriesFields => {
    const rule = mapped.rule
    return {
      ...masterText(item),
      freq: rule.freq,
      weekdays: rule.freq === 'weekly' ? [...rule.weekdays] : null,
      dayOfMonth: 'dayOfMonth' in rule ? rule.dayOfMonth : null,
      nthOrdinal: 'nthOrdinal' in rule ? rule.nthOrdinal : null,
      nthWeekday: 'nthWeekday' in rule ? rule.nthWeekday : null,
      month: rule.freq === 'yearly' ? rule.month : null,
      startMinutes: mapped.startMinutes,
      durationMin: mapped.durationMin,
      timeZone: mapped.timeZone,
      until: mapped.until,
      startsAt: mapped.startsAt,
      // Google's own frame: a move made in Cybond since is undone, so its
      // skipped slots need no offset any more (#474).
      importOffsetMin: 0,
    }
  }

  /**
   * The series sync.ts plans, each told where its linked rows stand at the end
   * of the run (`keptStarts`), when every item has been applied.
   */
  const generations: Omit<SeriesGeneration, 'keptStartAtMs'>[] = []

  /**
   * Asks sync.ts for a series' occurrences over the rule-edit window, skipping
   * Google's missing slots. Called after `applyRdates`, so the slot of an RDATE
   * link this run drops is no longer skipped (#1116).
   */
  const generate = (
    series: PlannedSeries,
    item: Item,
    mapped: MappedGoogleSeries,
    rebuild: boolean,
  ): void => {
    const fixedDays = skippedDays(
      series.timeZone,
      item.iCalUID ? state.releasedFixed?.get(item.iCalUID) : undefined,
    )
    const spans = item.iCalUID ? state.releasedSpans?.get(item.iCalUID) : undefined
    generations.push({
      series: { ...series, generatedThrough: null },
      window: ruleEditWindow(now, series),
      skipStartAtMs: skipSlots(item, mapped),
      ...(fixedDays && { skipLocalDays: fixedDays }),
      ...(spans && { keptAllDaySpans: spans }),
      rebuild,
    })
  }

  const createSeries = (item: Item, mapped: MappedGoogleSeries, fallback?: LinkRow): void => {
    const id = state.newId()
    const row: PlannedSeries = {
      id,
      userId: state.userId,
      color: null,
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
      tracked: false,
      weeklyTarget: null,
      details: [],
      fixed: false,
      remindMinutesBefore: null,
      usesGear: false,
      generatedThrough: null,
      dayVariants: [],
      mergedIntoId: null,
      slots: [],
      ...seriesFields(item, mapped),
    }
    if (fallback) adoptRows(item, mapped, row, fallback.etag !== item.etag)
    plan.seriesInserts.push(row)
    counts.created++
    write(
      fresh(item.id, 'series', item.etag, {
        seriesId: id,
        exdates: mapped.exdates.map((d) => d.toISOString()),
      }),
    )
    applyRdates(item, mapped, id)
    generate(row, item, mapped, false)
  }

  /** An RDATE occurrence's end: as long as the series' slots, from `at`. */
  const rdateEnd = (mapped: MappedGoogleSeries, at: Date): Date => {
    const wall = zonedWallClock(mapped.timeZone, at)
    return slotEnd(mapped.timeZone, wall, wall.hour, wall.minute, mapped.durationMin, at)
  }

  /** An RDATE occurrence's row: the master's text, at `at`, as long as the series' slots. */
  const rdateFields = (item: Item, mapped: MappedGoogleSeries, at: Date): EventFields => ({
    ...masterText(item),
    ...googlePrivacy(item),
    startAt: at,
    endAt: rdateEnd(mapped, at),
    allDay: false,
  })

  /**
   * A stored fallback master that now maps to a series (#756) keeps its
   * instances' rows, so a row with user data (check-ins hang off its id) is
   * never deleted and imported again. Each live `instance` link's row at a
   * slot Google holds (the rule's, bar an EXDATE, or an RDATE) joins the
   * series (`adoptions`), whatever its status or age, and is never moved: one
   * exactly where the series puts it (its end too, unless the master changed
   * since it was stored, `edited`: the same edit may have changed its length),
   * untouched since the sync and no listed child's, in a full list (one a delta
   * leaves out may be a text-only Google exception: only a full list says its
   * text is the master's), becomes a plain occurrence (its link goes; an RDATE
   * one takes an RDATE link under Google's instance id) and, when `edited` and
   * the row is still `changeable`, takes the master's text and the slot's end,
   * as Google shows it; any other an override (its link retagged, keeping its
   * row, original start and etag). A delta that lists such a master with a row
   * to adopt is listed again in full first (`needsAdoptionList`). A row off
   * the rule goes as a gone master's instance does, or stays with its link
   * detached when it must (`changeable`) or the person edited it, a donor's
   * too (#901). Every adopted row's original slot, and that of a link with no
   * live row, are held (`heldSlots`), so neither generation nor `applyRdates`
   * fills them; where each row of those links stands is held too
   * (`instanceRows`), an off-rule kept one's included (#904).
   */
  const adoptRows = (
    item: Item,
    mapped: MappedGoogleSeries,
    series: PlannedSeries,
    edited: boolean,
  ): void => {
    const held = new Set<number>()
    heldSlots.set(item.id, held)
    const hold = (at: Date | null): void => {
      if (at) held.add(at.getTime())
    }
    const listed = new Set(items.map((i) => i.id))
    const exdates = new Set(mapped.exdates.map((d) => d.getTime()))
    const rdates = new Set(mapped.rdates.map((d) => d.getTime()))
    /** Where the series' occurrence at `at` ends, or undefined when the series has none there. */
    const slotEndAt = (at: Date): Date | undefined => {
      if (rdates.has(at.getTime())) return rdateEnd(mapped, at)
      if (at < mapped.startsAt || exdates.has(at.getTime())) return undefined
      const window = { from: at, to: new Date(at.getTime() + 1) }
      return generateSeriesSeeds({ series, window }).find(
        (seed) => seed.startAt.getTime() === at.getTime(),
      )?.endAt
    }
    for (const link of state.links.values()) {
      if (link.recurringEventId !== item.id || link.kind !== 'instance') continue
      const at = link.originalStartAt
      const row = link.eventId === null ? undefined : state.events.get(link.eventId)
      if (link.state !== 'active' || !row) {
        hold(at)
        if (at && link.eventId === null && !link.releasedAt) keepDeleted(link)
        continue
      }
      const end = at && slotEndAt(at)
      if (!at || !end) {
        write(
          !row.editedSinceSync && removeEvent(row.id)
            ? linkWrite(link, { ...DELETED, eventId: null, releasedAt: now })
            : linkWrite(link, { state: 'detached' }),
        )
        continue
      }
      hold(at)
      plan.adoptions.push({ eventId: row.id, seriesId: series.id })
      // Unlisted in a full list, a row on its slot the person left is Google's
      // unmodified instance: when the master changed, its end is the new one.
      const sameEnd = row.endAt?.getTime() === end.getTime()
      const exact =
        state.fullList &&
        !listed.has(link.googleEventId) &&
        !row.editedSinceSync &&
        !row.allDay &&
        row.startAt?.getTime() === at.getTime() &&
        (sameEnd || edited)
      if (!exact) {
        const mark = row.editedSinceSync ? ({ keepsEdit: true } as const) : {}
        const override = linkWrite(link, { kind: 'override', ...mark })
        retagged.set(link.googleEventId, override)
        write(override)
      } else if (rdates.has(at.getTime())) {
        const id = instanceIdOf(item.id, at)
        if (id !== link.googleEventId) plan.linkDeletes.push(link.googleEventId)
        write(linkWrite(link, { googleEventId: id, kind: 'override' }, RDATE_ETAG))
      } else {
        plan.linkDeletes.push(link.googleEventId)
      }
      // The row is the new series' occurrence: counted with it, not as an update.
      if (exact && edited && changeable(row, now)) {
        const times = sameEnd ? {} : { startAt: at, endAt: end }
        const fields = { ...masterText(item), ...googlePrivacy(item), ...times }
        plan.eventUpdates.push({ id: row.id, fields, adoption: true })
      }
    }
  }

  /**
   * A series master's RDATE occurrences (#756). Each one after `now` is a row
   * in the series with an `override` link under Google's instance id and
   * `RDATE_ETAG`, so generation never fills its slot and a later Google
   * exception of it rewrites it as any override. One a listed child or a stored
   * exception of the master holds is that item's; one a row the
   * rebuild keeps stands on is that row's (`clearKeptStarts`, #771), as is one a
   * released series' kept row fills (`releasedStarts`, #735). A stored RDATE link is
   * rewritten from the master (a target-less one marked suppressed, a detached
   * or suppressed one left), and one Google dropped goes with its row, or is
   * detached when the row must stay, or suppressed when the person deleted the
   * row, so a rule that now covers the start never brings it back (#1116). One
   * a child listed in this run holds is that child's to rewrite. A past one is
   * never touched, nor one an adopted fallback instance holds (`adoptRows`),
   * nor one a row of the master's `instance` links stands on (`instanceRows`,
   * #904).
   */
  const applyRdates = (item: Item, mapped: MappedGoogleSeries, seriesId: string): void => {
    const held = instanceSlots(item.id, false)
    for (const row of instanceRows(item.id)) if (row.startAt) held.add(row.startAt.getTime())
    for (const at of clearKeptStarts(seriesId)) held.add(at)
    for (const at of releasedStarts(item)) held.add(at)
    for (const at of mapped.rdates) {
      if (at.getTime() <= now.getTime() || held.has(at.getTime())) continue
      const id = instanceIdOf(item.id, at)
      const prior = current(id)
      if (!prior) {
        const eventId = insertEvent(rdateFields(item, mapped, at), seriesId)
        const extra = { recurringEventId: item.id, originalStartAt: at }
        write(
          fresh(id, 'override', RDATE_ETAG, { ...extra, eventId, icalUid: item.iCalUID ?? null }),
        )
      } else if (isRdateLink(prior) && prior.state === 'active') {
        if (prior.eventId === null) write(linkWrite(prior, DELETED))
        else updateEvent(prior, RDATE_ETAG, rdateFields(item, mapped, at))
      }
    }
    const wanted = listedSlots(item.id)
    for (const at of mapped.rdates) wanted.add(at.getTime())
    for (const link of state.links.values()) {
      if (link.recurringEventId !== item.id || !isRdateLink(link) || link.state !== 'active')
        continue
      if (wanted.has(link.originalStartAt?.getTime() ?? Number.NaN)) continue
      if (link.eventId === null) write(linkWrite(link, DELETED))
      else if (removeEvent(link.eventId)) plan.linkDeletes.push(link.googleEventId)
      else write(linkWrite(link, { state: 'detached' }))
    }
  }

  /** The series this run rewrites from Google: `state.series` still holds their old rule. */
  const rewrittenSeries = new Set<string>()

  /** Whether a changed master rewrites its series, a donor's only when its schedule changed (#909). */
  const rewrites = (link: LinkRow, series: SeriesRow, item: Item, mapped: MappedGoogleSeries) =>
    !merge.donated.has(link.googleEventId) ||
    !importedAs(
      series,
      { ...seriesFields(item, mapped), ...googlePrivacy(item) },
      link.exdates,
      mapped.exdates.map((d) => d.toISOString()),
    )

  /**
   * Rewrites a linked series from its master: clears its upcoming loose
   * occurrences, rebuilds it and takes Google's text, or detaches the link of
   * a fixed one. A donor series (#909) whose schedule and EXDATEs are still
   * the ones it was imported with (`importedAs`) is Google's unchanged series,
   * as far as the move can tell (a deselect drops the etag): it stays as the
   * person left it, title and edited occurrences included, as this calendar's
   * own series does while its etag is unchanged; only its link and RDATEs move,
   * and Google's private flag reaches its override rows (`holdPrivate`).
   */
  const updateSeries = (link: LinkRow, item: Item, mapped: MappedGoogleSeries): void => {
    const current = state.series.get(link.seriesId!)
    if (!current || current.fixed) {
      write(linkWrite(link, current ? { state: 'detached' } : DELETED, item.etag))
      return
    }
    const fields = { ...seriesFields(item, mapped), ...googlePrivacy(item) }
    const exdates = mapped.exdates.map((d) => d.toISOString())
    const rewritten = rewrites(link, current, item, mapped)
    if (rewritten) {
      rewrittenSeries.add(current.id)
      clearSeries(current.id)
      plan.seriesUpdates.push({ id: current.id, fields })
      counts.updated++
    }
    write(linkWrite(link, { exdates }, item.etag))
    applyRdates(item, mapped, current.id)
    if (rewritten) generate({ ...current, ...fields }, item, mapped, true)
  }

  /**
   * A master (recurrence) that is new or changed. A kind change retires the old
   * target through `retire`, so a series that becomes a fallback keeps its
   * `override` and `cancelled` links active until the master is deleted. A
   * fallback master that now maps to a series keeps its rows (`adoptRows`).
   */
  const applyMaster = (item: Item, link: LinkRow | undefined): void => {
    const mapping = mapGoogleRecurrence(item, timeZone)
    if (link && mapping.kind === 'series' && link.kind === 'series') {
      updateSeries(link, item, mapping.series)
      return
    }
    if (link && mapping.kind === 'unsupported' && link.kind === 'fallback') {
      applyFallback(item, link, mapping.reason)
      return
    }
    if (link?.kind === 'fallback' && mapping.kind === 'series') {
      createSeries(item, mapping.series, link)
      return
    }
    if (link && !retire(link)) {
      write(linkWrite(link, { state: 'detached' }, item.etag))
      return
    }
    if (mapping.kind === 'series') {
      // The person's own series stands for it (#415): its children, finding
      // no active master, are never imported either.
      if (!link && matchesSeries(item, mapping.series)) {
        write(fresh(item.id, 'series', item.etag, MATCH))
        return
      }
      createSeries(item, mapping.series)
    } else applyFallback(item, undefined, mapping.reason)
  }

  /** A new master matches an unlinked series of the person's on the first sync (#415). */
  const matchesSeries = (item: Item, mapped: MappedGoogleSeries): boolean =>
    state.firstSync &&
    state.seriesMatches !== undefined &&
    state.seriesMatches.size > 0 &&
    state.seriesMatches.has(seriesMatchKey(seriesFields(item, mapped)))

  const applyFallback = (
    item: Item,
    link: LinkRow | undefined,
    reason: RruleUnsupportedReason,
  ): void => {
    const reasons = plan.fallbackReasons
    reasons[reason] = (reasons[reason] ?? 0) + 1
    const expansion = state.expansions.find((e) => e.masterId === item.id)
    write(
      fresh(item.id, 'fallback', item.etag, {
        expandedThrough: expansion?.through ?? link?.expandedThrough ?? null,
      }),
    )
    counts.fallbackMasters++
  }

  /** A one-off (no recurrence, not an instance) that is new or changed. */
  const applyOneOff = (item: Item, link: LinkRow | undefined): void => {
    const fields = eventFields(item, timeZone)
    if (fields === null) return
    if (link && link.kind === 'event') {
      updateEvent(link, item.etag, fields)
      return
    }
    if (link && !retire(link)) {
      write(linkWrite(link, { state: 'detached' }, item.etag))
      return
    }
    const matched =
      state.firstSync && !link && state.matches.get(matchKey(fields.title, fields.startAt!))
    if (matched) {
      write(fresh(item.id, 'event', item.etag, MATCH))
      return
    }
    createEvent(item, fields, 'event')
  }

  /**
   * Google deleted a one-off or a master (`etag`: the deleted item's, or the
   * link's own). A deleted series or fallback master takes its overrides and
   * cancelled slots with it (a fallback one its instances too, through
   * `retire`), here rather than by each child, so the order Google lists them in
   * never matters; a fixed series stays whole, so its children's rows stay too.
   * An ended series' link is detached (its past rows stay) and released (#377):
   * it holds none of the meeting's upcoming rows, so it no longer owns the item,
   * and a copy in another calendar (a move in Google) comes in there: that
   * calendar's next run adopts it (sync.ts), since its delta never lists the
   * unchanged copy it skipped again.
   */
  const applyDelete = (link: LinkRow, etag: string): void => {
    const removed = retire(link)
    if (link.kind === 'series' || link.kind === 'fallback')
      retireChildren(link.googleEventId, ['override', 'cancelled'], removed)
    if (!removed) {
      write(linkWrite(link, { state: 'detached' }, etag))
      return
    }
    if (link.kind === 'series') {
      write(linkWrite(link, { state: 'detached', releasedAt: now }, etag))
      return
    }
    write(linkWrite(link, { ...DELETED, eventId: null, releasedAt: now }, etag))
  }

  /**
   * The stored RDATE link of `masterId` at `original` that a child Google lists
   * under another id takes over (#756): the link is deleted and its row goes
   * on under the child's id, so the occurrence is never imported twice. Null
   * when that link is not active (its row is held or gone): the child's own
   * link is written suppressed, and nothing else changes.
   */
  const takeRdateLink = (
    item: Item,
    masterId: string,
    original: Date,
  ): LinkRow | null | undefined => {
    const taken = [...state.links.values()].find(
      (l) =>
        isRdateLink(l) &&
        l.recurringEventId === masterId &&
        l.originalStartAt?.getTime() === original.getTime() &&
        !written.has(l.googleEventId) &&
        !plan.linkDeletes.includes(l.googleEventId),
    )
    if (!taken) return undefined
    if (taken.state !== 'active') {
      const extra = { recurringEventId: masterId, originalStartAt: original }
      write(fresh(item.id, 'override', item.etag, { ...extra, ...MATCH }))
      return null
    }
    plan.linkDeletes.push(taken.googleEventId)
    return { ...taken, googleEventId: item.id }
  }

  /** An instance of a master (an override, a cancellation, or a fallback instance). */
  const applyChild = (item: Item, masterId: string, stored: LinkRow | undefined): void => {
    const master = current(masterId)
    if (!master || master.state !== 'active') return
    const original = instantOf(item.originalStartTime, timeZone)
    const cancelled = item.status === 'cancelled'
    if (master.kind === 'fallback') {
      applyInstance(item, masterId, stored, original)
      return
    }
    if (master.kind !== 'series' || master.seriesId === null) return
    const seriesId = master.seriesId
    const taken = stored || !original ? undefined : takeRdateLink(item, masterId, original)
    if (taken === null) return
    const link = stored ?? taken
    if (link && !cancelled && link.kind === 'override') {
      // Only a move clears the new start: a loose row the person put beside
      // the override in Cybond stays through an edit that leaves it in place.
      const from = state.events.get(link.eventId!)?.startAt?.getTime()
      const fields = eventFields(item, timeZone)
      if (!fields || !updateEvent(link, item.etag, fields)) return
      if (fields.startAt!.getTime() !== from) clearSlot(seriesId, fields.startAt!)
      return
    }
    if (link && !retire(link)) {
      write(linkWrite(link, { state: 'detached' }, item.etag))
      return
    }
    // The occurrence stands where the series' rows stand: moved by any "All in
    // series" move since Google last wrote it (#496), where the moved rule
    // generates it or, on a DST night, where the move's SQL put it (#504), and
    // last where the series' rule as it stands now generates on that day, for
    // a rule edit made in Cybond (#570). Not when this run rewrites the series
    // from Google: its stored rule is the old one, and a row there (a fixed one
    // the clear keeps) is not the occurrence, however Google batched the two.
    // The link keeps Google's own instant. Another link's row is never the
    // occurrence (#513).
    const series = state.series.get(seriesId)
    const starts = rewrittenSeries.has(seriesId) ? movedSeriesStarts : seriesOccurrenceStarts
    const at = !original ? [] : series ? starts(series, original) : [original]
    const atSlot = seriesRowAt(seriesId, at, item.id)
    const slotFree = !atSlot || removeEvent(atSlot.id)
    const base = { recurringEventId: masterId, originalStartAt: original }
    if (cancelled) {
      write(fresh(item.id, 'cancelled', item.etag, { ...base, seriesId }))
      return
    }
    const fields = eventFields(item, timeZone)
    if (!slotFree || fields === null) {
      write(fresh(item.id, 'override', item.etag, { ...base, ...MATCH }))
      return
    }
    createEvent(item, fields, 'override', base, seriesId)
    clearSlot(seriesId, fields.startAt!)
  }

  /** One instance of a fallback master: a plain event of its own. */
  const applyInstance = (
    item: Item,
    masterId: string,
    link: LinkRow | undefined,
    original: Date | null,
  ): void => {
    if (item.status === 'cancelled') {
      if (link) applyDelete(link, item.etag)
      return
    }
    const fields = eventFields(item, timeZone)
    if (fields === null) return
    if (link) {
      updateEvent(link, item.etag, fields)
      return
    }
    const base = { recurringEventId: masterId, originalStartAt: original }
    // Matched as a one-off is (#415): the person's own event stands for it.
    if (state.firstSync && state.matches.has(matchKey(fields.title, fields.startAt!))) {
      write(fresh(item.id, 'instance', item.etag, { ...base, ...MATCH }))
      return
    }
    createEvent(item, fields, 'instance', base)
  }

  /** Routes one listed item: skip, suppress, or apply by its shape. */
  const applyItem = (item: Item): void => {
    const link = retagged.get(item.id) ?? state.links.get(item.id)
    if (link && !isKnownKind(link.kind)) {
      unknownKinds++
      return
    }
    if (link && !isLive(link)) {
      // A target-less link the sync has not marked yet (the person deleted the
      // Cybond row) is marked suppressed; a suppressed or detached one is never written.
      if (link.state === 'active') write(linkWrite(link, DELETED))
      return
    }
    // A fallback master the mapper now reads converts under an unchanged etag (#756).
    if (link && link.etag === item.etag && remappedFallback(item, link, timeZone) === null) return
    if (item.recurringEventId) {
      applyChild(item, item.recurringEventId, link)
    } else if (item.status === 'cancelled') {
      if (link) applyDelete(link, item.etag)
    } else if (isMaster(item)) {
      applyMaster(item, link)
    } else {
      applyOneOff(item, link)
    }
  }

  // Before the masters, so a series rewritten below fills the freed slots itself.
  // A row that must stay (fixed, completed, checked in or begun) stands for its
  // occurrence: its link is detached and goes on holding the slot.
  const unfilled: FreedSlot[] = []
  /**
   * The level the exception's own row stood at, which its series' row must not
   * loosen. An occurrence with no row, as a deleted one has none, comes back
   * private: its link does not tell what level it had.
   */
  const removedFloor = (link: LinkRow): SharingFloor => {
    const row = link.eventId === null ? undefined : state.occurrences?.get(link.eventId)
    return (row && floorOf(row)) ?? HIDDEN_FLOOR
  }
  /** Whether a link has `id` once the freed slots are filled, one that goes on holding its slot too. */
  const standsAfterFill = (id: string): boolean =>
    written.has(id) ||
    (!plan.linkDrops.includes(id) &&
      (links.has(id) || unfilled.some(({ link }) => link.googleEventId === id)))
  const undone = state.fullReads ? undoneChildren(items, state) : []
  for (const { link, restored } of undone) {
    if (!removeEvent(link.eventId)) {
      write(linkWrite(link, { state: 'detached' }))
      continue
    }
    links.delete(link.googleEventId)
    if (restored) unfilled.push({ link, floor: removedFloor(link) })
    else plan.linkDrops.push(link.googleEventId)
  }

  // Masters first, so their children find the link this run writes.
  const masters = items.filter((i) => !i.recurringEventId)
  const children = items.filter((i) => i.recurringEventId)
  for (const item of masters) applyItem(item)
  for (const item of children) applyItem(item)

  // A full read has no cancellation for an override kept since its master fell
  // back, so its instances tell when one is gone, as they do an `instance` link's.
  const expandedKinds: GoogleLinkKind[] = state.fullReads ? ['instance', 'override'] : ['instance']
  /**
   * Google's private flag on a master this run writes as an active series
   * (rebuilt, new, or a donor moved whole) reaches each row its override links
   * name, an adopted row's whether or not it is exact, over any level the
   * person set since: merged into this
   * run's update of the row, or its own `adoption` update, which leaves the
   * link as the plan wrote it. A row the sync may not change (`changeable`)
   * keeps its level, as a kept row does; an inserted override is private already.
   */
  const holdPrivate = (item: Item): void => {
    const master = written.get(item.id)
    if (master?.kind !== 'series' || master.state !== 'active') return
    const seriesId = master.seriesId!
    const rows = new Set<string>()
    for (const id of new Set([...state.links.keys(), ...written.keys()])) {
      const link = current(id)!
      if (link.kind !== 'override' || link.state !== 'active') continue
      if (link.recurringEventId === item.id && link.eventId !== null) rows.add(link.eventId)
    }
    for (const adoption of plan.adoptions) {
      if (adoption.seriesId === seriesId) rows.add(adoption.eventId)
    }
    for (const id of rows) {
      const index = plan.eventUpdates.findIndex((u) => u.id === id)
      const update = plan.eventUpdates[index]
      if (update) {
        plan.eventUpdates[index] = {
          ...update,
          fields: { ...update.fields, visibility: 'private' },
        }
        continue
      }
      const row = state.events.get(id)
      if (!row || !changeable(row, now) || row.visibility === 'private') continue
      plan.eventUpdates.push({ id, fields: { visibility: 'private' }, adoption: true })
    }
  }
  for (const item of masters) if (googlePrivacy(item).visibility) holdPrivate(item)

  for (const expansion of state.expansions) {
    const master = current(expansion.masterId)
    if (!master || master.kind !== 'fallback' || master.state !== 'active') continue
    if (!written.has(expansion.masterId)) {
      write(linkWrite(master, { expandedThrough: expansion.through }))
    }
    const seen = new Set<string>()
    for (const instance of normalise(expansion.instances)) {
      seen.add(instance.id)
      if (written.has(instance.id)) continue
      const stored = state.links.get(instance.id)
      const back = state.fullReads !== undefined && stored !== undefined && isReleased(stored)
      if (back) plan.linkDrops.push(instance.id)
      const link = back ? undefined : stored
      if (link && (!isLive(link) || link.etag === instance.etag)) continue
      applyInstance(
        instance,
        expansion.masterId,
        link,
        instantOf(instance.originalStartTime, timeZone),
      )
    }
    if (!expansion.full) continue
    retireChildren(expansion.masterId, expandedKinds, true, (link) => {
      const at = link.originalStartAt?.getTime() ?? Number.NaN
      return (
        seen.has(link.googleEventId) ||
        written.has(link.googleEventId) ||
        !(at >= expansion.from.getTime() && at < expansion.through.getTime())
      )
    })
  }

  // A full list (the first, or the one 410 resync) holds every live item in its
  // window: a live link missing from it was deleted on Google's side while the
  // token was expired, and retires exactly as a cancelled item does.
  // Not for a provider read in full every run: its list can miss an item, so the
  // caller asks for each missing one and lists a gone one as cancelled.
  if (state.fullList && !state.fullReads) {
    const listed = new Set(items.map((item) => item.id))
    const { from } = expansionWindow(now)
    for (const link of state.links.values()) {
      if (listed.has(link.googleEventId) || written.has(link.googleEventId)) continue
      if (isLive(link) && inListedWindow(link, state, from)) applyDelete(link, link.etag)
    }
  }

  /**
   * Where each series' linked rows stand once the batch has run (#475), by
   * series id, worked out once per plan: every pending row a link of this
   * calendar points at (`state.links`), which the series clear spares (as
   * `notLinked()` does), unless this run deletes it, at the start this run
   * moves it to; every override this run inserts into a series; and a rebuilt
   * series' kept rows (`clearKeptStarts`, #771: upcoming completed,
   * checked-in or fixed rows, of any status). The linked and inserted rows are
   * pending only, as a rule edit's `linkedStartsAfter` reads them. The plan of a series
   * reads the rows as removed, so it is told these instants and puts no new
   * occurrence on one. Also, of any status, the rows of the `instance` links of
   * each master this run writes as a series (`instanceRows`): an adopted row
   * (its event still has no series id in `state.events`, #756) and a kept
   * off-rule one (#904), neither of which the series' own read sees. A row this
   * run deletes holds nothing.
   */
  const keptStarts = (): Map<string, Set<number>> => {
    const moved = new Map(plan.eventUpdates.map((u) => [u.id, u.fields.startAt]))
    const deleted = new Set(plan.eventDeletes)
    const kept = new Map<string, Set<number>>()
    const keep = (seriesId: string | null | undefined, startAt: Date | null | undefined): void => {
      if (!seriesId || !startAt) return
      const starts = kept.get(seriesId) ?? new Set<number>()
      starts.add(startAt.getTime())
      kept.set(seriesId, starts)
    }
    for (const link of state.links.values()) {
      const event = link.eventId === null ? undefined : state.events.get(link.eventId)
      if (event?.status !== 'pending' || deleted.has(event.id)) continue
      keep(event.seriesId, moved.get(event.id) ?? event.startAt)
    }
    for (const row of plan.eventInserts) keep(row.seriesId, row.startAt)
    // A rebuilt series' checked-in and fixed rows, which its clear keeps (#771).
    for (const seriesId of plan.seriesClears) {
      for (const at of clearKeptStarts(seriesId)) keep(seriesId, new Date(at))
    }
    for (const master of written.values()) {
      if (master.kind !== 'series') continue
      for (const row of instanceRows(master.googleEventId))
        keep(master.seriesId, moved.get(row.id) ?? row.startAt)
    }
    return kept
  }

  /**
   * What a rebuilt series' clear leaves, by local day in both zones a Google
   * zone change spans, each time of the day on its own (cybond-specs#58): the
   * one its rows stand in (the stored series', which the change has not yet
   * replaced, as `skippedDays` keys them, #518) and the series' new one. The
   * new-zone days of the rows it keeps (`newZoneKeptDays`, `newZoneKeptSlots`)
   * and those of them on a day the new rule skips (`offRuleKept`), so no second
   * row of a time lands beside one whatever the new time, day or zone, and the
   * floor of its upcoming rows named by no link, the loose ones it removes and
   * the ones it keeps (`floors`, `newZoneFloors`), so no session written beside
   * them is looser than the person left them (`heldRows`).
   */
  const rebuildHolds = (
    series: PlannedSeries,
  ): Pick<
    SeriesGeneration,
    | 'floors'
    | 'storedTimeZone'
    | 'newZoneFloors'
    | 'freedFloors'
    | 'floorRows'
    | 'newZoneKeptDays'
    | 'newZoneKeptSlots'
    | 'offRuleKept'
  > => {
    // A rebuild is always of a stored series (`updateSeries`); a null zone there is UTC.
    const stored = state.series.get(series.id)!
    const storedTimeZone = stored.timeZone
    const since = state.fullReads?.since
    const choicesStored = since !== undefined && stored.createdAt >= since
    const floors = new Map<string, SharingFloor>()
    const newZoneFloors = new Map<string, SharingFloor>()
    const floorRows: FloorRow[] = []
    const slotOf = (row: TargetEvent): number => row.seriesSlot ?? BASE_SLOT
    const kept = clearKeptRows(series.id)
    const rebuild = generations.find((one) => one.series.id === series.id)
    /** Where the run removes `row` and writes none for it (`FloorRow.late`), and the link for that. */
    const lateRowOf = (row: TargetEvent, place: Date | undefined): LateRow | undefined => {
      if (kept.includes(row) || !isLate(series, rebuild, place)) return
      // A rebuilt series always has its master's link, which this run wrote or read.
      const master = [...written.values(), ...state.links.values()].find(
        (link) => link.kind === 'series' && link.seriesId === series.id,
      )!
      const masterId = master.googleEventId
      const slot = place ? providerSlotOn(series, place) : providerSlotOn(stored, row.startAt!)
      if (listedSlots(masterId).has(slot.getTime())) return
      const id = instanceIdOf(masterId, slot)
      if (standsAfterFill(id)) return
      const link = fresh(id, 'cancelled', HELD_ETAG, {
        seriesId: series.id,
        recurringEventId: masterId,
        originalStartAt: slot,
        icalUid: master.icalUid ?? null,
      })
      return { at: place ?? row.startAt!, link }
    }
    for (const row of state.events.values()) {
      if (row.seriesId !== series.id || rowLinks.has(row.id) || row.startAt === null) continue
      const at = row.startAt.getTime()
      if (at <= now.getTime()) continue
      const floor = floorOf(row)
      if (floor === null) continue
      const storedKey = dayTimeKey(dayOf(storedTimeZone, at), slotOf(row))
      const newZoneKey = dayTimeKey(dayOf(series.timeZone, at), slotOf(row))
      holdFloor(floors, storedKey, floor)
      holdFloor(newZoneFloors, newZoneKey, floor)
      const places = choicesStored ? placesUnder(stored, series, row.startAt, slotOf(row)) : []
      const own = choicesStored && {
        places: places.map((one) => one.getTime()),
        late: lateRowOf(row, places.at(-1)),
      }
      floorRows.push({ eventId: row.id, floor, storedKey, newZoneKey, ...own })
    }
    const held = (row: TargetEvent): KeptSlotStart => ({
      startAt: row.startAt!,
      slot: slotOf(row),
    })
    const allDay = kept.filter((row) => row.allDay).map((row) => row.startAt!.getTime())
    return {
      floors,
      storedTimeZone,
      newZoneFloors,
      freedFloors: freedFloors.get(series.id),
      floorRows,
      newZoneKeptDays: localDayKeys(series.timeZone, allDay),
      newZoneKeptSlots: kept.filter((row) => !row.allDay).map(held),
      offRuleKept: kept
        .filter((row) => !repeatsOnDayOf(series, row.startAt!.getTime(), slotOf(row)))
        .map(held),
    }
  }

  /** By rebuilt series, `freedFloors`. */
  const freedFloors = new Map<string, Map<number, SharingFloor>>()
  /**
   * Puts back the occurrence of a slot an undone exception freed, in a series
   * this run does not rebuild: upcoming, and with no row of the series on it.
   */
  const refill = (series: SeriesRow, starts: readonly Date[], floor: SharingFloor): void => {
    if (starts.some((at) => at.getTime() <= now.getTime())) return
    const moved = new Map(plan.eventUpdates.map((u) => [u.id, u.fields.startAt]))
    const standing = [...state.events.values()]
      .filter((row) => row.seriesId === series.id && !plan.eventDeletes.includes(row.id))
      .map((row) => moved.get(row.id) ?? row.startAt)
    const added = plan.eventInserts.filter((row) => row.seriesId === series.id)
    const taken = new Set(
      [...standing, ...added.map((row) => row.startAt)].map((at) => at?.getTime()),
    )
    if (starts.some((at) => taken.has(at.getTime()))) return
    // Two links can have held one slot, as a retimed exception gets a new id.
    const same = plan.refills.findIndex(
      (one) => one.series.id === series.id && one.starts[0]!.getTime() === starts[0]!.getTime(),
    )
    const prior = same === -1 ? undefined : plan.refills.splice(same, 1)[0]!.floor
    plan.refills.push({ series, starts, floor: prior ? stricterFloor(prior, floor) : floor })
  }
  /** Whether this run leaves the occurrence at `place` for the sweep, past what it generates. */
  const isLate = (
    series: PlannedSeries,
    rebuild: Pick<SeriesGeneration, 'window'> | undefined,
    place: Date | undefined,
  ): boolean => {
    // A generation stops short of its window's end, and none goes past the series'.
    const generated = rebuild
      ? rebuild.window.to.getTime() - 1
      : (series.generatedThrough?.getTime() ?? 0)
    const through = Math.min(generated, series.until?.getTime() ?? generated)
    return !place || place.getTime() > through
  }
  /**
   * Fills each freed slot once every item has been applied, on its series as
   * this run leaves it: by the series' own rebuild, or as a refill. Past the
   * part generated by then no row may stand, as the sweep that gets there would
   * make a second one, and the sweep would fill that slot at the series' level.
   * So the link goes on holding the slot, at the time the provider's rule has
   * that day: the sweep passes it (skip-slots.ts), and a later run finds it
   * undone again and fills it. So does the link of a slot with no session near it.
   */
  const fill = ({ link, floor }: FreedSlot): void => {
    const slot = link.originalStartAt!
    const masterId = link.recurringEventId!
    const drop = (): void => void plan.linkDrops.push(link.googleEventId)
    const master = current(masterId)
    const stored = master?.kind === 'series' ? state.series.get(master.seriesId!) : undefined
    if (!stored || master!.state !== 'active') return drop()
    const rebuild = generations.find((one) => one.rebuild && one.series.id === stored.id)
    const series = rebuild?.series ?? stored
    const places = placesUnder(stored, series, seriesOccurrenceStarts(stored, slot).at(-1)!)
    const place = places.at(-1)
    const own = rebuild && place ? providerSlotOn(series, place) : slot
    // Another exception this run lists there holds the slot.
    if (listedSlots(masterId).has(own.getTime())) return drop()
    const late = isLate(series, rebuild, place)
    if (late && own.getTime() > now.getTime()) {
      const isSame = own.getTime() === slot.getTime()
      if (link.etag === HELD_ETAG && isSame) return
      // A slot that moved with the rule takes the id its new time has, as a later
      // exception of another occurrence can have the old one.
      const googleEventId = isSame ? link.googleEventId : instanceIdOf(masterId, own)
      if (googleEventId !== link.googleEventId) drop()
      const held = { googleEventId, kind: 'cancelled', state: 'active', eventId: null } as const
      write(linkWrite(link, { ...held, seriesId: stored.id, originalStartAt: own }, HELD_ETAG))
      return
    }
    drop()
    if (late) return
    if (!rebuild) refill(stored, seriesOccurrenceStarts(stored, slot), floor)
    else {
      const floors = freedFloors.get(stored.id) ?? new Map<number, SharingFloor>()
      for (const at of places) {
        const prior = floors.get(at.getTime())
        floors.set(at.getTime(), prior ? stricterFloor(prior, floor) : floor)
      }
      freedFloors.set(stored.id, floors)
    }
  }
  for (const slot of unfilled) fill(slot)

  const kept = keptStarts()
  plan.links.push(...written.values())
  // A donor link the plan drops moves here first too (#773): the batch's drop
  // and adoption read this calendar's links only.
  for (const [googleEventId, donor] of merge.donated) {
    if (!written.has(googleEventId) && !plan.linkDeletes.includes(googleEventId)) continue
    const recurringEventId = state.links.get(googleEventId)!.recurringEventId
    plan.moves.push({
      linkId: donor.id,
      fromCalendarId: donor.calendarId,
      googleEventId,
      recurringEventId,
    })
  }
  // The backfill (#377): every stored link with no iCalUID yet takes its listed
  // item's, whether or not the run writes it, so a detached or suppressed link
  // the upsert leaves alone is filled too (sync.ts sends it as its own UPDATE).
  for (const link of state.links.values()) {
    const icalUid = uids.get(link.googleEventId)
    if (!link.icalUid && icalUid) plan.uidFills.push({ googleEventId: link.googleEventId, icalUid })
  }
  return {
    ...plan,
    adoptions: plan.adoptions.filter((a) => !plan.eventDeletes.includes(a.eventId)),
    generations: generations.map((g) => ({
      ...g,
      keptStartAtMs: kept.get(g.series.id) ?? new Set<number>(),
      ...(g.rebuild ? rebuildHolds(g.series) : {}),
    })),
    summary: { ...counts },
    unknownKinds,
  }
}
