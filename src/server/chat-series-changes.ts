import { createHash } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries } from '@/db/schema'
import { alreadyDone, type AlreadyDone } from '@/lib/chat/already-done'
import {
  SERIES_LEFT_OUT_NOTES,
  hasConfirmedSeriesChange,
  holdsSeriesChange,
  seriesChangeCard,
  seriesConfirmListSchema,
  weekSeriesEntry,
  type ConfirmSeriesChangeResult,
  type ConfirmSeriesChangesResult,
  type SeriesCardDraft,
  type SeriesChangeCard,
  type SeriesChangeInput,
  type SeriesChangeProposal,
  type SeriesChangeRefusal,
  type SeriesChangeRequest,
  type SeriesChangeRow,
  type SeriesConfirmInput,
  type SeriesLeftOutReason,
  type WeekSeriesEntry,
} from '@/lib/chat/series-change'
import type { TurnRefs } from '@/lib/chat/turn-refs'
import { editedPlansOf } from '@/lib/edited-plans'
import { SERIES_FIXED } from '@/lib/fixed-refusals'
import {
  NOT_FOUND,
  SERIES_CHANGED,
  SERIES_MERGED,
  SERIES_TIMES_CHANGED,
  isFixedSessionInTheWay,
} from '@/lib/refusals'
import { reportError } from '@/lib/report-error'
import { countChatConfirm } from '@/server/chat-event-writes'
import { LIST_MERGE_RETRIES, countKeptOnEditFor, updateSeriesFor } from '@/server/core/series'
import { importedSeriesAmong } from '@/server/google-import/links'

// Cy's proposeSeriesChanges and its cards' Confirm (docs/agents/chat.md). A
// PLAIN module, never 'use server' and never client-reachable: `userId` is the
// chat turn's own person, or the session id the wrapper in
// src/server/actions/chat-action.ts read from auth(). A proposal writes nothing
// and shows the model no id. Confirm trusts nothing in a card: it reads the
// caller's own series again, refuses a fixed or merged one and one that is no
// longer as Cy saw it (its version differs), and the write is the core's own.
// It never opens the sharing of upcoming sessions (`upcomingSharing` unsent).

/** The caller's series, as the checks and its version read it. */
export interface StoredSeries extends SeriesChangeRow {
  readonly id: string
  readonly until: Date | null
}

/** `userId`'s own series among `ids` (id AND user_id), in one read, by id. */
async function readSeries(
  userId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, StoredSeries>> {
  if (ids.length === 0) return new Map()
  const rows: StoredSeries[] = await db
    .select({
      id: eventSeries.id,
      title: eventSeries.title,
      freq: eventSeries.freq,
      weekdays: eventSeries.weekdays,
      dayOfMonth: eventSeries.dayOfMonth,
      nthOrdinal: eventSeries.nthOrdinal,
      nthWeekday: eventSeries.nthWeekday,
      month: eventSeries.month,
      startMinutes: eventSeries.startMinutes,
      durationMin: eventSeries.durationMin,
      timeZone: eventSeries.timeZone,
      until: eventSeries.until,
      tracked: eventSeries.tracked,
      weeklyTarget: eventSeries.weeklyTarget,
      fixed: eventSeries.fixed,
      slots: eventSeries.slots,
      dayVariants: eventSeries.dayVariants,
      mergedIntoId: eventSeries.mergedIntoId,
    })
    .from(eventSeries)
    .where(and(inArray(eventSeries.id, [...ids]), eq(eventSeries.userId, userId)))
  return new Map(rows.map((row) => [row.id, row]))
}

/**
 * A digest of what Cy saw of the series. Of a day's own plan only that it has
 * one counts: a check-in may step the plan meanwhile.
 */
export function seriesVersion(row: StoredSeries): string {
  const seen = [
    row.title,
    row.freq,
    row.weekdays,
    row.dayOfMonth,
    row.nthOrdinal,
    row.nthWeekday,
    row.month,
    row.startMinutes,
    row.durationMin,
    row.timeZone,
    row.until?.toISOString() ?? null,
    row.tracked,
    row.weeklyTarget,
    row.fixed,
    row.slots.map((slot) => [
      slot.slot,
      slot.title ?? null,
      slot.startMinutes,
      slot.durationMin,
      slot.weekdays ?? null,
    ]),
    row.dayVariants.map((own) => [
      own.weekday,
      own.slot ?? null,
      own.title ?? null,
      own.startMinutes ?? null,
      own.durationMin ?? null,
      own.description ?? null,
      (own.details?.length ?? 0) > 0,
    ]),
  ]
  return createHash('sha256').update(JSON.stringify(seen)).digest('hex')
}

interface SeriesProposalOptions {
  readonly refs: TurnRefs
  /** The viewer's zone: a series on another clock says so. */
  readonly timeZone: string
  readonly now: Date
  /** The summaries of the cards confirmed in this chat's replayed history. */
  readonly confirmed: readonly string[]
  /** Set on a Retry of a cut-off reply. */
  readonly retry?: { readonly since: Date } | undefined
  /** The ids of the series the turn's earlier calls drew; this call adds its own. */
  readonly drawn: Set<string>
}

/** What the cards say of the stored sessions and links, by series id. */
interface SeriesFacts {
  readonly kept: ReadonlyMap<string, number>
  readonly imported: ReadonlySet<string | null>
}

function judged(
  row: StoredSeries | undefined,
  request: SeriesChangeRequest,
  { kept, imported }: SeriesFacts,
  { timeZone, now, confirmed, retry, drawn }: SeriesProposalOptions,
): SeriesCardDraft | SeriesLeftOutReason {
  if (row === undefined) return 'unknown'
  const card = seriesChangeCard(row, request, {
    timeZone,
    now,
    retry: retry !== undefined,
    kept: kept.get(row.id) ?? 0,
    imported: imported.has(row.id),
  })
  if (typeof card === 'string') return card
  if (drawn.has(row.id)) return 'drawn'
  return retry !== undefined && hasConfirmedSeriesChange(card, confirmed) ? 'confirmed' : card
}

/** Reasons that must not name the series the ref points at: it is not the one asked for. */
const UNNAMED_REASONS: ReadonlySet<SeriesLeftOutReason> = new Set(['unknown', 'mismatch'])

/**
 * One card per series `userId` can change as asked, and what was left out; an
 * error naming why when none is left. On a Retry, a call whose every change is
 * already made is answered as done.
 */
export async function proposeChatSeriesChanges(
  userId: string,
  { changes }: SeriesChangeInput,
  options: SeriesProposalOptions,
): Promise<SeriesChangeProposal | { readonly error: string } | AlreadyDone> {
  const asked = changes.map((request) => ({
    request,
    id: options.refs.series.idFor(request.ref) ?? '',
  }))
  const ids = asked.flatMap(({ id }) => (id === '' ? [] : [id]))
  const [rows, kept, imported] = await Promise.all([
    readSeries(userId, ids),
    countKeptOnEditFor(userId, ids),
    importedSeriesAmong(userId, ids),
  ])
  // No await from here on: a call beside this one sees what it drew.
  const cards: SeriesChangeCard[] = []
  const notes: string[] = []
  const leftOut: Record<string, string> = {}
  const zones: Record<string, string> = {}
  const reasons = new Set<SeriesLeftOutReason>()
  for (const { request, id } of asked) {
    const row = rows.get(id)
    const drawn = judged(row, request, { kept, imported }, options)
    if (typeof drawn === 'string') {
      const note = SERIES_LEFT_OUT_NOTES[drawn]
      reasons.add(drawn)
      leftOut[request.ref] = note
      notes.push(UNNAMED_REASONS.has(drawn) ? note : `${row!.title}: ${note}`)
      continue
    }
    const { zone, ...card } = drawn
    options.drawn.add(id)
    if (zone !== undefined) zones[request.ref] = zone
    cards.push({ seriesId: id, ...card, version: seriesVersion(row!) })
  }
  if (cards.length > 0) return { cards, notes, leftOut, zones }
  const why = Object.entries(leftOut).map(([ref, note]) => `${ref}: ${note}`)
  const text = ['No card drawn.', ...why].join(' ')
  const allDone = reasons.size === 1 && reasons.has('unchanged')
  return options.retry !== undefined && allDone ? alreadyDone(text) : { error: text }
}

/** The core's refusals that have a code of their own; any other text is a failure. */
const WRITE_REFUSALS: ReadonlyMap<unknown, SeriesChangeRefusal> = new Map([
  [NOT_FOUND, 'missing'],
  [SERIES_MERGED, 'merged'],
  [SERIES_FIXED, 'fixed'],
  [SERIES_CHANGED, 'changed'],
  [SERIES_TIMES_CHANGED, 'changed'],
])

const DONE: ConfirmSeriesChangeResult = Object.freeze({ done: true })

function written(result: object): ConfirmSeriesChangeResult {
  if (!('error' in result)) return DONE
  const sessions = editedPlansOf(result)
  if (sessions !== null) return { refused: 'edited_plans', sessions }
  const { error } = result
  if (isFixedSessionInTheWay(error)) return { refused: 'blocked', message: error }
  // A schema refusal is an object of messages, never a sentence.
  if (typeof error === 'object') return { refused: 'invalid' }
  return { refused: WRITE_REFUSALS.get(error) ?? 'failed' }
}

/** The checks and the write of one card. A second Confirm finds the change stored: done. */
async function confirmOne(
  userId: string,
  { seriesId, version, changes, replaceEditedPlans }: SeriesConfirmInput,
): Promise<ConfirmSeriesChangeResult> {
  const row = (await readSeries(userId, [seriesId])).get(seriesId)
  if (row === undefined) return { refused: 'missing' }
  if (row.mergedIntoId !== null) return { refused: 'merged' }
  if (holdsSeriesChange(row, changes)) return DONE
  if (row.fixed) return { refused: 'fixed' }
  if (seriesVersion(row) !== version) return { refused: 'changed' }
  return written(
    await updateSeriesFor(
      userId,
      {
        id: seriesId,
        ...changes,
        expectedTime: { startMinutes: row.startMinutes, durationMin: row.durationMin },
        ...(replaceEditedPlans !== undefined && { replaceEditedPlans }),
      },
      LIST_MERGE_RETRIES,
      { unlessFixed: true },
    ),
  )
}

/**
 * Confirm on Cy's series cards, one or several, as `userId`. The limiter counts
 * the list once, before any read, failing closed. Each card is then checked and
 * written on its own, so one refusal or failure leaves the others standing.
 */
export async function confirmSeriesChanges(
  userId: string,
  input: unknown,
): Promise<ConfirmSeriesChangesResult> {
  const parsed = seriesConfirmListSchema.safeParse(input)
  if (!parsed.success) return { refused: 'failed' }
  if (!(await countChatConfirm(userId))) return { refused: 'failed' }
  const results: ConfirmSeriesChangeResult[] = []
  for (const item of parsed.data) {
    try {
      results.push(await confirmOne(userId, item))
    } catch (error) {
      reportError(error)
      results.push({ refused: 'failed' })
    }
  }
  return { results }
}

/**
 * The series behind a week's events, each once, in the order its first event
 * comes: what getWeekSchedule lists beside them. One merged into another takes
 * no change, so it is not listed.
 */
export async function listWeekSeries(
  userId: string,
  seriesIds: readonly (string | null)[],
  refs: TurnRefs,
): Promise<readonly WeekSeriesEntry[]> {
  const ids = [...new Set(seriesIds)].filter((id) => id !== null)
  const rows = await readSeries(userId, ids)
  return ids.flatMap((id) => {
    const row = rows.get(id)
    return row === undefined || row.mergedIntoId !== null
      ? []
      : [weekSeriesEntry(refs.series.refFor(id), row)]
  })
}
