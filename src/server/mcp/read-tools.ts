import { z } from 'zod'
import { ANSWER_BYTE_BUDGET } from '@/lib/mcp/answer-budget'
import { SEARCH_QUERY_MAX_LENGTH } from '@/lib/schemas/search'
import {
  DEFAULT_PAGE_LIMIT,
  INVALID_CURSOR,
  MAX_CURSOR_LENGTH,
  MAX_PAGE_LIMIT,
  MIN_PAGE_LIMIT,
} from '@/server/core/paging'
import {
  MAX_DAY_RATING_DAYS,
  MAX_SCHEDULE_DAYS,
  NOT_FOUND,
  READ_FAILED,
  getDayRatingsFor,
  getEventFor,
  getHabitsFor,
  getScheduleFor,
  listSeriesFor,
  searchEventsFor,
  type McpCheckIn,
  type McpDayRatings,
  type McpEvent,
  type McpEventResult,
  type McpHabits,
  type McpSchedule,
  type McpSearchResults,
  type McpSeriesList,
  type ReadResult,
} from '@/server/core/reads'
import { identityOf, type McpScope } from '@/server/mcp/actor'
import {
  EVENT_OUTPUT,
  EVENT_SUMMARY_OUTPUT,
  TEXT_RULE,
  UNTRUSTED_REMINDER,
  ZONE_RULE,
  actorTimeZone,
  coreReply,
  dateInput,
  defineTool,
  idInput,
  storable,
  timeZoneInput,
  untrustedFieldsOutput,
  type McpTool,
  type ToolAnnotations,
  type ToolReply,
} from '@/server/mcp/tool'

// The v1 MCP read tools (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable. Each tool has its
// own strict input schema with no identity in it, builds the core's input
// key by key (never a spread of the arguments) and calls the read core as
// `identityOf(actor)`. Titles and descriptions are static: nothing a person or a
// client wrote is ever put in one.

const READ_ANNOTATIONS: Readonly<ToolAnnotations> = Object.freeze({
  readOnlyHint: true,
  openWorldHint: false,
})
/** What every read tool is, beside its own name, schemas and core call. */
const READ_TOOL = Object.freeze({
  kind: 'read',
  annotations: READ_ANNOTATIONS,
  failure: READ_FAILED,
} as const)
/** The core sentences a read tool passes on as they are. Any other is a failure. */
const READ_REFUSALS: readonly string[] = Object.freeze([NOT_FOUND])

function read<Data>(result: ReadResult<Data>): ToolReply<Data> {
  return coreReply(result, READ_REFUSALS, READ_FAILED)
}

/**
 * The scope a check-in's note needs on top of `get_event`'s own. The answer
 * (did or didn't) is calendar data; the note is the person's own words about
 * their day, like a rating, so a grant without this scope never gets it.
 */
const NOTE_SCOPE: McpScope = 'cybond.checkins'
const NOTE_FIELD = 'checkIn.note'

interface EventToolCheckIn extends Omit<McpCheckIn, 'note'> {
  /** Left out, not emptied, for a grant without `NOTE_SCOPE`. */
  readonly note?: string
}
interface EventToolEvent extends McpEvent {
  readonly checkIn: EventToolCheckIn | null
}
/** What `get_event` answers: the core's result, with the note optional. */
interface EventToolResult extends Omit<McpEventResult, 'event'> {
  readonly event: EventToolEvent
}

/** A list tool's page size. */
const limitInput = z
  .int()
  .min(MIN_PAGE_LIMIT)
  .max(MAX_PAGE_LIMIT)
  .default(DEFAULT_PAGE_LIMIT)
  .describe('The most items to answer.')
/**
 * A list tool's cursor: capped here, read (and refused when forged) by the
 * core. Every refusal answers the core's fixed `INVALID_CURSOR`, never zod's
 * own text.
 */
const cursorInput = z
  .string({ error: INVALID_CURSOR })
  .max(MAX_CURSOR_LENGTH, { abort: true, error: INVALID_CURSOR })
  .optional()
  .describe('The nextCursor of an earlier answer of this tool, unchanged, for the page after it.')
const nextCursorOutput = z.string().nullable()
/** What every list tool's description says about its pages. Static. */
const PAGE_RULE = `Answers up to limit items (${MIN_PAGE_LIMIT} to ${MAX_PAGE_LIMIT}, ${DEFAULT_PAGE_LIMIT} when not given), fewer when the answer would pass ${ANSWER_BYTE_BUDGET} bytes. nextCursor is null on the last page; otherwise call again with the same arguments and cursor set to it for the rest.`

const firstDateInput = dateInput().describe('The first local date, YYYY-MM-DD.')
const lastDateInput = dateInput().describe('The last local date, YYYY-MM-DD, included.')

/** The read tools in the order `tools/list` reports them. The order is part of the contract. */
export const READ_TOOLS: readonly McpTool[] = Object.freeze([
  defineTool({
    ...READ_TOOL,
    name: 'get_schedule',
    listsSchedule: true,
    title: 'Get schedule',
    description: `Lists the person's timed events that start on the local dates from to to (both included, at most ${MAX_SCHEDULE_DAYS} days), in start order. The dates are read in ${ZONE_RULE}. ${PAGE_RULE} ${UNTRUSTED_REMINDER}`,
    scope: 'cybond.read',
    inputSchema: z.strictObject({
      from: firstDateInput,
      to: lastDateInput,
      timeZone: timeZoneInput,
      limit: limitInput,
      cursor: cursorInput,
    }),
    outputSchema: z.strictObject({
      timeZone: z.string(),
      events: z.array(z.strictObject(EVENT_OUTPUT)),
      nextCursor: nextCursorOutput,
      untrustedFields: untrustedFieldsOutput,
    }) satisfies z.ZodType<McpSchedule>,
    call: async (actor, input) =>
      read(
        await getScheduleFor(identityOf(actor), {
          from: input.from,
          to: input.to,
          timeZone: input.timeZone ?? actorTimeZone(actor),
          limit: input.limit,
          cursor: input.cursor,
        }),
      ),
  }),
  defineTool({
    ...READ_TOOL,
    name: 'search_events',
    listsSchedule: true,
    title: 'Search events',
    description: `Finds the person's events whose title, description or location contains query (any letter case, at most ${SEARCH_QUERY_MAX_LENGTH} characters), nearest upcoming first, as summaries; get_event reads the rest of one. ${PAGE_RULE} ${UNTRUSTED_REMINDER}`,
    scope: 'cybond.read',
    inputSchema: z.strictObject({
      // The length is checked before the trim, which would otherwise run first.
      query: z
        .string()
        .max(SEARCH_QUERY_MAX_LENGTH, { abort: true })
        .trim()
        .min(1)
        .refine(storable, TEXT_RULE)
        .describe('Text to look for.'),
      limit: limitInput,
      cursor: cursorInput,
    }),
    outputSchema: z.strictObject({
      events: z.array(z.strictObject(EVENT_SUMMARY_OUTPUT)),
      nextCursor: nextCursorOutput,
      untrustedFields: untrustedFieldsOutput,
    }) satisfies z.ZodType<McpSearchResults>,
    call: async (actor, input) =>
      read(
        await searchEventsFor(identityOf(actor), {
          query: input.query,
          limit: input.limit,
          cursor: input.cursor,
        }),
      ),
  }),
  defineTool({
    ...READ_TOOL,
    name: 'get_event',
    title: 'Get event',
    description: `Reads one of the person's events by id, with its check-in when it has one (the check-in's note only when the connection also has the cybond.checkins permission). An id that is not theirs answers Not found. ${UNTRUSTED_REMINDER}`,
    scope: 'cybond.read',
    inputSchema: z.strictObject({ id: idInput }),
    outputSchema: z.strictObject({
      event: z.strictObject({
        ...EVENT_OUTPUT,
        checkIn: z
          .strictObject({ answer: z.enum(['did', 'didnt']), note: z.string().optional() })
          .nullable(),
      }),
      untrustedFields: untrustedFieldsOutput,
    }) satisfies z.ZodType<EventToolResult>,
    call: async (actor, input) => {
      const reply = read(await getEventFor(identityOf(actor), { id: input.id }))
      if ('outcome' in reply || actor.scopes.includes(NOTE_SCOPE)) return reply
      const { event, untrustedFields } = reply.data
      return {
        data: {
          event: {
            ...event,
            checkIn: event.checkIn === null ? null : { answer: event.checkIn.answer },
          },
          untrustedFields: untrustedFields.filter((field) => field !== NOTE_FIELD),
        },
      }
    },
  }),
  defineTool({
    ...READ_TOOL,
    name: 'get_habits',
    title: 'Get habits',
    description: `Lists the person's habits (tracked weekly series) with this week's completed count, the weekly target and the next session, in title order. The week is counted in ${ZONE_RULE}. ${PAGE_RULE} ${UNTRUSTED_REMINDER}`,
    scope: 'cybond.read',
    inputSchema: z.strictObject({
      timeZone: timeZoneInput,
      limit: limitInput,
      cursor: cursorInput,
    }),
    outputSchema: z.strictObject({
      timeZone: z.string(),
      habits: z.array(
        z.strictObject({
          id: z.string(),
          title: z.string(),
          pattern: z.string(),
          weeklyTarget: z.number().nullable(),
          completedThisWeek: z.number(),
          nextEventAt: z.string().nullable(),
        }),
      ),
      nextCursor: nextCursorOutput,
      untrustedFields: untrustedFieldsOutput,
    }) satisfies z.ZodType<McpHabits>,
    call: async (actor, input) =>
      read(
        await getHabitsFor(identityOf(actor), {
          timeZone: input.timeZone ?? actorTimeZone(actor),
          limit: input.limit,
          cursor: input.cursor,
        }),
      ),
  }),
  defineTool({
    ...READ_TOOL,
    name: 'list_series',
    title: 'List series',
    description: `Lists the person's series (events that repeat), each with its pattern in words, whether it is tracked as a habit, how many of its events are on the calendar (occurrenceCount), the start of the next one now or later (nextOccurrence, null when none), the series merged into it (mergedFrom) its times of the day (slots; slot 0 is the series' own, title null means the series' name, weekdays null means every day of the pattern) and its per-weekday variants, each changing the slot it names (weekday 0 is Sunday; time is the local start, HH:MM). A series merged into another is listed only in that one's mergedFrom. In a stable order with no meaning. ${PAGE_RULE} ${UNTRUSTED_REMINDER}`,
    scope: 'cybond.read',
    inputSchema: z.strictObject({ limit: limitInput, cursor: cursorInput }),
    outputSchema: z.strictObject({
      series: z.array(
        z.strictObject({
          id: z.string(),
          name: z.string(),
          pattern: z.string(),
          tracked: z.boolean(),
          nextOccurrence: z.string().nullable(),
          occurrenceCount: z.number(),
          mergedFrom: z.array(z.strictObject({ id: z.string(), name: z.string() })),
          slots: z.array(
            z.strictObject({
              slot: z.number(),
              title: z.string().nullable(),
              time: z.string(),
              durationMin: z.number(),
              weekdays: z.array(z.number()).nullable(),
            }),
          ),
          variants: z.array(
            z.strictObject({
              weekday: z.number(),
              slot: z.number(),
              title: z.string().nullable(),
              time: z.string().nullable(),
            }),
          ),
        }),
      ),
      nextCursor: nextCursorOutput,
      untrustedFields: untrustedFieldsOutput,
    }) satisfies z.ZodType<McpSeriesList>,
    call: async (actor, input) =>
      read(await listSeriesFor(identityOf(actor), { limit: input.limit, cursor: input.cursor })),
  }),
  defineTool({
    ...READ_TOOL,
    name: 'get_day_ratings',
    title: 'Get day ratings',
    description: `Lists the person's own day ratings, one date and one number each, for the local dates from to to (both included, at most ${MAX_DAY_RATING_DAYS} days), oldest first. Days with no rating are left out. ${PAGE_RULE} Each rating is a date and a number, nothing else.`,
    scope: 'cybond.checkins',
    inputSchema: z.strictObject({
      from: firstDateInput,
      to: lastDateInput,
      limit: limitInput,
      cursor: cursorInput,
    }),
    outputSchema: z.strictObject({
      ratings: z.array(z.strictObject({ date: z.string(), rating: z.number() })),
      nextCursor: nextCursorOutput,
      untrustedFields: untrustedFieldsOutput,
    }) satisfies z.ZodType<McpDayRatings>,
    // Rebuilt key by key: a rating's note must never leave, whatever the core hands over.
    call: async (actor, input) => {
      const reply = read(
        await getDayRatingsFor(identityOf(actor), {
          from: input.from,
          to: input.to,
          limit: input.limit,
          cursor: input.cursor,
        }),
      )
      if ('outcome' in reply) return reply
      return {
        data: {
          ratings: reply.data.ratings.map(({ date, rating }) => ({ date, rating })),
          nextCursor: reply.data.nextCursor,
          untrustedFields: reply.data.untrustedFields,
        },
      }
    },
  }),
])
