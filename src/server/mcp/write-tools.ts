import { z } from 'zod'
import { localDateKey } from '@/lib/check-in-prompt'
import { SESSION_CHECK_IN_ERROR } from '@/lib/day-check-in'
import {
  DAY_RATINGS,
  FUTURE_DATE_ERROR,
  MAX_DAY_RATING,
  MIN_DAY_RATING,
  RATING_EDIT_DAYS_BACK,
  STALE_DATE_ERROR,
} from '@/lib/day-rating'
import { showsSomething } from '@/lib/mcp/untrusted-content'
import { MAX_DESCRIPTION_LENGTH, MAX_LOCATION_LENGTH, MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import {
  SERIES_DAYS_ERROR,
  SERIES_FIXED_ERROR,
  SERIES_PARTLY_DELETED,
  SERIES_VARIANT_DAYS_ERROR,
  SERIES_VARIANT_SLOT_ERROR,
} from '@/lib/schemas/event-bulk'
import { MAX_NOTE_LENGTH } from '@/lib/schemas/session-plan'
import {
  CHECK_IN_WINDOW_DAYS,
  CHECK_IN_WINDOW_ERROR,
  COMPLETED_DIDNT_ERROR,
  EVENT_NOT_FOUND,
  FIXED_DIDNT_ERROR,
  GOAL_DONE_CHECK_IN_ERROR,
  saveDayCheckInFor,
  type CheckInOptions,
  type SaveDayCheckInResult,
} from '@/server/core/check-ins'
import { setDayRatingFor, type SetDayRatingResult } from '@/server/core/day-ratings'
import {
  FIXED_EVENT_ERROR,
  GOAL_DONE_EVENT_ERROR,
  createEventFor,
  deleteEventFor,
  updateEventFor,
  type DeleteEventResult,
  type WriteOptions,
} from '@/server/core/events'
import {
  EVENT_UNTRUSTED_FIELDS,
  MAX_DATE_YEAR,
  MIN_DATE_YEAR,
  NOT_FOUND,
  toMcpEvent,
  type McpEvent,
} from '@/server/core/reads'
import {
  SERIES_FIXED,
  SERIES_MERGED,
  deleteSeriesFor,
  type DeleteSeriesResult,
} from '@/server/core/series'
import {
  NOT_IN_SERIES,
  NO_TIME,
  updateSeriesOccurrencesFor,
  type SeriesEditResult,
} from '@/server/core/series-edit'
import { getWriteTargetFor, type WriteTarget } from '@/server/core/write-guard'
import { identityOf, type McpActor, type McpScope } from '@/server/mcp/actor'
import {
  EVENT_OUTPUT,
  TEXT_RULE,
  UNTRUSTED_REMINDER,
  actorTimeZone,
  coreReply,
  dateInput,
  defineTool,
  idInput,
  storable,
  untrustedFieldsOutput,
  type McpTool,
  type ToolAnnotations,
  type ToolRefusal,
  type ToolReply,
} from '@/server/mcp/tool'

// The v1 MCP write tools (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable. Identity is
// `identityOf(actor)` and nothing else: no input schema has an identity key, and
// every schema is strict, so a key it does not name is refused before the
// core is called. The core's input is built key by key from the parsed
// arguments, never a spread of them.
//
// Fixed events need a person in the app. No schema here has a key that sets,
// clears or overrides the fixed flag, and no tool hands the core one. An
// update or a delete first reads whether it would touch a fixed row and
// refuses, and then passes `unlessFixed` so the write itself carries the same
// condition: an event fixed in the app after the read is still not touched.
// The same option keeps a delete from removing an active goal's done event
// (an archived goal protects nothing, #279). The
// options and refusals below are frozen: shared by every call, so no code
// that runs later can switch a guard off for all of them.

/** What an agent is told when its write would touch a fixed event. */
export const FIXED_EVENT_MESSAGE = 'That event is fixed. Change it in Cybond yourself.'
/**
 * What an agent is told when its delete would remove an active goal's done event. It
 * names no goal: the person sees which one in the app, and deletes there.
 */
export const GOAL_DONE_EVENT_MESSAGE =
  'That event marks a goal as done. Delete it in Cybond yourself.'
/** What a write answers when it fails for a reason that is not the caller's. */
export const WRITE_FAILED = 'Could not save that. Read it back before you try again.'

const UNLESS_FIXED: Readonly<WriteOptions> = Object.freeze({ unlessFixed: true })
/**
 * No person is at the screen: the save is held to the check-in window (a
 * `didnt` on an old event would hand it to the app's TTL delete) and may not
 * set a fixed event that is not tracked back to pending. See `CheckInOptions`.
 */
const UNATTENDED: Readonly<CheckInOptions> = Object.freeze({ unattended: true })
/**
 * The same, for a grant that may also change events (`cybond.write`): its
 * `didnt` may set a completed event back to pending, and its check-in may
 * land on a goal's done event, which changes that goal. Any other grant's may
 * do neither.
 */
const UNATTENDED_WITH_WRITE: Readonly<CheckInOptions> = Object.freeze({
  unattended: true,
  reopenCompleted: true,
  goalDoneEvent: true,
})
const FIXED_REFUSAL: Readonly<ToolRefusal> = Object.freeze({
  outcome: 'refused',
  message: FIXED_EVENT_MESSAGE,
})
const GOAL_DONE_REFUSAL: Readonly<ToolRefusal> = Object.freeze({
  outcome: 'refused',
  message: GOAL_DONE_EVENT_MESSAGE,
})
/** The scope that lets a grant change events. A check-in must not stand in for it. */
const WRITE_SCOPE: McpScope = 'cybond.write'
/** What a grant without `WRITE_SCOPE` hears when its `didnt` would reopen a completed event. */
export const REOPEN_SCOPE_MESSAGE = `This connection does not have the ${WRITE_SCOPE} permission, which marking an event that is done as not done needs. Reconnect Cybond and allow it, or ask the person to change it in the Cybond app.`
const REOPEN_REFUSAL: Readonly<ToolRefusal> = Object.freeze({
  outcome: 'refused',
  message: REOPEN_SCOPE_MESSAGE,
})
/**
 * What a grant without `WRITE_SCOPE` hears when its check-in, either answer,
 * would land on a goal's done event. It names no goal.
 */
export const GOAL_CHECK_IN_SCOPE_MESSAGE = `This connection does not have the ${WRITE_SCOPE} permission, which checking in an event that marks a goal as done needs. Reconnect Cybond and allow it, or ask the person to check in in the Cybond app.`
const GOAL_CHECK_IN_REFUSAL: Readonly<ToolRefusal> = Object.freeze({
  outcome: 'refused',
  message: GOAL_CHECK_IN_SCOPE_MESSAGE,
})

/** The core sentences that mean "a fixed row is in the way". All answer `FIXED_EVENT_MESSAGE`. */
const FIXED_SENTENCES: readonly string[] = Object.freeze([
  FIXED_EVENT_ERROR,
  SERIES_FIXED_ERROR,
  SERIES_FIXED,
])
/** The core sentences a write tool passes on as they are. Any other is a failure. */
const WRITE_REFUSALS: readonly string[] = Object.freeze([
  NOT_FOUND,
  NOT_IN_SERIES,
  NO_TIME,
  SERIES_DAYS_ERROR,
  SERIES_VARIANT_DAYS_ERROR,
  SERIES_VARIANT_SLOT_ERROR,
  EVENT_NOT_FOUND,
  SESSION_CHECK_IN_ERROR,
  CHECK_IN_WINDOW_ERROR,
  FIXED_DIDNT_ERROR,
  FUTURE_DATE_ERROR,
  STALE_DATE_ERROR,
  SERIES_MERGED,
])

type CoreResult<Data> = { data: Data } | { error: unknown }
type CoreData<Result> = Extract<Result, { data: unknown }>['data']

/** A write core's result as a tool reply: fixed text for a fixed row, known refusals as they are. */
function write<Data>(result: CoreResult<Data>): ToolReply<Data> {
  if ('error' in result && typeof result.error === 'string') {
    if (FIXED_SENTENCES.includes(result.error)) return FIXED_REFUSAL
    if (result.error === GOAL_DONE_EVENT_ERROR) return GOAL_DONE_REFUSAL
    // Only a grant without the write scope is held to the rule, so the answer names that scope.
    if (result.error === COMPLETED_DIDNT_ERROR) return REOPEN_REFUSAL
    if (result.error === GOAL_DONE_CHECK_IN_ERROR) return GOAL_CHECK_IN_REFUSAL
    // Rows did change (the upcoming ones a delete took, #281), so the caller must hear it as
    // it is; it is still our failure.
    if (result.error === SERIES_PARTLY_DELETED) return { outcome: 'error', message: result.error }
  }
  return coreReply(result, WRITE_REFUSALS, WRITE_FAILED)
}

/**
 * The read an update or a delete makes first: the actor's event, and whether
 * the write would touch a fixed row. Someone else's id answers `Not found`.
 */
async function writeTarget(
  actor: McpActor,
  id: string,
  scope: 'this' | 'series',
): Promise<ToolReply<WriteTarget>> {
  const reply = write(await getWriteTargetFor(identityOf(actor), { id, scope }))
  if ('outcome' in reply) return reply
  return reply.data.fixed ? FIXED_REFUSAL : reply
}

interface TextInput {
  readonly title?: string | undefined
  /** `null` clears it (`update_event` only): the core reads null as "empty this column". */
  readonly location?: string | null | undefined
  readonly description?: string | null | undefined
}
interface TimeInput {
  readonly startAt?: string | undefined
  readonly endAt?: string | undefined
}

/**
 * Only the text keys the caller gave: the core counts keys to tell an edit
 * from none. A key left out stays as stored; a `null` goes through and clears.
 */
function textFields(input: TextInput): TextInput {
  return {
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.location === undefined ? {} : { location: input.location }),
    ...(input.description === undefined ? {} : { description: input.description }),
  }
}

/** A time written with an offset, as the UTC instant the core stores. */
function toInstant(value: string): string {
  return new Date(value).toISOString()
}

/** Only the times the caller gave, each as a UTC instant. */
function instants(input: TimeInput): TimeInput {
  return {
    ...(input.startAt === undefined ? {} : { startAt: toInstant(input.startAt) }),
    ...(input.endAt === undefined ? {} : { endAt: toInstant(input.endAt) }),
  }
}

const WRITE_TOOL = Object.freeze({ kind: 'write', failure: WRITE_FAILED } as const)
function annotations(destructiveHint: boolean, idempotentHint: boolean): ToolAnnotations {
  return { readOnlyHint: false, openWorldHint: false, destructiveHint, idempotentHint }
}

const INSTANT_RULE = 'an ISO 8601 time with Z or an offset'
const FIXED_RULE =
  'A fixed event cannot be changed or deleted here: only the person can, in Cybond.'

const scopeInput = z
  .enum(['this', 'series'])
  .describe('this: the one event. series: the event and its series.')
/** The longest `startAt` or `endAt` read at all. An instant with nanoseconds and an offset is 35. */
export const MAX_INSTANT_LENGTH = 64
/** What a `null` answers wherever a field cannot be cleared. Only `update_event`'s location and description can. */
const NULL_RULE = 'null is refused for this field. Leave the key out instead.'
const KEEP_RULE = 'Leave it out to keep it as it is'
const CLEARS = `${KEEP_RULE}; null clears it.`
const NO_CLEAR = `${KEEP_RULE}; null is refused.`

/** A `null` gets its own sentence, so a client's model knows why; any other wrong type keeps zod's. */
function nullRefused(issue: { readonly input?: unknown }): string | undefined {
  return issue.input === null ? NULL_RULE : undefined
}
const YEAR_RULE = `The year must be from ${MIN_DATE_YEAR} to ${MAX_DATE_YEAR}`

/** Whether a date or an instant, read in UTC as the core stores it, is in the years allowed. */
function yearAllowed(value: string): boolean {
  const year = new Date(value).getUTCFullYear()
  return year >= MIN_DATE_YEAR && year <= MAX_DATE_YEAR
}

/**
 * Text a write tool stores. The limit is on what was sent, before any trim,
 * and stops the checks after it: a megabyte of spaces is refused, not scanned
 * and trimmed to nothing. A bad character is refused, never removed.
 */
function textInput(max: number): z.ZodString {
  return z
    .string({ error: nullRefused })
    .max(max, { abort: true })
    .refine(storable, TEXT_RULE)
    .trim()
}

/** A time. Its length is checked first, so nothing long is ever read as one. */
function instantInput(): z.ZodString {
  return z
    .string({ error: nullRefused })
    .max(MAX_INSTANT_LENGTH, { abort: true })
    .check(z.iso.datetime({ offset: true, abort: true }))
    .refine(yearAllowed, YEAR_RULE)
}

const BLANK_RULE = 'Text that shows nothing is empty'

/**
 * Text that must say something. `showsSomething` sets aside what the reads
 * strip, and what is blank on its own, for this one test only: what is stored
 * is the text as sent.
 */
function requiredText(max: number): z.ZodString {
  return textInput(max).min(1).refine(showsSomething, BLANK_RULE)
}

const titleInput = requiredText(MAX_TITLE_LENGTH).describe('The title.')
const locationInput = requiredText(MAX_LOCATION_LENGTH).describe('The place.')
const descriptionInput = requiredText(MAX_DESCRIPTION_LENGTH).describe('A description.')
const noteInput = textInput(MAX_NOTE_LENGTH).describe('A short private note.')
const startInput = instantInput().describe(`The start: ${INSTANT_RULE}.`)
const endInput = instantInput().describe(`The end: ${INSTANT_RULE}.`)
// `update_event`'s own fields. Each says what leaving it out and what null
// does: only the two optional texts take null, and null empties the column.
const changedTitleInput = titleInput.describe(`The title. ${NO_CLEAR}`)
const changedStartInput = startInput.describe(`The start: ${INSTANT_RULE}. ${NO_CLEAR}`)
const changedEndInput = endInput.describe(`The end: ${INSTANT_RULE}. ${NO_CLEAR}`)
const changedLocationInput = requiredText(MAX_LOCATION_LENGTH)
  .nullable()
  .describe(`The place. ${CLEARS}`)
const changedDescriptionInput = requiredText(MAX_DESCRIPTION_LENGTH)
  .nullable()
  .describe(`A description. ${CLEARS}`)
/** A local date. Its length is checked first, and the year only once it reads as a date. */
const ratedDateInput = dateInput()
  .refine(yearAllowed, { abort: true, message: YEAR_RULE })
  .describe('The local date, YYYY-MM-DD.')

const noFieldsOutput = z.tuple([])

/** The scope that lets a grant read the calendar. A write's answer must not stand in for it. */
const READ_SCOPE: McpScope = 'cybond.read'

/**
 * What a grant without `cybond.read` hears of the event it wrote: the id and
 * the keys its own call set, as stored. Nothing the call left alone.
 */
type EventEcho = Pick<McpEvent, 'id'> &
  Partial<Pick<McpEvent, 'title' | 'startAt' | 'endAt' | 'location' | 'description'>>

interface EventWriteResult {
  /** The event as stored, or its echo for a grant that may not read. */
  readonly event: McpEvent | EventEcho
  readonly untrustedFields: readonly string[]
}
interface EventUpdateResult {
  /** How many events changed: 1 for one event, the core's count for a series. */
  readonly updated: CoreData<SeriesEditResult>['count']
  /** The event as stored, or its echo, for one event. Left out for a series. */
  readonly event?: McpEvent | EventEcho
  readonly untrustedFields: readonly string[]
}

const eventOutput = z.strictObject(EVENT_OUTPUT) satisfies z.ZodType<McpEvent>
const eventEchoOutput = z.strictObject({
  id: EVENT_OUTPUT.id,
  title: EVENT_OUTPUT.title.optional(),
  startAt: EVENT_OUTPUT.startAt.optional(),
  endAt: EVENT_OUTPUT.endAt.optional(),
  location: EVENT_OUTPUT.location.optional(),
  description: EVENT_OUTPUT.description.optional(),
}) satisfies z.ZodType<EventEcho>
/** The whole event first: a result with every key is read as one, never as an echo. */
const writtenEventOutput = z.union([eventOutput, eventEchoOutput])

/**
 * The event a create or an update answers. A grant with `cybond.read` gets it
 * as stored. Any other grant gets the id and the keys `sent` named, built key
 * by key: a write-only grant must not read the calendar through its writes.
 */
function writtenEvent(
  actor: McpActor,
  stored: McpEvent,
  sent: TextInput & TimeInput,
): EventWriteResult {
  if (actor.scopes.includes(READ_SCOPE)) {
    return { event: stored, untrustedFields: EVENT_UNTRUSTED_FIELDS }
  }
  const event: EventEcho = {
    id: stored.id,
    ...(sent.title === undefined ? {} : { title: stored.title }),
    ...(sent.startAt === undefined ? {} : { startAt: stored.startAt }),
    ...(sent.endAt === undefined ? {} : { endAt: stored.endAt }),
    ...(sent.location === undefined ? {} : { location: stored.location }),
    ...(sent.description === undefined ? {} : { description: stored.description }),
  }
  return { event, untrustedFields: EVENT_UNTRUSTED_FIELDS.filter((field) => field in event) }
}
type DeleteResult = CoreData<DeleteEventResult> & {
  /** The events added to the series, all kept; left out when it had none. */
  readonly addedEventsKept?: number
  readonly untrustedFields: readonly string[]
}
type CheckInResult = CoreData<SaveDayCheckInResult> & {
  readonly untrustedFields: readonly string[]
}
type RateDayResult = CoreData<SetDayRatingResult> & {
  /**
   * The zone "today" was read in, so a caller can see a UTC fallback. Only for
   * a grant with `cybond.read`: the stored zone is the person's, not the call's.
   */
  readonly timeZone?: string
  readonly untrustedFields: readonly string[]
}

/** The write tools in the order `tools/list` reports them. The order is part of the contract. */
export const WRITE_TOOLS: readonly McpTool[] = Object.freeze([
  defineTool({
    ...WRITE_TOOL,
    name: 'create_event',
    title: 'Create event',
    description: `Adds one event to the person's calendar and answers it as stored; a connection without the cybond.read permission is answered only the id and what this call set. startAt and endAt are each ${INSTANT_RULE} and go together; leave both out for an event with no time yet. All-day events cannot be made here. The event follows the person's own sharing settings and is never fixed. ${UNTRUSTED_REMINDER}`,
    scope: 'cybond.write',
    annotations: annotations(false, false),
    inputSchema: z
      .strictObject({
        title: titleInput,
        startAt: startInput.optional(),
        endAt: endInput.optional(),
        location: locationInput.optional(),
        description: descriptionInput.optional(),
      })
      .refine(
        (input) => (input.startAt === undefined) === (input.endAt === undefined),
        'startAt and endAt go together',
      ),
    outputSchema: z.strictObject({
      event: writtenEventOutput,
      untrustedFields: untrustedFieldsOutput,
    }) satisfies z.ZodType<EventWriteResult>,
    call: async (actor, input) => {
      const reply = write(
        await createEventFor(identityOf(actor), { ...textFields(input), ...instants(input) }),
      )
      if ('outcome' in reply) return reply
      // A new event is a one-off: it belongs to no series.
      return { data: writtenEvent(actor, toMcpEvent(reply.data, null), input) }
    },
    target: (_input, data) => data?.event.id,
  }),
  defineTool({
    ...WRITE_TOOL,
    name: 'update_event',
    title: 'Update event',
    description: `Changes one of the person's events (scope this), or that event and its series' upcoming occurrences that are not completed (scope series). Give only what changes. startAt and endAt are each ${INSTANT_RULE}; for scope series give both, and every upcoming occurrence moves by the same amount: a time-only move keeps each occurrence its own length, and a length change sets the new length on all of them. A key left out is unchanged. null clears location or description; title, startAt and endAt refuse null. ${FIXED_RULE} An id that is not theirs answers Not found. updated counts the events changed; event is the one event as stored (scope this only), or only its id and what this call changed when the connection lacks the cybond.read permission. ${UNTRUSTED_REMINDER}`,
    scope: 'cybond.write',
    annotations: annotations(true, true),
    inputSchema: z
      .strictObject({
        id: idInput,
        scope: scopeInput,
        title: changedTitleInput.optional(),
        startAt: changedStartInput.optional(),
        endAt: changedEndInput.optional(),
        location: changedLocationInput.optional(),
        description: changedDescriptionInput.optional(),
      })
      .refine(
        (input) => Object.keys({ ...textFields(input), ...instants(input) }).length > 0,
        'Nothing to change',
      ),
    outputSchema: z.strictObject({
      updated: z.number(),
      event: writtenEventOutput.optional(),
      untrustedFields: untrustedFieldsOutput,
    }) satisfies z.ZodType<EventUpdateResult>,
    call: async (actor, input) => {
      const target = await writeTarget(actor, input.id, input.scope)
      if ('outcome' in target) return target
      const fields = textFields(input)
      const times = instants(input)
      if (input.scope === 'this') {
        const reply = write(
          await updateEventFor(
            identityOf(actor),
            { id: input.id, ...fields, ...times },
            UNLESS_FIXED,
          ),
        )
        if ('outcome' in reply) return reply
        const stored = toMcpEvent(reply.data, target.data.seriesPattern)
        return { data: { updated: 1, ...writtenEvent(actor, stored, input) } }
      }
      if (target.data.seriesId === null) return { outcome: 'refused', message: NOT_IN_SERIES }
      const reply = write(
        await updateSeriesOccurrencesFor(
          identityOf(actor),
          {
            eventId: input.id,
            ...times,
            ...(Object.keys(fields).length > 0 ? { fields } : {}),
          },
          UNLESS_FIXED,
        ),
      )
      if ('outcome' in reply) return reply
      return { data: { updated: reply.data.count, untrustedFields: [] } }
    },
    target: (input) => input.id,
  }),
  defineTool({
    ...WRITE_TOOL,
    name: 'delete_event',
    title: 'Delete event',
    description: `Deletes one of the person's events (scope this), or its whole series with the upcoming occurrences that are not completed (scope series; past and completed ones stay on the calendar, and so do events the person added to the series: addedEventsKept says how many). This cannot be undone. ${FIXED_RULE} An id that is not theirs answers Not found.`,
    scope: 'cybond.write',
    annotations: annotations(true, true),
    inputSchema: z.strictObject({ id: idInput, scope: scopeInput }),
    outputSchema: z.strictObject({
      success: z.boolean(),
      addedEventsKept: z.number().int().optional(),
      untrustedFields: noFieldsOutput,
    }) satisfies z.ZodType<DeleteResult>,
    call: async (actor, input) => {
      const target = await writeTarget(actor, input.id, input.scope)
      if ('outcome' in target) return target
      if (input.scope === 'series' && target.data.seriesId === null) {
        return { outcome: 'refused', message: NOT_IN_SERIES }
      }
      // The series id is the one the check read for the actor's own event.
      // One await, outside the choice, as in `log_check_in` below: an await in
      // each arm makes v8 count the lines after it by the second arm alone.
      const reply = write(
        await (target.data.seriesId !== null && input.scope === 'series'
          ? deleteSeriesFor(
              identityOf(actor),
              { id: target.data.seriesId, mode: 'deleteFuture' },
              UNLESS_FIXED,
            )
          : deleteEventFor(identityOf(actor), { id: input.id }, UNLESS_FIXED)),
      )
      if ('outcome' in reply) return reply
      const data: CoreData<DeleteSeriesResult> = reply.data
      return {
        data: {
          success: data.success,
          ...(data.added === undefined ? {} : { addedEventsKept: data.added.kept }),
          untrustedFields: [],
        },
      }
    },
    target: (input) => input.id,
  }),
  defineTool({
    ...WRITE_TOOL,
    name: 'log_check_in',
    title: 'Log check-in',
    description: `Records whether the person did one of their timed events (answer did or didnt), with an optional note of at most ${MAX_NOTE_LENGTH} characters. Saving again overwrites the earlier answer and note, which cannot be brought back. Only an event that has started, and that ended no more than ${CHECK_IN_WINDOW_DAYS} days ago and inside the person's own auto-delete window, can be checked in here; for any other, ask the person to check in in the Cybond app. A fixed event that is not tracked can be answered did, never didnt. An event already marked as done can be answered didnt only by a connection that also has the ${WRITE_SCOPE} permission. An event that marks a goal as done can be checked in only by a connection that also has the ${WRITE_SCOPE} permission. An event that was checked in on its session page is refused. The note is the person's private text and is not answered back.`,
    scope: 'cybond.checkins',
    // Destructive: the answer saved before is overwritten and not kept.
    annotations: annotations(true, true),
    inputSchema: z.strictObject({
      eventId: idInput,
      answer: z.enum(['did', 'didnt']).describe('Whether the person did it.'),
      note: noteInput.optional(),
    }),
    outputSchema: z.strictObject({
      savedAt: z.string(),
      untrustedFields: noFieldsOutput,
    }) satisfies z.ZodType<CheckInResult>,
    call: async (actor, input) => {
      const entry = {
        eventId: input.eventId,
        answer: input.answer,
        ...(input.note === undefined ? {} : { note: input.note }),
      }
      // A check-in is not an edit: only a grant that may change events may
      // take a completed event's status back down, or check in the event a
      // goal names as its done event. Two calls, each with its
      // own constant, so the boundary scan can read both. One await, outside
      // the choice: an await in each arm makes v8 count the lines after it by
      // the second arm alone, and the refusal check below then reads as unrun.
      const reply = write(
        await (actor.scopes.includes(WRITE_SCOPE)
          ? saveDayCheckInFor(identityOf(actor), { entries: [entry] }, UNATTENDED_WITH_WRITE)
          : saveDayCheckInFor(identityOf(actor), { entries: [entry] }, UNATTENDED)),
      )
      if ('outcome' in reply) return reply
      return { data: { savedAt: reply.data.savedAt, untrustedFields: [] } }
    },
    target: (input) => input.eventId,
  }),
  defineTool({
    ...WRITE_TOOL,
    name: 'rate_day',
    title: 'Rate day',
    description: `Sets the person's own rating, ${MIN_DAY_RATING} (lowest) to ${MAX_DAY_RATING} (highest), for one local date written YYYY-MM-DD: today or one of the ${RATING_EDIT_DAYS_BACK} days before it. Setting it again overwrites the earlier rating, which cannot be brought back. Today is read in the person's stored time zone, otherwise in UTC, never in a zone the caller names; the answer's timeZone says which, for a connection with the cybond.read permission.`,
    scope: 'cybond.checkins',
    // Destructive: the answer saved before is overwritten and not kept.
    annotations: annotations(true, true),
    inputSchema: z.strictObject({
      date: ratedDateInput,
      rating: z.int().min(MIN_DAY_RATING).max(MAX_DAY_RATING).describe('The rating.'),
    }),
    outputSchema: z.strictObject({
      date: z.string(),
      rating: z.literal(DAY_RATINGS),
      timeZone: z.string().optional(),
      untrustedFields: noFieldsOutput,
    }) satisfies z.ZodType<RateDayResult>,
    call: async (actor, input) => {
      // The actor's stored zone, then UTC. The tool takes no zone: one the
      // caller picked would move today, and with it the rating window.
      const timeZone = actorTimeZone(actor)
      const reply = write(
        await setDayRatingFor(
          identityOf(actor),
          { date: input.date, rating: input.rating },
          localDateKey(new Date(), timeZone),
        ),
      )
      if ('outcome' in reply) return reply
      return {
        data: {
          date: reply.data.date,
          rating: reply.data.rating,
          // The stored zone is the person's: a grant that may not read does not hear it.
          ...(actor.scopes.includes(READ_SCOPE) ? { timeZone } : {}),
          untrustedFields: [],
        },
      }
    },
  }),
])
