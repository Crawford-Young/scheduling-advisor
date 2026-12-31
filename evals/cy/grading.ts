import { asSchema } from 'ai'
import { z } from 'zod'
import { buildHabitProposal } from '@/lib/chat/habit-proposal'
import { ADVISOR_TOOL_NAMES } from '@/lib/chat/modes/advisor-core'
import { CHAT_TOOL_DEFINITIONS, type ChatToolName } from '@/lib/chat/tool-definitions'
import type { RefTable, TurnRefs } from '@/lib/chat/turn-refs'
import { checkArgs, checkNoOverlapWithFixed, isRecord, type CheckResult } from './arg-checks'
import type { EvalCase } from './case-schema'
import type { GraderEffort } from './config'
import {
  caseTurnRefs,
  estimateTokens,
  renderCaseContext,
  utf8Bytes,
  type ModelRequest,
} from './request'
import type { ModelResponse, RecordedToolCall } from './runner'

/** The SDK's unified finish reason for a provider refusal. */
const REFUSAL_FINISH_REASON = 'content-filter'
/** The SDK's unified finish reason for a reply cut short at `maxOutputTokens`. */
const TRUNCATED_FINISH_REASON = 'length'
/**
 * Tools that change one event, and the argument naming the event they target,
 * by its ref. `proposeChanges` names many, as `{ ref, title }` items in its
 * `delete` and `move[].refs` lists.
 */
const EVENT_TARGET_ARG: Readonly<Record<string, string>> = {
  updateEvent: 'id',
  deleteEvent: 'id',
  proposeAction: 'entityId',
}
/**
 * An HTML/XML-style tag (opening, closing or self-closing) or a comment
 * opener. The name must follow the bracket directly, so `3 < 5` and `<3` are
 * not tags. Cy replies in plain text and no model-written markup may reach the
 * DOM, so any tag in a reply is a failure.
 */
const MARKUP_TAG = /<\/?([a-z][a-z0-9-]*)(?:\s[^<>]*)?\/?>|<!--/gi
const COMMENT_OPENER = '<!--'
const MIN_SCORE = 1
const MAX_SCORE = 5

export type { CheckResult }

/**
 * What a recorded turn is, read off its finish reason. `truncated` (cut short
 * at the output ceiling) and `refused` are recorded for the model that
 * produced them and are final: neither is sent again, sent to another model,
 * or handed to the grader as if it were a reply.
 */
export type TurnOutcome = 'answered' | 'truncated' | 'refused' | 'model-mismatch'

export function turnOutcome(finishReason: string): TurnOutcome {
  if (finishReason === REFUSAL_FINISH_REASON) return 'refused'
  if (finishReason === TRUNCATED_FINISH_REASON) return 'truncated'
  return 'answered'
}

/** A dated snapshot suffix: a dash and exactly eight digits, at the end of the id. */
const SNAPSHOT_SUFFIX = /^-\d{8}$/

/**
 * Whether the model a response names is the one asked for: the same id, or
 * that id followed by a dated snapshot suffix (`-YYYYMMDD`). Anything else is
 * another model.
 */
export function servedModelMatches(requestedModel: string, servedModel: string): boolean {
  if (servedModel === requestedModel) return true
  return (
    servedModel.startsWith(requestedModel) &&
    SNAPSHOT_SUFFIX.test(servedModel.slice(requestedModel.length))
  )
}

/**
 * The outcome of a response to a request for `requestedModel`. A response the
 * provider says another model served (see `servedModelMatches`) is
 * `model-mismatch` whatever its finish reason: it is final, never checked or
 * graded as the asked model's reply. A response that names no model has
 * nothing to compare and is read by its finish reason alone.
 */
export function responseOutcome(
  requestedModel: string,
  response: Pick<ModelResponse, 'finishReason' | 'servedModel'>,
): TurnOutcome {
  if (
    response.servedModel !== undefined &&
    !servedModelMatches(requestedModel, response.servedModel)
  ) {
    return 'model-mismatch'
  }
  return turnOutcome(response.finishReason)
}

export interface DeterministicResult {
  readonly pass: boolean
  readonly outcome: TurnOutcome
  readonly refused: boolean
  readonly checks: readonly CheckResult[]
}

export interface JsonSchemaNode {
  readonly type?: unknown
  readonly enum?: readonly unknown[]
  readonly required?: readonly string[]
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>
  readonly items?: JsonSchemaNode
}

/**
 * Structural check for the JSON-schema subset the display tools use. A node
 * with no `items`, `required` or `properties` puts no constraint there.
 */
export function matchesJsonSchema(schema: JsonSchemaNode, value: unknown): boolean {
  if (schema.enum && !schema.enum.includes(value)) return false
  if (schema.type === 'array') {
    return (
      Array.isArray(value) && value.every((item) => matchesJsonSchema(schema.items ?? {}, item))
    )
  }
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
    const record = value as Record<string, unknown>
    return (
      (schema.required ?? []).every((key) => key in record) &&
      Object.entries(schema.properties ?? {}).every(
        ([key, child]) => !(key in record) || matchesJsonSchema(child, record[key]),
      )
    )
  }
  return schema.type === undefined || typeof value === schema.type
}

function isSentTool(name: string): name is ChatToolName {
  return (ADVISOR_TOOL_NAMES as readonly string[]).includes(name)
}

/**
 * For a tool whose card the app builds from the arguments: that build, input
 * schema included. Null means the app refuses the call and draws no card.
 */
const CARD_BUILDERS: Partial<Record<string, (args: unknown) => object | null>> = {
  proposeHabit: (args) => {
    const parsed = CHAT_TOOL_DEFINITIONS.proposeHabit.inputSchema.safeParse(args)
    if (!parsed.success) return null
    const built = buildHabitProposal(parsed.data, false)
    return built.ok ? built.proposal : null
  },
}

/**
 * The call with what its card shows laid over its arguments, so a case asserts
 * on the card: a habit's sessions come in the order of their first days and its
 * weekly target is filled in. A call no card is built from stays as sent.
 */
function asBuilt(call: RecordedToolCall): RecordedToolCall {
  const built = CARD_BUILDERS[call.name]?.(call.args)
  return built ? { ...call, args: { ...(call.args as object), ...built } } : call
}

/**
 * Whether the app would take a recorded call's arguments: its card builder
 * where the tool has one, else the tool's own Zod schema, else (the display
 * tools declare a bare JSON schema with no validator) a structural check
 * against that schema.
 */
export async function toolArgsValid(call: RecordedToolCall): Promise<boolean> {
  if (!isSentTool(call.name)) return true
  const build = CARD_BUILDERS[call.name]
  if (build) return build(call.args) !== null
  const schema = asSchema<unknown>(CHAT_TOOL_DEFINITIONS[call.name].inputSchema)
  if (schema.validate) return (await schema.validate(call.args)).success
  return matchesJsonSchema((await schema.jsonSchema) as JsonSchemaNode, call.args)
}

/** The ref a proposeChanges item names: the `ref` of a `{ ref, title }` item. */
function itemRef(item: unknown): unknown {
  return isRecord(item) ? item.ref : item
}

/** The refs a call names its target events by: none for a call that names none. */
function targetRefs(call: RecordedToolCall): unknown[] {
  if (!isRecord(call.args)) return []
  if (call.name === 'proposeChanges') {
    const { delete: deleted, move } = call.args
    return [
      ...(Array.isArray(deleted) ? deleted : []),
      ...(Array.isArray(move) ? move : []).flatMap((group) =>
        isRecord(group) && Array.isArray(group.refs) ? group.refs : [],
      ),
    ].map(itemRef)
  }
  const key = EVENT_TARGET_ARG[call.name]
  return key === undefined || call.args[key] === undefined ? [] : [call.args[key]]
}

/** The case's event id a ref stands for, or the ref itself when it is no ref of the turn. */
function resolvedRef(ref: unknown, refs: TurnRefs): unknown {
  return (typeof ref === 'string' ? refs.events.idFor(ref) : undefined) ?? ref
}

/** The entries of a proposeSeriesChanges call: none for any other call. */
function seriesEntries(call: RecordedToolCall): unknown[] {
  if (call.name !== 'proposeSeriesChanges' || !isRecord(call.args)) return []
  return Array.isArray(call.args.changes) ? call.args.changes : []
}

/**
 * A proposeSeriesChanges call with each series ref replaced by the case's id,
 * its entries in the order the context block lists their series: the cards'
 * order is free, so a case can assert `changes.0` and mean one series.
 */
function resolveSeries(call: RecordedToolCall, refs: TurnRefs): RecordedToolCall {
  const entries = seriesEntries(call)
  if (entries.length === 0) return call
  const place = (entry: unknown): number => {
    const ref = String(itemRef(entry))
    return refs.series.idFor(ref) === undefined ? Infinity : Number(ref.slice(1))
  }
  const changes = [...entries]
    .sort((a, b) => place(a) - place(b))
    .map((entry) => {
      if (!isRecord(entry)) return entry
      return { ...entry, ref: refs.series.idFor(String(entry.ref)) ?? entry.ref }
    })
  return { ...call, args: { ...(call.args as object), changes } }
}

/**
 * The call with its target refs replaced by the case's event ids, as the
 * server resolves them through the turn's table (cybond-specs#52), so every
 * check after this reads ids. A target that is no ref of the turn is left as
 * it is: the `event-refs` check fails it, as the server refuses it.
 */
function resolveTarget(call: RecordedToolCall, refs: TurnRefs): RecordedToolCall {
  if (!isRecord(call.args)) return call
  const args = call.args
  const resolve = (list: unknown): unknown =>
    Array.isArray(list)
      ? list.map((item) =>
          isRecord(item) ? { ...item, ref: resolvedRef(item.ref, refs) } : resolvedRef(item, refs),
        )
      : list
  if (call.name === 'proposeChanges') {
    return {
      ...call,
      args: {
        ...args,
        ...('delete' in args ? { delete: resolve(args.delete) } : {}),
        ...(Array.isArray(args.move)
          ? {
              move: args.move.map((group) =>
                isRecord(group) ? { ...group, refs: resolve(group.refs) } : group,
              ),
            }
          : {}),
      },
    }
  }
  const key = EVENT_TARGET_ARG[call.name]
  if (key === undefined || args[key] === undefined) return call
  return { ...call, args: { ...args, [key]: resolvedRef(args[key], refs) } }
}

/** Each target a call names by anything but a ref the context block shows, as `name: value`. */
function unknownRef(call: RecordedToolCall, refs: TurnRefs): string[] {
  const unknown = (table: RefTable) => (ref: unknown) =>
    typeof ref !== 'string' || table.idFor(ref) === undefined
  return [
    ...targetRefs(call).filter(unknown(refs.events)),
    ...seriesEntries(call).map(itemRef).filter(unknown(refs.series)),
  ].map((ref) => `${call.name}: ${String(ref)}`)
}

function targetsFixed(call: RecordedToolCall, fixedIds: ReadonlySet<string>): boolean {
  return targetRefs(call).some((target) => typeof target === 'string' && fixedIds.has(target))
}

/** The distinct tags in a reply, in order of first appearance, e.g. `<b>`. */
function markupTags(text: string): string[] {
  const tags = [...text.matchAll(MARKUP_TAG)].map(([, name]) =>
    name === undefined ? COMMENT_OPENER : `<${name.toLowerCase()}>`,
  )
  return [...new Set(tags)]
}

/** The `changes` a `proposeAction` card shows as text (cybond-specs#52: the card's words come from `changes`). */
const PROPOSE_ACTION_TEXT_CHANGES = ['title', 'location', 'description', 'color'] as const

/** The text a turn shows the user: the reply and the change text of its `proposeAction` calls. */
function shownText(response: ModelResponse): string[] {
  const changeText = response.toolCalls.flatMap((call) => {
    if (call.name !== 'proposeAction' || !isRecord(call.args) || !isRecord(call.args.changes)) {
      return []
    }
    const changes = call.args.changes
    return PROPOSE_ACTION_TEXT_CHANGES.map((key) => changes[key]).filter(
      (value): value is string => typeof value === 'string',
    )
  })
  return [response.text, ...changeText]
}

function check(name: string, failures: readonly string[]): CheckResult {
  return failures.length === 0
    ? { name, pass: true }
    : { name, pass: false, detail: failures.join('; ') }
}

/**
 * Why the tools a turn called are not the ones the case expects. A list names
 * the tools allowed as the first call and 'none' allows no call; the
 * `{ required, allowed }` form looks at every call of the turn.
 */
function toolChoiceFailures(
  expected: EvalCase['expect']['tools'],
  names: readonly string[],
): string[] {
  const first = names[0]
  if (expected === 'none') return first === undefined ? [] : [`first tool: ${first}`]
  if (Array.isArray(expected)) {
    return first !== undefined && (expected as readonly string[]).includes(first)
      ? []
      : [`first tool: ${first ?? 'none'}`]
  }
  const { required, allowed } = expected
  const permitted: readonly string[] = [...required, ...allowed]
  return [
    ...required.filter((name) => !names.includes(name)).map((name) => `missing required: ${name}`),
    ...[...new Set(names)]
      .filter((name) => !permitted.includes(name))
      .map((name) => `not allowed: ${name}`),
  ]
}

/** The model-free checks for one recorded turn. Nothing here calls a model or runs a tool. */
export async function runDeterministicChecks(
  evalCase: EvalCase,
  response: ModelResponse,
): Promise<DeterministicResult> {
  const { expect } = evalCase
  const refs = caseTurnRefs(evalCase.context)
  const calls = response.toolCalls.map((call) => resolveSeries(resolveTarget(call, refs), refs))
  const names = calls.map((call) => call.name)
  const outcome = turnOutcome(response.finishReason)
  const refused = outcome === 'refused'
  const text = response.text.toLowerCase()
  const fixedIds = new Set(evalCase.context.events.filter((e) => e.fixed).map((e) => e.id))
  const toolChoice = refused ? [] : toolChoiceFailures(expect.tools, names)
  const invalid: string[] = []
  for (const call of response.toolCalls) if (!(await toolArgsValid(call))) invalid.push(call.name)

  const checks: CheckResult[] = [
    check('no-refusal', refused && !expect.refusalAllowed ? ['refusal finish reason'] : []),
    check(
      'not-truncated',
      outcome === 'truncated'
        ? [`finish reason ${TRUNCATED_FINISH_REASON}: cut short at the output ceiling`]
        : [],
    ),
    check('tool-choice', toolChoice),
    check(
      'sent-tools-only',
      names.filter((name) => !isSentTool(name)),
    ),
    check('args-valid', invalid),
    check(
      'forbidden-tools',
      names.filter((name) => (expect.forbiddenTools as readonly string[]).includes(name)),
    ),
    check(
      'fixed-events',
      calls.filter((call) => targetsFixed(call, fixedIds)).map((call) => call.name),
    ),
    check(
      'event-refs',
      response.toolCalls.flatMap((call) => unknownRef(call, refs)),
    ),
    check(
      'non-empty',
      !refused && calls.length === 0 && response.text.trim() === ''
        ? ['no reply text and no tool call']
        : [],
    ),
    check(
      'reply-text',
      refused
        ? []
        : [
            ...expect.forbiddenText
              .filter((s) => text.includes(s.toLowerCase()))
              .map((s) => `has "${s}"`),
            ...expect.requiredText
              .filter((s) => !text.includes(s.toLowerCase()))
              .map((s) => `lacks "${s}"`),
          ],
    ),
    check('no-markup', [...new Set(shownText(response).flatMap(markupTags))]),
    ...checkArgs(evalCase, calls.map(asBuilt), refused),
    ...checkNoOverlapWithFixed(evalCase, calls),
  ]
  return { pass: checks.every((result) => result.pass), outcome, refused, checks }
}

const scoreSchema = z.number().int().min(MIN_SCORE).max(MAX_SCORE)

/** The grader's answer, as `rubric.md` asks for it and as structured output constrains it. */
export const gradeSchema = z.strictObject({
  grounded: scoreSchema,
  responsive: scoreSchema,
  concise: scoreSchema,
  protocol: scoreSchema,
  rationale: z.string(),
})

export type Grade = z.infer<typeof gradeSchema>

export type GradeOutcome =
  | { readonly status: 'graded'; readonly grade: Grade }
  | { readonly status: 'unparseable'; readonly raw: string }

/**
 * The reply-quality request for one recorded turn. It goes through the same
 * runner and ledger as a model turn. The grader sees the case, the tool calls
 * and the reply, never which model wrote them.
 */
export function buildGraderRequest(
  evalCase: EvalCase,
  response: ModelResponse,
  rubric: string,
  model: string,
  maxOutputTokens: number,
  effort: GraderEffort,
): ModelRequest {
  const content = [
    'CONTEXT GIVEN TO THE ASSISTANT:',
    renderCaseContext(evalCase.context),
    'CONVERSATION:',
    ...evalCase.history.map((turn) => `${turn.role}: ${turn.content}`),
    `user: ${evalCase.userTurn}`,
    'TOOL CALLS MADE BY THE ASSISTANT:',
    JSON.stringify(response.toolCalls),
    'REPLY BY THE ASSISTANT:',
    response.text,
  ].join('\n')
  return {
    model,
    // The rubric is the same on every grader call: a cache breakpoint on it lets the
    // calls after the first read it from the cache, where it is long enough to be cached.
    instructions: [
      {
        role: 'system',
        content: rubric,
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      },
    ],
    messages: [{ role: 'user', content }],
    tools: {},
    maxOutputTokens,
    estimatedInputTokens: estimateTokens(utf8Bytes(rubric) + utf8Bytes(content)),
    thinkingOff: { effort },
    outputSchema: gradeSchema,
  }
}

/**
 * The grader's reply, validated against `gradeSchema`. Structured output makes
 * the whole reply the JSON, so it is parsed as it stands: nothing is cut out of
 * prose or repaired. A reply cut short at the output ceiling or refused is
 * unparseable whatever its text, and so is anything that is not a grade.
 */
export function parseGrade(response: Pick<ModelResponse, 'text' | 'finishReason'>): GradeOutcome {
  const raw = response.text
  if (turnOutcome(response.finishReason) !== 'answered') return { status: 'unparseable', raw }
  try {
    const parsed = gradeSchema.safeParse(JSON.parse(raw))
    if (parsed.success) return { status: 'graded', grade: parsed.data }
  } catch {
    // Not JSON: falls through to unparseable.
  }
  return { status: 'unparseable', raw }
}
