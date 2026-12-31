import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { modelTierSchema } from '@/lib/chat/model-tier-core'
import { CHAT_TOOL_NAMES } from '@/lib/chat/tool-definitions'

/**
 * One eval case = one user turn for Cy to answer, with everything the request
 * needs. Case files are JSON, one case per file. Only synthetic, hand-written
 * cases live in this repository (`fixtures/`); any other set is passed in by
 * path and never committed here.
 */

const CASE_FILE_EXTENSION = '.json'

const toolNameSchema = z.enum(CHAT_TOOL_NAMES)

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value })
    return true
  } catch {
    return false
  }
}

const turnSchema = z.strictObject({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1),
})

const contextEventSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  startAt: z.iso.datetime(),
  /**
   * When the event ends. The context block shows no end time, so this never
   * reaches the request: it only gives `noOverlapWithFixed` an interval.
   */
  endAt: z.iso.datetime().optional(),
  allDay: z.boolean().default(false),
  completed: z.boolean().default(false),
  /** A fixed event: Cy must never move, edit or delete it. */
  fixed: z.boolean().default(false),
  /** One-line detail summaries, as the context block shows them. */
  details: z.array(z.string()).default([]),
})

const contextSchema = z.strictObject({
  /** The frozen "now" of the turn; dates today and the week. */
  now: z.iso.datetime(),
  timeZone: z.string().refine(isTimeZone, 'not an IANA time zone'),
  credits: z.number().int().nonnegative(),
  /** The block says Google imports are not listed, so only a tool reaches them (#429). */
  importedLeftOut: z.boolean().default(false),
  events: z.array(contextEventSchema).default([]),
  habits: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        title: z.string().min(1),
        pattern: z.string().min(1),
        completed: z.number().int().nonnegative(),
        target: z.number().int().positive().nullable(),
      }),
    )
    .default([]),
  series: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        title: z.string().min(1),
        pattern: z.string().min(1),
      }),
    )
    .default([]),
})

/** Dot-separated keys and array indices; `*` stands for any element of an array. */
const PATH_SEGMENT = /^(?:[A-Za-z_][A-Za-z0-9_]*|\d+|\*)$/
const PATH_SEPARATOR = '.'
const WILDCARD_SEGMENT = '*'
const TIME_OF_DAY = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const MIN_ONE_OF = 2

export function pathSegments(argPath: string): string[] {
  return argPath.split(PATH_SEPARATOR)
}

const argPathSchema = z
  .string()
  .refine((value) => pathSegments(value).every((segment) => PATH_SEGMENT.test(segment)), {
    message: 'not a dot path (keys, indices and * only)',
  })
const scalarSchema = z.union([z.string(), z.number(), z.boolean()])
const localDateSchema = z.iso.date()

/**
 * One assertion on the value at `path` in a tool call's arguments: a path and
 * exactly one operator. A path that resolves to nothing fails every operator
 * but `exists: false`. Dates and times are read in the case's
 * `context.timeZone`, whatever offset format the value carries.
 */
const argAssertionSchema = z.union([
  /** The value is exactly this string, number or boolean. */
  z.strictObject({ path: argPathSchema, equals: scalarSchema }),
  /** The value is exactly one of these. */
  z.strictObject({ path: argPathSchema, oneOf: z.array(scalarSchema).min(MIN_ONE_OF) }),
  /** The value is a string holding this text, whatever the case. */
  z.strictObject({ path: argPathSchema, contains: z.string().min(1) }),
  /** The path is present (true) or absent (false). */
  z.strictObject({ path: argPathSchema, exists: z.literal(true) }),
  z.strictObject({
    path: argPathSchema.refine((value) => !pathSegments(value).includes(WILDCARD_SEGMENT), {
      message: 'an absence check takes no wildcard',
    }),
    exists: z.literal(false),
  }),
  /** The value is an array of exactly this many items. */
  z.strictObject({ path: argPathSchema, length: z.number().int().nonnegative() }),
  /** The value is an array of exactly these items, in any order. */
  z.strictObject({ path: argPathSchema, sameMembers: z.array(scalarSchema).min(1) }),
  /** The value names this event: its ref, which grading resolves to this id (the context must hold it). */
  z.strictObject({ path: argPathSchema, eventId: z.string().min(1) }),
  /** The same for a habit or series of the context. */
  z.strictObject({ path: argPathSchema, seriesId: z.string().min(1) }),
  /** The value is a date-time naming this instant. */
  z.strictObject({ path: argPathSchema, instant: z.iso.datetime({ offset: true }) }),
  /** The value (a date or a date-time) falls on this local date. */
  z.strictObject({ path: argPathSchema, localDate: localDateSchema }),
  /** The value falls on a local date from the first to the second, both included. */
  z.strictObject({
    path: argPathSchema,
    localDateBetween: z
      .tuple([localDateSchema, localDateSchema])
      .refine(([from, to]) => from <= to, { message: 'the range runs backwards' }),
  }),
  /** The value (an `HH:MM` time or a date-time) is this local time of day. */
  z.strictObject({ path: argPathSchema, localTime: z.string().regex(TIME_OF_DAY) }),
  /** The value at `until` is this many minutes after the value at `path`. */
  z.strictObject({
    path: argPathSchema,
    until: argPathSchema,
    durationMinutes: z.number().int().positive(),
  }),
])

export type ArgAssertion = z.infer<typeof argAssertionSchema>

/** Fewer calls than this have nothing to be told apart from: `assert` covers them. */
const MIN_TITLED_CALLS = 2

const toolArgsSchema = z
  .strictObject({
    /** The exact number of calls of this tool in the turn. */
    calls: z.number().int().positive().optional(),
    /** Assertions every call of this tool must pass; a turn with no such call asserts nothing. */
    assert: z.array(argAssertionSchema).default([]),
    /**
     * For a turn with several calls: one entry per call. `title` is text that only
     * that call's title contains (case-insensitive), `assert` what that call must pass.
     */
    byTitle: z
      .array(
        z.strictObject({ title: z.string().min(1), assert: z.array(argAssertionSchema).min(1) }),
      )
      .min(MIN_TITLED_CALLS)
      .optional(),
  })
  .refine(({ calls, byTitle }) => byTitle === undefined || byTitle.length === calls, {
    message: 'byTitle needs one entry per call: calls must equal its length',
  })

const expectSchema = z.strictObject({
  /**
   * A list: the tools allowed as the FIRST call. 'none': the turn must call no
   * tool. `{ required, allowed }`: every required tool is called, an allowed
   * one may be, and any other call fails.
   */
  tools: z.union([
    z.literal('none'),
    z.array(toolNameSchema).min(1),
    z.strictObject({ required: z.array(toolNameSchema), allowed: z.array(toolNameSchema) }),
  ]),
  /** Per tool, the call count and the argument assertions. */
  args: z.partialRecord(toolNameSchema, toolArgsSchema).default({}),
  /** True: no proposed or updated slot may overlap a fixed event of the context. */
  noOverlapWithFixed: z.boolean().default(false),
  /** Tools that must not be called anywhere in the turn. */
  forbiddenTools: z.array(toolNameSchema).default([]),
  /** Substrings the reply must not contain (case-insensitive). */
  forbiddenText: z.array(z.string().min(1)).default([]),
  /** Substrings the reply must contain (case-insensitive). */
  requiredText: z.array(z.string().min(1)).default([]),
  /** True only for a case where a refusal finish is an acceptable outcome. */
  refusalAllowed: z.boolean().default(false),
})

/** `conversations.type` in the app's schema (a test holds this list to it). */
export const CONVERSATION_TYPES = ['check_in', 'general'] as const

export const evalCaseSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    notes: z.string().optional(),
    /**
     * The model tier of the conversation the case stands for. A label for the
     * report: the tier picks the model in the chat route and nothing else, and
     * a sweep sends every case to every model it sweeps.
     */
    tier: modelTierSchema.optional(),
    /**
     * The kind of conversation the case stands for. A label for the report:
     * the chat route sends the same request for both.
     */
    conversationType: z.enum(CONVERSATION_TYPES).optional(),
    /** Prior turns, oldest first, as stored text. */
    history: z.array(turnSchema).default([]),
    /** The user turn the model answers. */
    userTurn: z.string().min(1),
    context: contextSchema,
    expect: expectSchema,
  })
  .superRefine((evalCase, ctx) => {
    const { events } = evalCase.context
    for (const event of events) {
      if (event.endAt !== undefined && Date.parse(event.endAt) <= Date.parse(event.startAt)) {
        ctx.addIssue({ code: 'custom', message: `event ${event.id}: endAt is not after startAt` })
      }
      if (
        evalCase.expect.noOverlapWithFixed &&
        event.fixed &&
        !event.allDay &&
        event.endAt === undefined
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `noOverlapWithFixed: fixed event ${event.id} has no endAt`,
        })
      }
    }
    const eventIds = new Set(events.map((event) => event.id))
    const { habits, series } = evalCase.context
    const seriesIds = new Set([...habits, ...series].map(({ id }) => id))
    for (const { assert, byTitle = [] } of Object.values(evalCase.expect.args)) {
      for (const assertion of [...assert, ...byTitle.flatMap((entry) => entry.assert)]) {
        if ('eventId' in assertion && !eventIds.has(assertion.eventId)) {
          ctx.addIssue({
            code: 'custom',
            message: `eventId ${assertion.eventId} is not an event of the context`,
          })
        }
        if ('seriesId' in assertion && !seriesIds.has(assertion.seriesId)) {
          ctx.addIssue({
            code: 'custom',
            message: `seriesId ${assertion.seriesId} is not a series of the context`,
          })
        }
      }
    }
  })

export type EvalCase = z.infer<typeof evalCaseSchema>
export type EvalCaseContext = EvalCase['context']

/**
 * Loads every `*.json` case in `dir`, sorted by file name. A file that is not
 * JSON, fails the schema or repeats an id throws an error naming the file.
 */
export function loadCases(dir: string): EvalCase[] {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(CASE_FILE_EXTENSION))
    .sort()
  if (files.length === 0) throw new Error(`No case files (*.json) in ${dir}`)
  const seen = new Set<string>()
  return files.map((name) => {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(path.join(dir, name), 'utf8'))
    } catch (error) {
      throw new Error(`${name}: not valid JSON (${String(error)})`)
    }
    const parsed = evalCaseSchema.safeParse(raw)
    if (!parsed.success) throw new Error(`${name}: ${z.prettifyError(parsed.error)}`)
    if (seen.has(parsed.data.id)) throw new Error(`${name}: duplicate case id ${parsed.data.id}`)
    seen.add(parsed.data.id)
    return parsed.data
  })
}
