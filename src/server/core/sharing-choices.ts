import { randomUUID } from 'node:crypto'
import { and, eq, exists, gt, inArray, is, isNotNull, ne, or, sql, SQL } from 'drizzle-orm'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, sessionSharingChoices } from '@/db/schema'
import { storedBlockShares, type DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import { DEFAULT_TIME_ZONE } from '@/lib/series-generation'
import {
  isNeighbour,
  levelOf,
  loosenChoices,
  mapChoices,
  originalSlot,
  type ChosenParts,
  type LoosenedRow,
  type NewSharingChoice,
  type OpenedParts,
  type SessionSharingChoice,
} from '@/lib/session-sharing'
import { isStricter, LOOSEST_FIRST } from '@/lib/sharing-strictness'
import { markedByHand } from '@/server/core/sharing-by-hand'
import { RDATE_ETAG } from '@/server/google-import/plan'
import { EVENT_ROW_COLUMNS, type EventRow } from '@/server/row-columns'
import { SERIES_STAMP } from '@/server/series-stamp'

// The sharing a person chooses for one session of a series Google Calendar
// knows (cybond-specs#64, docs/agents/google-import.md): what a save of theirs
// writes to `session_sharing_choices` beside the events it writes. A PLAIN
// module, never 'use server' and never client-reachable: it takes the caller's
// `userId` as an argument, and scopes every read and write to it. A save reads
// here first, and gets null when it records nothing, so it runs its own
// statement alone. Every read is before the save's first write.

type SeriesRow = typeof eventSeries.$inferSelect

/** The sharing fields a save sends for the sessions it names. */
export interface SentSharing {
  readonly visibility?: Visibility
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  readonly details?: readonly Pick<DetailBlock, 'id' | 'shared'>[]
  /** The blocks in `details` whose Shared the person changed: only these are chosen. */
  readonly detailsSharedChanged?: readonly string[]
}

/** What a save writes about choices, worked out from what it read. */
export interface ChoiceWrites {
  readonly userId: string
  readonly seriesIds: readonly string[]
  /** The events the save must have written for any of this to be stored. */
  readonly eventIds: readonly string[]
  readonly kept: readonly StoredChoice[]
  readonly gone: readonly string[]
  /** Each choice's row version when it was read, by id. */
  readonly versions: Readonly<Record<string, string>>
}

interface StoredChoice extends SessionSharingChoice {
  readonly seriesId: string
}

interface ReadChoice {
  readonly choice: StoredChoice
  readonly version: string
}

/** A session as the save found it; `parts` are what the save makes stricter on it. */
interface SavedRow extends LoosenedRow {
  readonly parts?: ChosenParts
}

/** The name `choiceStatements` reads the save's own UPDATE of `events` by. */
const SAVED = 'saved'

/** The parts `sent` shares again. */
function opensOf(sent: SentSharing): OpenedParts {
  return {
    visibility: sent.visibility,
    locationVisible: sent.locationVisible,
    descriptionVisible: sent.descriptionVisible,
    sharedBlockIds: changedBlocks(sent, true),
  }
}

/** The parts `sent` makes stricter, whatever the session has now. */
function partsOf(sent: SentSharing): ChosenParts {
  const { visibility = 'public' } = sent
  return {
    visibility: visibility === 'public' ? null : visibility,
    locationHidden: sent.locationVisible === false,
    descriptionHidden: sent.descriptionVisible === false,
    hiddenBlockIds: changedBlocks(sent, false),
  }
}

function changedBlocks(
  { details = [], detailsSharedChanged = [] }: SentSharing,
  shared: boolean,
): readonly string[] {
  return details
    .filter((block) => block.shared === shared && detailsSharedChanged.includes(block.id))
    .map(({ id }) => id)
}

/** Whether a save sends a part that can share a session it reaches more. */
export function sendsOpening(sent: SentSharing): boolean {
  return (
    (sent.visibility !== undefined && sent.visibility !== 'private') ||
    sent.locationVisible === true ||
    sent.descriptionVisible === true ||
    changedBlocks(sent, true).length > 0
  )
}

/** Whether a save sends any sharing part for the sessions it names. */
function sendsSharing(sent: SentSharing): boolean {
  return (
    sent.visibility !== undefined ||
    sent.locationVisible !== undefined ||
    sent.descriptionVisible !== undefined ||
    [true, false].some((shared) => changedBlocks(sent, shared).length > 0)
  )
}

/**
 * Those of `userId`'s series `which` keeps whose choices are recorded: an import
 * made or was linked to the series (`was_imported`), a Google link names it,
 * whatever its state, or choices are already stored for it. A disconnect can
 * free the link and leave the series and its choices, which still apply, so a
 * later save has to reach them. The last two count for a series from before the
 * column (migration 0069): it reads false until a write marks it.
 */
async function recordableSeries(userId: string, which: SQL): Promise<readonly SeriesRow[]> {
  const link = db
    .select({ id: googleEventLinks.id })
    .from(googleEventLinks)
    .where(
      and(
        eq(googleEventLinks.userId, eventSeries.userId),
        eq(googleEventLinks.seriesId, eventSeries.id),
        eq(googleEventLinks.kind, 'series'),
      ),
    )
  const stored = db
    .select({ id: sessionSharingChoices.id })
    .from(sessionSharingChoices)
    .where(
      and(
        eq(sessionSharingChoices.userId, eventSeries.userId),
        eq(sessionSharingChoices.seriesId, eventSeries.id),
      ),
    )
  return db
    .select()
    .from(eventSeries)
    .where(
      and(
        eq(eventSeries.userId, userId),
        which,
        or(eq(eventSeries.wasImported, true), exists(link), exists(stored)),
      ),
    )
}

async function readChoices(
  userId: string,
  seriesIds: readonly string[],
): Promise<readonly ReadChoice[]> {
  return db
    .select({
      choice: sessionSharingChoices,
      version: sql<string>`${sessionSharingChoices}.xmin::text`,
    })
    .from(sessionSharingChoices)
    .where(
      and(
        eq(sessionSharingChoices.userId, userId),
        inArray(sessionSharingChoices.seriesId, [...seriesIds]),
      ),
    )
}

/**
 * The events of `userId`'s that the event dialog offers "Keep private" for: a
 * private session of a recordable series, moved by Google (an override link) or
 * by the person (`movedFromAt`), with no level chosen for its original place.
 * For the owner's own pages only.
 */
export async function keepPrivateOffers(userId: string): Promise<ReadonlySet<string>> {
  const override = and(eq(googleEventLinks.kind, 'override'), ne(googleEventLinks.etag, RDATE_ETAG))
  const moved = await db
    .select({
      id: events.id,
      seriesId: events.seriesId,
      startAt: sql<Date>`${events.startAt}`.mapWith(events.startAt),
      movedFromAt: events.movedFromAt,
      seriesSlot: events.seriesSlot,
      linkOriginalStartAt: googleEventLinks.originalStartAt,
      linkEtag: googleEventLinks.etag,
    })
    .from(events)
    .leftJoin(
      googleEventLinks,
      and(eq(googleEventLinks.eventId, events.id), eq(googleEventLinks.userId, events.userId)),
    )
    .where(
      and(
        eq(events.userId, userId),
        eq(events.visibility, 'private'),
        isNotNull(events.seriesId),
        isNotNull(events.startAt),
        or(isNotNull(events.movedFromAt), override),
      ),
    )
  if (moved.length === 0) return new Set()
  const ids = moved.map(({ seriesId }) => seriesId!)
  const series = await recordableSeries(userId, inArray(eventSeries.id, ids))
  if (series.length === 0) return new Set()
  const read = await readChoices(
    userId,
    series.map(({ id }) => id),
  )
  const offered = series.flatMap((one) => {
    const places = moved
      .filter(({ seriesId }) => seriesId === one.id)
      .map((row) => ({ id: row.id, ...placedRow(one, row) }))
    const levels = read.flatMap(({ choice }) =>
      choice.seriesId === one.id && choice.visibility !== null ? [choice] : [],
    )
    const held = [...mapChoices(one, levels, places).values()].flat()
    const chosen = new Set(held.map(({ startAt }) => startAt.getTime()))
    return places.filter(({ originalStartAt }) => !chosen.has(originalStartAt.getTime()))
  })
  return new Set(offered.map(({ id }) => id))
}

/** The sharing columns of an event, with their types. */
const SHARED = {
  visibility: 'text',
  locationVisible: 'boolean',
  descriptionVisible: 'boolean',
  details: 'jsonb',
} as const

/** What `column` holds once the write set it, read before the write. */
function setValue(set: PgUpdateSetSource<typeof events>, key: keyof typeof SHARED): SQL {
  const column = events[key]
  const value = set[key]
  if (value === undefined) return sql`${column}`
  if (is(value, SQL)) return sql`${value}`
  const plain = key === 'details' ? JSON.stringify(value) : value
  return sql`${plain}::${sql.raw(SHARED[key])}`
}

/**
 * The sessions of `seriesIds` that are still to come or in `reached`, with the
 * sharing each has and what it has once a write sets `set`.
 */
async function readRows(
  userId: string,
  seriesIds: readonly string[],
  reached: SQL | undefined,
  now: Date,
  set: PgUpdateSetSource<typeof events> = {},
) {
  return db
    .select({
      id: events.id,
      seriesId: events.seriesId,
      startAt: sql<Date>`${events.startAt}`.mapWith(events.startAt),
      movedFromAt: events.movedFromAt,
      seriesSlot: events.seriesSlot,
      linkOriginalStartAt: googleEventLinks.originalStartAt,
      linkEtag: googleEventLinks.etag,
      reached: sql<boolean>`(${reached}) is true`,
      visibility: events.visibility,
      locationVisible: events.locationVisible,
      descriptionVisible: events.descriptionVisible,
      details: events.details,
      nextVisibility: sql<Visibility>`${setValue(set, 'visibility')}`,
      nextLocation: sql<boolean>`${setValue(set, 'locationVisible')}`,
      nextDescription: sql<boolean>`${setValue(set, 'descriptionVisible')}`,
      nextDetails: sql<unknown>`${setValue(set, 'details')}`,
    })
    .from(events)
    .leftJoin(
      googleEventLinks,
      and(eq(googleEventLinks.eventId, events.id), eq(googleEventLinks.userId, events.userId)),
    )
    .where(
      and(
        eq(events.userId, userId),
        inArray(events.seriesId, [...seriesIds]),
        isNotNull(events.startAt),
        or(gt(events.startAt, now), reached),
      ),
    )
}

interface ReadPlace {
  readonly startAt: Date
  readonly movedFromAt: Date | null
  readonly seriesSlot: number
  readonly linkOriginalStartAt: Date | null
  readonly linkEtag: string | null
}

function placedRow(series: SeriesRow, row: ReadPlace): LoosenedRow {
  const place = originalSlot(series, { ...row, extraDate: row.linkEtag === RDATE_ETAG })
  return { ...place, seriesSlot: row.seriesSlot, startAt: row.startAt }
}

const placeKey = (place: Pick<NewSharingChoice, 'originalStartAt' | 'seriesSlot'>): string =>
  `${place.originalStartAt.getTime()}/${place.seriesSlot}`

interface SettledChoices {
  readonly kept: readonly StoredChoice[]
  readonly gone: readonly string[]
}

/** The choices of one series after a save of `rows`: the ones to store, and the ids to remove. */
function settled(
  series: SeriesRow,
  read: readonly StoredChoice[],
  rows: readonly SavedRow[],
  now: Date,
): SettledChoices {
  const seriesId = series.id
  const { updates, inserts, deletes } = loosenChoices({
    rule: series,
    choices: read,
    rows,
    seriesLevel: levelOf({ ...series, details: storedBlockShares(series.details) }),
    filledThrough: series.generatedThrough,
    now,
  })
  const written = new Map<string, StoredChoice>()
  const write = (choice: SessionSharingChoice): void => {
    written.set(placeKey(choice), { ...choice, seriesId })
  }
  updates.forEach(write)
  // One that takes a removed choice's place is stored over it.
  for (const added of inserts) write({ ...added, id: randomUUID() })
  const left = new Map(
    read.filter(({ id }) => !deletes.includes(id)).map((choice) => [placeKey(choice), choice]),
  )
  for (const { originalStartAt, seriesSlot, onRule, parts } of rows) {
    if (parts === undefined) continue
    const key = placeKey({ originalStartAt, seriesSlot })
    const held = written.get(key) ?? left.get(key)
    const itself = originalStartAt.getTime()
    write({
      id: held?.id ?? randomUUID(),
      originalStartAt,
      seriesSlot,
      timeZone: held?.timeZone ?? series.timeZone ?? DEFAULT_TIME_ZONE,
      onRule: held?.onRule ?? onRule,
      // A looser level sent has already lowered the one held.
      visibility: parts.visibility ?? held?.visibility ?? null,
      locationHidden: parts.locationHidden || held?.locationHidden === true,
      descriptionHidden: parts.descriptionHidden || held?.descriptionHidden === true,
      hiddenBlockIds: [...new Set([...(held?.hiddenBlockIds ?? []), ...parts.hiddenBlockIds])],
      heldDates: (held?.heldDates ?? []).filter(
        (entry) => !isNeighbour(entry) || Date.parse(entry.startAt) !== itself,
      ),
    })
  }
  const taken = read.filter((choice) => written.has(placeKey(choice))).map(({ id }) => id)
  return { kept: [...written.values()], gone: deletes.filter((id) => !taken.includes(id)) }
}

function writesOf(
  userId: string,
  read: readonly ReadChoice[],
  changes: readonly SettledChoices[],
  saved: Pick<ChoiceWrites, 'seriesIds' | 'eventIds'>,
): ChoiceWrites | null {
  const kept = changes.flatMap((change) => change.kept)
  const gone = changes.flatMap((change) => change.gone)
  if (kept.length + gone.length === 0) return null
  const versions = Object.fromEntries(read.map(({ choice, version }) => [choice.id, version]))
  return { userId, ...saved, kept, gone, versions }
}

/**
 * What a save that sends `sent` for the events `ids` records: each part made
 * stricter is chosen for that session, even one it already has, and each part
 * shared again is no longer chosen. Null for a save with no sharing part, and
 * for sessions of no series whose choices are recorded (`recordableSeries`).
 */
async function chosenSharing(
  userId: string,
  ids: readonly string[],
  sent: SentSharing,
  now: Date,
): Promise<ChoiceWrites | null> {
  if (!sendsSharing(sent)) return null
  const named = and(eq(events.userId, userId), inArray(events.id, [...ids]))
  const own = db.select({ seriesId: events.seriesId }).from(events).where(named)
  const series = await recordableSeries(userId, inArray(eventSeries.id, own))
  if (series.length === 0) return null
  const seriesIds = series.map(({ id }) => id)
  const [read, rows] = await Promise.all([
    readChoices(userId, seriesIds),
    readRows(userId, seriesIds, inArray(events.id, [...ids]), now),
  ])
  const opens = opensOf(sent)
  const parts = partsOf(sent)
  const tightens =
    parts.visibility !== null ||
    parts.locationHidden ||
    parts.descriptionHidden ||
    parts.hiddenBlockIds.length > 0
  const changes = series.map((one) =>
    settled(
      one,
      read.flatMap(({ choice }) => (choice.seriesId === one.id ? [choice] : [])),
      rows
        .filter(({ seriesId }) => seriesId === one.id)
        .map((row) => ({
          ...placedRow(one, row),
          ...(row.reached ? { opens, ...(tightens ? { parts } : {}) } : {}),
        })),
      now,
    ),
  )
  const eventIds = rows.filter(({ reached }) => reached).map(({ id }) => id)
  return writesOf(userId, read, changes, { seriesIds, eventIds })
}

/** A write to a series' sessions, as its UPDATE sets it. */
export interface SessionsWrite {
  readonly seriesId: string
  readonly set: PgUpdateSetSource<typeof events>
  readonly rows: SQL | undefined
  /** The session the save names: it takes every part sent. */
  readonly named?: { readonly eventId: string; readonly sent: SentSharing }
}

/**
 * What a write to the whole series records: a session it really opens is no
 * longer held to the choices on the parts it opened. It records no new choice,
 * since the series itself carries a stricter level. Null when no session opens.
 */
export async function openedSharing(
  userId: string,
  { seriesId, set, rows: reached, named }: SessionsWrite,
  now: Date,
): Promise<ChoiceWrites | null> {
  const read = await readChoices(userId, [seriesId])
  if (read.length === 0) return null
  const [series] = await recordableSeries(userId, eq(eventSeries.id, seriesId))
  if (series === undefined) return null
  const rows = await readRows(userId, [seriesId], reached, now, set)
  const opened = rows.map((row) => {
    const place = placedRow(series, row)
    if (!row.reached) return { id: row.id, row: place }
    if (named !== undefined && row.id === named.eventId) {
      return { id: row.id, row: { ...place, opens: opensOf(named.sent) } }
    }
    const unshared = storedBlockShares(row.details).filter(({ shared }) => !shared)
    const sharedBlockIds = storedBlockShares(row.nextDetails)
      .filter(({ id, shared }) => shared && unshared.some((block) => block.id === id))
      .map(({ id }) => id)
    const opens: OpenedParts = {
      ...(isStricter(row.visibility, row.nextVisibility) ? { visibility: row.nextVisibility } : {}),
      locationVisible: row.nextLocation && !row.locationVisible,
      descriptionVisible: row.nextDescription && !row.descriptionVisible,
      sharedBlockIds,
    }
    const any =
      opens.visibility !== undefined ||
      opens.locationVisible === true ||
      opens.descriptionVisible === true ||
      sharedBlockIds.length > 0
    return { id: row.id, row: any ? { ...place, opens } : place }
  })
  const change = settled(
    series,
    read.map(({ choice }) => choice),
    opened.map(({ row }) => row),
    now,
  )
  const eventIds = opened.flatMap(({ id, row }) => ('opens' in row ? [id] : []))
  return writesOf(userId, read, [change], { seriesIds: [seriesId], eventIds })
}

/**
 * Stamps the series whose choices a save writes, first in its batch, so a
 * run that read them before it writes nothing (#386). In id order, as two saves
 * may name the same ones.
 */
function stampChosenSeries({ userId, seriesIds }: ChoiceWrites) {
  const inOrder = db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, [...seriesIds])))
    .orderBy(eventSeries.id)
    .for('update')
  return db
    .update(eventSeries)
    .set({ updatedAt: SERIES_STAMP })
    .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, inOrder)))
}

/** The stricter of the stored value and the one sent, for a choice written since the read. */
const stricterStored = {
  visibility: (): SQL => {
    const levels = LOOSEST_FIRST.filter((level) => level !== 'public').reverse()
    const whens = levels.map(
      (level) =>
        sql`when ${level} in (excluded.visibility, ${sessionSharingChoices.visibility}) then ${level}`,
    )
    return sql`case ${sql.join(whens, sql` `)} end`
  },
  blocks: (): SQL =>
    sql`(select coalesce(jsonb_agg(distinct one), '[]'::jsonb) from jsonb_array_elements(${sessionSharingChoices.hiddenBlockIds} || excluded.hidden_block_ids) as one)`,
}

/**
 * The statements that store `writes`, for the WITH of the save's own UPDATE,
 * which is named `saved` there: they write only when it wrote every event they
 * are for, so a save that is refused stores nothing. A choice another save
 * wrote since the read is never removed or loosened: it takes the stricter of
 * each part. They also mark each series as imported (`was_imported`), since only
 * such a series has choices: removing its last one then ends no record. The
 * batch already holds those series' rows.
 */
function choiceStatements({ userId, seriesIds, eventIds, ...change }: ChoiceWrites) {
  const table = sessionSharingChoices
  const saved = sql`(select count(*) from ${sql.identifier(SAVED)} where id in ${[...eventIds]} and series_id in ${[...seriesIds]}) = ${eventIds.length}`
  const asRead = sql`${table}.xmin::text = (${JSON.stringify(change.versions)}::jsonb ->> ${table.id}::text)`
  const held = sql`(case when ${asRead} then`
  const removed = db
    .delete(table)
    .where(and(eq(table.userId, userId), inArray(table.id, [...change.gone]), asRead, saved))
    .returning({ id: table.id })
  const rows = sql`jsonb_to_recordset(${JSON.stringify(change.kept)}::jsonb) as kept(id uuid, "seriesId" uuid, "originalStartAt" timestamptz, "timeZone" text, "seriesSlot" smallint, "onRule" boolean, visibility text, "locationHidden" boolean, "descriptionHidden" boolean, "hiddenBlockIds" jsonb, "heldDates" jsonb)`
  const stored = db
    .insert(table)
    .select(
      sql`select id, ${userId}, "seriesId", "originalStartAt", "timeZone", "seriesSlot", "onRule", visibility, "locationHidden", "descriptionHidden", "hiddenBlockIds", "heldDates", now(), now() from ${rows} where ${saved}`,
    )
    .onConflictDoUpdate({
      target: [table.seriesId, table.originalStartAt, table.seriesSlot],
      set: {
        onRule: sql`${held} excluded.on_rule else ${table.onRule} end)`,
        visibility: sql`${held} excluded.visibility else ${stricterStored.visibility()} end)`,
        locationHidden: sql`excluded.location_hidden or (${table.locationHidden} and not coalesce(${asRead}, false))`,
        descriptionHidden: sql`excluded.description_hidden or (${table.descriptionHidden} and not coalesce(${asRead}, false))`,
        hiddenBlockIds: sql`${held} excluded.hidden_block_ids else ${stricterStored.blocks()} end)`,
        heldDates: sql`${held} excluded.held_dates else ${table.heldDates} end)`,
        updatedAt: sql`now()`,
      },
      setWhere: eq(table.userId, userId),
    })
    .returning({ id: table.id })
  const marked = db
    .update(eventSeries)
    .set({ wasImported: true })
    .where(
      and(
        eq(eventSeries.userId, userId),
        inArray(eventSeries.id, [...seriesIds]),
        eq(eventSeries.wasImported, false),
        saved,
      ),
    )
    .returning({ id: eventSeries.id })
  return [
    db.$with('removed').as(removed),
    db.$with('stored').as(stored),
    db.$with('marked').as(marked),
  ] as const
}

/** The UPDATE of `events` a save runs, with what it records, in one statement; it returns the rows it wrote. */
export function withChoices(
  set: PgUpdateSetSource<typeof events>,
  where: SQL | undefined,
  writes: ChoiceWrites,
) {
  const saved = db
    .$with(SAVED)
    .as(db.update(events).set(set).where(where).returning(EVENT_ROW_COLUMNS))
  return db
    .with(saved, ...choiceStatements(writes))
    .select()
    .from(saved)
}

/** A save of single sessions the caller names. */
export interface SessionsSave {
  readonly ids: readonly string[]
  readonly set: PgUpdateSetSource<typeof events>
  readonly where: SQL | undefined
  /** The sharing it sends; null when the caller knows none of `ids` is in a series. */
  readonly sent: SentSharing | null
  /** Whether it changes what a block shares; the other parts are read from `set`. */
  readonly blocksChanged?: boolean
}

/**
 * Runs a save of single sessions with what it records, marks those it changes the
 * sharing of as set by hand (`markedByHand`), and returns the rows it wrote.
 */
export async function saveSessionsFor(
  userId: string,
  { ids, where, sent, blocksChanged, ...save }: SessionsSave,
  now: Date,
): Promise<EventRow[]> {
  const set = { ...save.set, ...markedByHand(save.set, blocksChanged) }
  const writes = sent && (await chosenSharing(userId, ids, sent, now))
  if (writes === null) return db.update(events).set(set).where(where).returning(EVENT_ROW_COLUMNS)
  const [, rows] = await db.batch([stampChosenSeries(writes), withChoices(set, where, writes)])
  return rows
}
