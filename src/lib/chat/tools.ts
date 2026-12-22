import { tool, type JSONValue, type Tool } from 'ai'
import { z } from 'zod'
import { and, asc, eq, gte, lt } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'
import { zonedWeekBounds, zonedWeekBoundsForDay, type WeekBounds } from '@/lib/weekly-fit'
import { listTrackedSeries, toHabitToolSummary } from '@/lib/habits'
import { getSeriesForUser } from '@/server/queries/series'
import { getUserEvents } from '@/server/queries/events'
import { getCyGoals, getCyMeasure } from '@/server/queries/cy-goals'
import { applyCyTemplate, getCyTemplates } from '@/server/queries/cy-templates'
import { createEvent } from '@/server/actions/events'
import { CHAT_FIXED_REFUSAL, deleteChatEvent, updateChatEvent } from '@/server/chat-event-writes'
import { createEvents } from '@/server/actions/chat-mutations'
import { MAX_DETAIL_LINES_PER_EVENT, summarizeStoredDetails } from '@/lib/chat/detail-summary'
import { cleanModelDetails } from '@/lib/chat/model-details'
import {
  detailBlocksSchema,
  parseModelDetailBlocks,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import { getSharingDefaults } from '@/server/sharing-defaults'
import { syncAfterRead } from '@/server/google-import/on-read'
import { CHAT_ROUTE_MAX_DURATION_S } from '@/lib/chat/reply-pending'
import {
  CHAT_TOOL_DEFINITIONS,
  CHAT_TOOL_NAMES,
  type ChatToolName,
} from '@/lib/chat/tool-definitions'

export { CHAT_TOOL_NAMES, type ChatToolName }
import { reportMessage } from '@/lib/report-error'
import { localDateKey } from '@/lib/check-in-prompt'
import { buildMeasureProposal } from '@/lib/chat/measure-proposal'
import { contextClock, formatContextStart, type ContextClock } from '@/lib/chat/context-format'
import {
  targetMismatch,
  type EventTargetExpectation,
  type StoredEventTarget,
} from '@/lib/chat/event-target'
export type ChatToolSet = Record<ChatToolName, Tool>

type EventRow = (typeof events)['$inferSelect']

/**
 * One event as getWeekSchedule and the event mutation tools report it: built
 * field by field, never a row spread.
 */
export interface WeekScheduleEvent {
  readonly id: string
  readonly title: string
  /**
   * The start in the user's zone as its context line shows it (`YYYY-MM-DD HH:mm`
   * or `YYYY-MM-DD all day`), null when undated: what updateEvent and deleteEvent
   * take as `expectedStart` (cybond-specs#51), so the model never converts `startAt`.
   */
  readonly start: string | null
  readonly startAt: string | null
  readonly endAt: string | null
  readonly allDay: boolean
  readonly status: string
  readonly location: string | null
  readonly description: string | null
  readonly color: string | null
  readonly visibility: string
  readonly tracked: boolean
  readonly seriesId: string | null
  /** Fixed (cybond-specs#9): Cy plans around it and never moves, edits or deletes it. */
  readonly fixed: boolean
  /** One-line block summaries, capped, never the raw blocks. */
  readonly details: readonly string[]
}

type EventClock = Pick<ContextClock, 'formatDate' | 'formatTime'>

function toWeekScheduleEvent(row: EventRow, clock: EventClock): WeekScheduleEvent {
  return {
    id: row.id,
    title: row.title,
    start: row.startAt === null ? null : formatContextStart(row.startAt, row.allDay, clock),
    startAt: row.startAt?.toISOString() ?? null,
    endAt: row.endAt?.toISOString() ?? null,
    allDay: row.allDay,
    status: row.status,
    location: row.location,
    description: row.description,
    color: row.color,
    visibility: row.visibility,
    tracked: row.tracked,
    seriesId: row.seriesId,
    fixed: row.fixed,
    details: summarizeStoredDetails(row.details, MAX_DETAIL_LINES_PER_EVENT),
  }
}

interface ToolError {
  readonly error: string
}

/**
 * Re-validates a tool input's model-written `details` and returns the input
 * with the cleaned list (or untouched when it had none), or a tool error. A
 * block the model left unflagged takes `sharedDefault`.
 */
function withCleanDetails<T extends { readonly details?: unknown }>(
  input: T,
  sharedDefault: boolean,
): T | ToolError {
  const cleaned = cleanModelDetails(input.details, sharedDefault)
  if (!cleaned.ok) return { error: cleaned.error }
  return cleaned.details === undefined ? input : { ...input, details: cleaned.details }
}

function isToolError(value: object): value is ToolError {
  return 'error' in value
}

type EventActionResult = Awaited<ReturnType<typeof createEvent>>
interface EventToolData {
  readonly data: WeekScheduleEvent
}

/** An event action's result with its row replaced by the built shape; an error passes through. */
function toEventToolResult(
  result: EventActionResult,
  clock: EventClock,
): EventToolData | Exclude<EventActionResult, { data: unknown }> {
  return 'data' in result ? { data: toWeekScheduleEvent(result.data, clock) } : result
}

const NOT_FOUND: ToolError = { error: 'Not found' }
const NOT_SIGNED_IN: ToolError = { error: 'Not signed in' }
const MEASURE_NOT_FOUND: ToolError = { error: 'Measure not found' }
const TEMPLATE_NOT_FOUND: ToolError = { error: 'Template not found' }

/** Keys of a template proposal that only the card needs. */
const CARD_ONLY_KEYS: ReadonlySet<string> = new Set(['details', 'color'])

/** What the model reads of a `proposeEvent` result: the blocks and colour stay on the card. */
function slimProposalForModel(output: unknown): JSONValue {
  if (typeof output !== 'object' || output === null || !('details' in output)) {
    return output as JSONValue
  }
  const kept = Object.entries(output).filter(([key]) => !CARD_ONLY_KEYS.has(key))
  const blockCount = Array.isArray(output.details) ? output.details.length : 0
  return { ...(Object.fromEntries(kept) as Record<string, JSONValue>), blockCount }
}

const eventIdSchema = z.guid()

const BAD_WEEK_START: ToolError = { error: 'weekStart must be a date, e.g. 2026-06-07' }
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * The viewer-zone week holding `weekStart`: a bare `YYYY-MM-DD` is a day on
 * the viewer's own calendar, anything else an instant. Null when it is neither.
 */
function weekOf(weekStart: string, timeZone: string): WeekBounds | null {
  const date = DATE_ONLY.exec(weekStart)
  if (date !== null) {
    const [, year, month, day] = date
    return zonedWeekBoundsForDay(timeZone, {
      year: Number(year),
      month: Number(month) - 1,
      day: Number(day),
    })
  }
  const instant = new Date(weekStart)
  return Number.isNaN(instant.getTime()) ? null : zonedWeekBounds(instant, timeZone)
}

/** The caller's own row an updateEvent or deleteEvent call targets, as the check reads it. */
interface TargetRow extends StoredEventTarget {
  readonly fixed: boolean
  readonly details: unknown
}

/**
 * The caller's row the id points at, checked against the event the model
 * named (cybond-specs#51, `event-target.ts`), or a tool error: Not found when
 * the id is not the caller's, the mismatch naming the stored event, or the
 * fixed refusal. Nothing is written on any error. The write still carries the
 * fixed check in its own WHERE: read and write are two requests (neon-http has
 * no transactions), so an event fixed or edited in the app between them is
 * caught by that WHERE, not by this read.
 */
async function checkedTarget(
  userId: string,
  eventId: string,
  expected: EventTargetExpectation,
  timeZone: string,
): Promise<TargetRow | ToolError> {
  // `eventId` is a guid already: the tool validated it before this read.
  const [row] = await db
    .select({
      title: events.title,
      startAt: events.startAt,
      allDay: events.allDay,
      fixed: events.fixed,
      details: events.details,
    })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    .limit(1)
  if (row === undefined) return NOT_FOUND
  const mismatch = targetMismatch(row, expected, timeZone)
  if (mismatch !== null) return { error: mismatch }
  if (row.fixed) return { error: CHAT_FIXED_REFUSAL }
  return row
}

/**
 * The target's stored list with `added` appended, re-validated whole (caps,
 * unique ids, one exercise block), or a tool error. Cy sees only summaries,
 * so it may only append: a stored list that no longer parses is refused
 * rather than overwritten. A concurrent edit between the read and the write
 * can be overwritten (no transactions).
 */
function appendDetails(stored: unknown, added: readonly DetailBlock[]): DetailBlock[] | ToolError {
  // The same diagram repair stored reads apply (#96), so a plan whose only fault is a
  // now-invalid diagram still accepts an append, and the write stores the repaired list.
  const dropped: string[] = []
  const parsed = parseModelDetailBlocks(stored ?? [], (path) => dropped.push(path))
  if (!parsed.success) {
    return { error: "This event's stored details are invalid, so nothing can be added to them" }
  }
  // Reported like a stored read's drop (parseStoredDetails), so a repair leaves a trace.
  for (const path of dropped) {
    reportMessage(`Dropped an invalid diagram from stored details on event at ${path}`)
  }
  const merged = detailBlocksSchema.safeParse([...parsed.data, ...added])
  if (!merged.success) return { error: `Invalid details: ${z.prettifyError(merged.error)}` }
  return merged.data
}

/**
 * The user's shareDetailsByDefault, read once per tool call and only when the
 * model sent blocks (cybond-specs#8). `userId` is the route's session id.
 */
async function sharedDefaultFor(userId: string, hasBlocks: boolean): Promise<boolean> {
  return hasBlocks ? (await getSharingDefaults(userId)).shareDetails : false
}

/**
 * Chat tool factory. `userId` is the route's already-authenticated session id
 * (never client-supplied). It scopes the reads (getWeekSchedule, getHabits,
 * updateEvent's and deleteEvent's read of their target, and the user's
 * sharing default for model-written blocks) and is the identity of
 * updateEvent's and deleteEvent's writes, which go through
 * src/server/chat-event-writes.ts with the fixed check in the statement's own
 * WHERE (#257). `timeZone` is the viewer's validated zone (the route's
 * `getViewerTimeZone`, #85): getWeekSchedule and getHabits count weeks in it,
 * proposeMeasureEntry reads "today" in it, updateEvent and deleteEvent read
 * their target's start in it, and every reported event's `start` is written in
 * it (cybond-specs#51). createEvent and createEvents go
 * through a 'use server' action that re-derives identity from auth() itself;
 * the propose tools write nothing. Event mutation tools return the built
 * `WeekScheduleEvent` shape, never the action's raw rows. `requestStartedMs`
 * is when the chat request began: getWeekSchedule's Google sync ends its leases
 * at that request's deadline.
 */
export function buildChatTools(
  userId: string,
  timeZone: string,
  requestStartedMs: number,
): ChatToolSet {
  // Formats each reported event's `start` in the viewer's zone; its `now` is unused.
  const clock = contextClock(new Date(requestStartedMs), timeZone)
  const reported = (row: EventRow): WeekScheduleEvent => toWeekScheduleEvent(row, clock)
  return {
    // ── Data tools ──────────────────────────────────────────────────────────
    getWeekSchedule: tool({
      ...CHAT_TOOL_DEFINITIONS.getWeekSchedule,
      execute: async ({ weekStart }) => {
        const week = weekOf(weekStart, timeZone)
        if (week === null) return BAD_WEEK_START
        // cybond-specs#44: a Google import over an hour old syncs after the
        // response (`after()` holds in this streaming route), never awaited here.
        // `after()` dies with the chat request, so its leases end at that
        // request's deadline, however late in the reply the round starts (#407).
        syncAfterRead(userId, {
          startedMs: requestStartedMs,
          maxDurationS: CHAT_ROUTE_MAX_DURATION_S,
        })
        const { start, end } = week
        const weekEvents = await db
          .select()
          .from(events)
          .where(
            and(eq(events.userId, userId), gte(events.startAt, start), lt(events.startAt, end)),
          )
          .orderBy(asc(events.startAt))
        return { weekStart: start.toISOString(), events: weekEvents.map(reported) }
      },
    }),
    getHabits: tool({
      ...CHAT_TOOL_DEFINITIONS.getHabits,
      execute: async () => {
        const [series, allEvents] = await Promise.all([getSeriesForUser(userId), getUserEvents()])
        return listTrackedSeries(series, allEvents, new Date(), timeZone).map(toHabitToolSummary)
      },
    }),
    getGoals: tool({
      // No input: the query binds the session user, so there is no id to pass.
      ...CHAT_TOOL_DEFINITIONS.getGoals,
      execute: async () => (await getCyGoals()) ?? NOT_SIGNED_IN,
    }),
    getTemplates: tool({
      // No input: the read binds the session user, so there is no id to pass.
      ...CHAT_TOOL_DEFINITIONS.getTemplates,
      execute: async () => ({ templates: await getCyTemplates() }),
    }),
    // ── Display tools ───────────────────────────────────────────────────────
    showWeekCalendar: tool({
      ...CHAT_TOOL_DEFINITIONS.showWeekCalendar,
      execute: async (props) => props,
    }),
    showScheduleSuggestion: tool({
      ...CHAT_TOOL_DEFINITIONS.showScheduleSuggestion,
      execute: async (props) => props,
    }),
    showLifeBalance: tool({
      ...CHAT_TOOL_DEFINITIONS.showLifeBalance,
      execute: async (props) => props,
    }),
    // ── Propose tool ────────────────────────────────────────────────────────
    proposeAction: tool({
      ...CHAT_TOOL_DEFINITIONS.proposeAction,
      execute: async (props) => props,
    }),
    proposeEvent: tool({
      ...CHAT_TOOL_DEFINITIONS.proposeEvent,
      // Writes nothing: the card creates the event only when the user approves.
      // A template id resolves against the caller's own templates only, and
      // never reaches the card: it carries the blocks (fresh ids), colour and name.
      execute: async ({ templateId, ...props }) => {
        if (templateId === undefined) return props
        const template = await applyCyTemplate(templateId)
        if (template === null) return TEMPLATE_NOT_FOUND
        return {
          ...props,
          color: template.color,
          details: template.details,
          templateName: template.name,
        }
      },
      // The card gets the full output; the model gets only a slim shape, so the
      // blocks are not re-read (and paid for) on every later step of the loop.
      toModelOutput: ({ output }) => ({
        type: 'json',
        value: slimProposalForModel(output),
      }),
    }),
    proposeMeasureEntry: tool({
      ...CHAT_TOOL_DEFINITIONS.proposeMeasureEntry,
      execute: async (input) => {
        // The session-bound lookup: an id that is not the caller's reads as not found.
        const measure = await getCyMeasure(input.measureId)
        if (measure === null) return MEASURE_NOT_FOUND
        return buildMeasureProposal(measure, input, localDateKey(new Date(), timeZone))
      },
    }),
    // ── Mutation tools (only after [CONFIRM]) ───────────────────────────────
    createEvent: tool({
      ...CHAT_TOOL_DEFINITIONS.createEvent,
      execute: async (props) => {
        const sharedDefault = await sharedDefaultFor(userId, props.details !== undefined)
        const input = withCleanDetails(props, sharedDefault)
        return isToolError(input) ? input : toEventToolResult(await createEvent(input), clock)
      },
    }),
    createEvents: tool({
      ...CHAT_TOOL_DEFINITIONS.createEvents,
      execute: async (props) => {
        const sharedDefault = await sharedDefaultFor(
          userId,
          props.events.some((event) => event.details !== undefined),
        )
        const cleaned = []
        for (const [index, event] of props.events.entries()) {
          const input = withCleanDetails(event, sharedDefault)
          if (isToolError(input)) return { error: `Event ${index + 1}: ${input.error}` }
          cleaned.push(input)
        }
        const result = await createEvents({ ...props, events: cleaned })
        return 'data' in result ? { data: result.data.map(reported) } : result
      },
    }),
    updateEvent: tool({
      ...CHAT_TOOL_DEFINITIONS.updateEvent,
      // The expectations check the target and never reach the write.
      execute: async ({ addDetails, expectedTitle, expectedStart, ...fields }) => {
        // An invalid addition fails before any read of the event.
        const cleaned =
          addDetails === undefined
            ? undefined
            : cleanModelDetails(addDetails, await sharedDefaultFor(userId, true))
        if (cleaned !== undefined && !cleaned.ok) return { error: cleaned.error }
        if (!eventIdSchema.safeParse(fields.id).success) return NOT_FOUND
        const target = await checkedTarget(
          userId,
          fields.id,
          { expectedTitle, expectedStart },
          timeZone,
        )
        if (isToolError(target)) return target
        if (cleaned === undefined) {
          return toEventToolResult(await updateChatEvent(userId, fields), clock)
        }
        // A present raw list always cleans to a present list.
        const details = appendDetails(target.details, cleaned.details!)
        return isToolError(details)
          ? details
          : toEventToolResult(await updateChatEvent(userId, { ...fields, details }), clock)
      },
    }),
    deleteEvent: tool({
      ...CHAT_TOOL_DEFINITIONS.deleteEvent,
      execute: async ({ id, expectedTitle, expectedStart }) => {
        if (!eventIdSchema.safeParse(id).success) return NOT_FOUND
        const target = await checkedTarget(userId, id, { expectedTitle, expectedStart }, timeZone)
        return isToolError(target) ? target : deleteChatEvent(userId, id)
      },
    }),
  }
}

export function pickTools(all: ChatToolSet, names: readonly ChatToolName[]): Record<string, Tool> {
  return Object.fromEntries(names.map((n) => [n, all[n]]))
}
