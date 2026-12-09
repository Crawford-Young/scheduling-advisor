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
import { MAX_DESCRIPTION_LENGTH, MAX_LOCATION_LENGTH, MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import {
  SERIES_DAYS_ERROR,
  SERIES_FIXED_ERROR,
  SERIES_UPDATE_ERROR,
} from '@/lib/schemas/event-bulk'
import { MAX_NOTE_LENGTH } from '@/lib/schemas/session-plan'
import { resolveTimeZone } from '@/lib/viewer-time-zone'
import {
  EVENT_HAS_NO_TIME,
  EVENT_NOT_FOUND,
  saveDayCheckInFor,
  type SaveDayCheckInResult,
} from '@/server/core/check-ins'
import { setDayRatingFor, type SetDayRatingResult } from '@/server/core/day-ratings'
import {
  FIXED_EVENT_ERROR,
  createEventFor,
  deleteEventFor,
  updateEventFor,
  type DeleteEventResult,
  type WriteOptions,
} from '@/server/core/events'
import { EVENT_UNTRUSTED_FIELDS, NOT_FOUND, toMcpEvent, type McpEvent } from '@/server/core/reads'
import { SERIES_FIXED, deleteSeriesFor } from '@/server/core/series'
import {
  NOT_IN_SERIES,
  NO_TIME,
  updateSeriesOccurrencesFor,
  type SeriesEditResult,
} from '@/server/core/series-edit'
import { getWriteTargetFor, type WriteTarget } from '@/server/core/write-guard'
import type { McpActor } from '@/server/mcp/actor'
import {
  EVENT_OUTPUT,
  UNTRUSTED_REMINDER,
  ZONE_RULE,
  actorTimeZone,
  coreReply,
  defineTool,
  timeZoneInput,
  untrustedFieldsOutput,
  type McpTool,
  type ToolAnnotations,
  type ToolRefusal,
  type ToolReply,
} from '@/server/mcp/tool'

// The v1 MCP write tools (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable. Identity is
// `actor.userId` and nothing else: no input schema has an identity key, and
// every schema is strict, so a key it does not name is refused before the
// core is called. The core's input is built key by key from the parsed
// arguments, never a spread of them.
//
// Fixed events need a person in the app. No schema here has a key that sets,
// clears or overrides the fixed flag, and no tool hands the core one. An
// update or a delete first reads whether it would touch a fixed row and
// refuses, and then passes `unlessFixed` so the write itself carries the same
// condition: an event fixed in the app after the read is still not touched.

/** What an agent is told when its write would touch a fixed event. */
export const FIXED_EVENT_MESSAGE = 'That event is fixed. Change it in Cybond yourself.'
/** What a write answers when it fails for a reason that is not the caller's. */
export const WRITE_FAILED = 'Could not save that. Read it back before you try again.'

const UNLESS_FIXED: WriteOptions = { unlessFixed: true }
const FIXED_REFUSAL: ToolRefusal = { outcome: 'refused', message: FIXED_EVENT_MESSAGE }

/** The core sentences that mean "a fixed row is in the way". All answer `FIXED_EVENT_MESSAGE`. */
const FIXED_SENTENCES: readonly string[] = [FIXED_EVENT_ERROR, SERIES_FIXED_ERROR, SERIES_FIXED]
/** The core sentences a write tool passes on as they are. Any other is a failure. */
const WRITE_REFUSALS: readonly string[] = [
  NOT_FOUND,
  NOT_IN_SERIES,
  NO_TIME,
  SERIES_DAYS_ERROR,
  EVENT_NOT_FOUND,
  EVENT_HAS_NO_TIME,
  SESSION_CHECK_IN_ERROR,
  FUTURE_DATE_ERROR,
  STALE_DATE_ERROR,
]

type CoreResult<Data> = { data: Data } | { error: unknown }
type CoreData<Result> = Extract<Result, { data: unknown }>['data']

/** A write core's result as a tool reply: fixed text for a fixed row, known refusals as they are. */
function write<Data>(result: CoreResult<Data>): ToolReply<Data> {
  if ('error' in result && typeof result.error === 'string') {
    if (FIXED_SENTENCES.includes(result.error)) return FIXED_REFUSAL
    // The occurrences did change, so the caller must hear it; it is still our failure.
    if (result.error === SERIES_UPDATE_ERROR) return { outcome: 'error', message: result.error }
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
  const reply = write(await getWriteTargetFor(actor.userId, { id, scope }))
  if ('outcome' in reply) return reply
  return reply.data.fixed ? FIXED_REFUSAL : reply
}

interface TextInput {
  readonly title?: string | undefined
  readonly location?: string | undefined
  readonly description?: string | undefined
}
interface TimeInput {
  readonly startAt?: string | undefined
  readonly endAt?: string | undefined
}

/** Only the text keys the caller gave: the core counts keys to tell an edit from none. */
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

const WRITE_TOOL = { kind: 'write', failure: WRITE_FAILED } as const
function annotations(destructiveHint: boolean, idempotentHint: boolean): ToolAnnotations {
  return { readOnlyHint: false, openWorldHint: false, destructiveHint, idempotentHint }
}

const INSTANT_RULE = 'an ISO 8601 time with Z or an offset'
const FIXED_RULE =
  'A fixed event cannot be changed or deleted here: only the person can, in Cybond.'

const idInput = z.guid().describe('The event id.')
const scopeInput = z
  .enum(['this', 'series'])
  .describe('this: the one event. series: the event and its series.')
const titleInput = z.string().trim().min(1).max(MAX_TITLE_LENGTH).describe('The title.')
const locationInput = z.string().trim().min(1).max(MAX_LOCATION_LENGTH).describe('The place.')
const descriptionInput = z
  .string()
  .trim()
  .min(1)
  .max(MAX_DESCRIPTION_LENGTH)
  .describe('A description.')
const startInput = z.iso.datetime({ offset: true }).describe(`The start: ${INSTANT_RULE}.`)
const endInput = z.iso.datetime({ offset: true }).describe(`The end: ${INSTANT_RULE}.`)

const noFieldsOutput = z.tuple([])

interface EventWriteResult {
  readonly event: McpEvent
  readonly untrustedFields: readonly string[]
}
interface EventUpdateResult {
  /** How many events changed: 1 for one event, the core's count for a series. */
  readonly updated: CoreData<SeriesEditResult>['count']
  /** The event as stored, for one event. Left out for a series. */
  readonly event?: McpEvent
  readonly untrustedFields: readonly string[]
}
type DeleteResult = CoreData<DeleteEventResult> & { readonly untrustedFields: readonly string[] }
type CheckInResult = CoreData<SaveDayCheckInResult> & {
  readonly untrustedFields: readonly string[]
}
type RateDayResult = CoreData<SetDayRatingResult> & {
  /** The zone "today" was read in, so a caller can see a UTC fallback. */
  readonly timeZone: string
  readonly untrustedFields: readonly string[]
}

/** The write tools in the order `tools/list` reports them. The order is part of the contract. */
export const WRITE_TOOLS: readonly McpTool[] = [
  defineTool({
    ...WRITE_TOOL,
    name: 'create_event',
    title: 'Create event',
    description: `Adds one event to the person's calendar and answers it as stored. startAt and endAt are each ${INSTANT_RULE} and go together; leave both out for an event with no time yet. All-day events cannot be made here. The event follows the person's own sharing settings and is never fixed. ${UNTRUSTED_REMINDER}`,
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
      event: z.strictObject(EVENT_OUTPUT),
      untrustedFields: untrustedFieldsOutput,
    }) satisfies z.ZodType<EventWriteResult>,
    call: async (actor, input) => {
      const reply = write(
        await createEventFor(actor.userId, { ...textFields(input), ...instants(input) }),
      )
      if ('outcome' in reply) return reply
      return { data: { event: toMcpEvent(reply.data), untrustedFields: EVENT_UNTRUSTED_FIELDS } }
    },
  }),
  defineTool({
    ...WRITE_TOOL,
    name: 'update_event',
    title: 'Update event',
    description: `Changes one of the person's events (scope this), or that event and its series' upcoming occurrences that are not completed (scope series). Give only what changes. startAt and endAt are each ${INSTANT_RULE}; for scope series give both, and every upcoming occurrence moves by the same amount and takes the same length. Text can be replaced but not cleared: a location or a description cannot be emptied here. ${FIXED_RULE} An id that is not theirs answers Not found. updated counts the events changed; event is the one event as stored (scope this only). ${UNTRUSTED_REMINDER}`,
    scope: 'cybond.write',
    annotations: annotations(true, true),
    inputSchema: z
      .strictObject({
        id: idInput,
        scope: scopeInput,
        title: titleInput.optional(),
        startAt: startInput.optional(),
        endAt: endInput.optional(),
        location: locationInput.optional(),
        description: descriptionInput.optional(),
      })
      .refine(
        (input) => Object.keys({ ...textFields(input), ...instants(input) }).length > 0,
        'Nothing to change',
      ),
    outputSchema: z.strictObject({
      updated: z.number(),
      event: z.strictObject(EVENT_OUTPUT).optional(),
      untrustedFields: untrustedFieldsOutput,
    }) satisfies z.ZodType<EventUpdateResult>,
    call: async (actor, input) => {
      const target = await writeTarget(actor, input.id, input.scope)
      if ('outcome' in target) return target
      const fields = textFields(input)
      const times = instants(input)
      if (input.scope === 'this') {
        const reply = write(
          await updateEventFor(actor.userId, { id: input.id, ...fields, ...times }, UNLESS_FIXED),
        )
        if ('outcome' in reply) return reply
        return {
          data: {
            updated: 1,
            event: toMcpEvent(reply.data),
            untrustedFields: EVENT_UNTRUSTED_FIELDS,
          },
        }
      }
      if (target.data.seriesId === null) return { outcome: 'refused', message: NOT_IN_SERIES }
      const reply = write(
        await updateSeriesOccurrencesFor(
          actor.userId,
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
  }),
  defineTool({
    ...WRITE_TOOL,
    name: 'delete_event',
    title: 'Delete event',
    description: `Deletes one of the person's events (scope this), or its whole series with the upcoming occurrences that are not completed (scope series; past and completed ones stay on the calendar). This cannot be undone. ${FIXED_RULE} An id that is not theirs answers Not found.`,
    scope: 'cybond.write',
    annotations: annotations(true, true),
    inputSchema: z.strictObject({ id: idInput, scope: scopeInput }),
    outputSchema: z.strictObject({
      success: z.boolean(),
      untrustedFields: noFieldsOutput,
    }) satisfies z.ZodType<DeleteResult>,
    call: async (actor, input) => {
      const target = await writeTarget(actor, input.id, input.scope)
      if ('outcome' in target) return target
      if (input.scope === 'series' && target.data.seriesId === null) {
        return { outcome: 'refused', message: NOT_IN_SERIES }
      }
      // The series id is the one the check read for the actor's own event.
      const reply = write(
        target.data.seriesId !== null && input.scope === 'series'
          ? await deleteSeriesFor(
              actor.userId,
              { id: target.data.seriesId, mode: 'deleteFuture' },
              UNLESS_FIXED,
            )
          : await deleteEventFor(actor.userId, { id: input.id }, UNLESS_FIXED),
      )
      if ('outcome' in reply) return reply
      return { data: { success: reply.data.success, untrustedFields: [] } }
    },
  }),
  defineTool({
    ...WRITE_TOOL,
    name: 'log_check_in',
    title: 'Log check-in',
    description: `Records whether the person did one of their timed events (answer did or didnt), with an optional note of at most ${MAX_NOTE_LENGTH} characters. Saving again replaces the earlier answer and note. An event that was checked in on its session page is refused. The note is the person's private text and is not answered back.`,
    scope: 'cybond.checkins',
    annotations: annotations(false, true),
    inputSchema: z.strictObject({
      eventId: idInput,
      answer: z.enum(['did', 'didnt']).describe('Whether the person did it.'),
      note: z.string().trim().max(MAX_NOTE_LENGTH).optional().describe('A short private note.'),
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
      const reply = write(await saveDayCheckInFor(actor.userId, { entries: [entry] }))
      if ('outcome' in reply) return reply
      return { data: { savedAt: reply.data.savedAt, untrustedFields: [] } }
    },
  }),
  defineTool({
    ...WRITE_TOOL,
    name: 'rate_day',
    title: 'Rate day',
    description: `Sets the person's own rating, ${MIN_DAY_RATING} (lowest) to ${MAX_DAY_RATING} (highest), for one local date written YYYY-MM-DD: today or one of the ${RATING_EDIT_DAYS_BACK} days before it. Setting it again replaces the rating. Today is read in ${ZONE_RULE}.`,
    scope: 'cybond.checkins',
    annotations: annotations(false, true),
    inputSchema: z.strictObject({
      date: z.iso.date().describe('The local date, YYYY-MM-DD.'),
      rating: z.int().min(MIN_DAY_RATING).max(MAX_DAY_RATING).describe('The rating.'),
      timeZone: timeZoneInput,
    }),
    outputSchema: z.strictObject({
      date: z.string(),
      rating: z.literal(DAY_RATINGS),
      timeZone: z.string(),
      untrustedFields: noFieldsOutput,
    }) satisfies z.ZodType<RateDayResult>,
    call: async (actor, input) => {
      // The argument, then the actor's stored zone, then UTC. Today is worked
      // out here on the server and is never a value the caller sends.
      const timeZone = resolveTimeZone(input.timeZone) ?? actorTimeZone(actor)
      const reply = write(
        await setDayRatingFor(
          actor.userId,
          { date: input.date, rating: input.rating },
          localDateKey(new Date(), timeZone),
        ),
      )
      if ('outcome' in reply) return reply
      return {
        data: { date: reply.data.date, rating: reply.data.rating, timeZone, untrustedFields: [] },
      }
    },
  }),
]
