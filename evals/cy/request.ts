import { createHash } from 'node:crypto'
import {
  asSchema,
  tool,
  type FlexibleSchema,
  type ModelMessage,
  type SystemModelMessage,
  type Tool,
} from 'ai'
import { ADVISOR_TOOL_NAMES } from '@/lib/chat/modes/advisor-core'
import { buildSystemPrompt } from '@/lib/chat/system-prompt'
import { buildChatInstructions, buildChatMessages, toModelTurns } from '@/lib/chat/request-parts'
import { CHAT_TOOL_DEFINITIONS } from '@/lib/chat/tool-definitions'
import {
  contextClock,
  formatContextDetailLine,
  formatContextEventLine,
  formatContextHabitLine,
  formatContextSeriesLine,
  renderContextBlock,
} from '@/lib/chat/context-format'
import { createTurnRefs, type TurnRefs } from '@/lib/chat/turn-refs'
import type { EvalCase, EvalCaseContext } from './case-schema'
import type { GraderEffort } from './config'

/**
 * Allowance for what the provider adds around the text we send (message and
 * tool framing, its own tool-use preamble). This part is an allowance, not a
 * proof: the ledger ends the run if a bill ever comes in above a reservation.
 */
const RESERVE_OVERHEAD_TOKENS = 1000

/** One request to a model: what the chat route sends, minus tool executors. */
export interface ModelRequest {
  readonly model: string
  readonly instructions: SystemModelMessage[]
  readonly messages: ModelMessage[]
  readonly tools: Record<string, Tool>
  readonly maxOutputTokens: number
  /** One token per UTF-8 byte sent plus a framing allowance; used only to reserve spend before sending. */
  readonly estimatedInputTokens: number
  /**
   * Set on grader requests only: thinking off, at this effort, both sent
   * explicitly. A turn never carries it, so it goes out as the chat route sends it.
   */
  readonly thinkingOff?: { readonly effort: GraderEffort }
  /**
   * Set on grader requests only: the schema the reply must match, sent as the
   * provider's native structured output. A turn never carries it.
   */
  readonly outputSchema?: FlexibleSchema<unknown>
}

/**
 * The case's context as the route's volatile context block, each line named by
 * its short ref as the route names it (cybond-specs#52): events in line order,
 * then habits and series. `refs` is filled as the lines are drawn; the same
 * case always gets the same refs.
 */
export function renderCaseContext(
  context: EvalCaseContext,
  refs: TurnRefs = createTurnRefs(),
): string {
  const clock = contextClock(new Date(context.now), context.timeZone)
  const eventLines = context.events
    .map((event) => ({ ...event, startAt: new Date(event.startAt) }))
    .filter(
      (event) =>
        event.startAt.getTime() >= clock.weekStart.getTime() &&
        event.startAt.getTime() < clock.weekEnd.getTime(),
    )
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
    .flatMap((event) => [
      formatContextEventLine({ ...event, ref: refs.events.refFor(event.id) }, clock),
      ...event.details.map(formatContextDetailLine),
    ])
    .join('\n')
  return renderContextBlock({
    todayStr: clock.todayStr,
    weekRange: clock.weekRange,
    timezone: context.timeZone,
    balance: context.credits,
    importedLeftOut: context.importedLeftOut,
    habitLines: context.habits
      .map((habit) =>
        formatContextHabitLine({
          ...habit,
          ref: refs.series.refFor(habit.id),
          label: habit.pattern,
        }),
      )
      .join('\n'),
    eventLines,
    seriesLines: context.series
      .map((series) =>
        formatContextSeriesLine({
          ...series,
          ref: refs.series.refFor(series.id),
          label: series.pattern,
        }),
      )
      .join('\n'),
  })
}

/**
 * The refs the case's context block names its lines by: what the route's one
 * table for the turn would hold, so grading can resolve a call's ref to the
 * case's event as the server does.
 */
export function caseTurnRefs(context: EvalCaseContext): TurnRefs {
  const refs = createTurnRefs()
  renderCaseContext(context, refs)
  return refs
}

/**
 * The advisor's tools as the model sees them (name, description, input
 * schema) with NO `execute`: a tool call comes back as data and is recorded,
 * never run, so nothing here can reach a database.
 */
export function buildRecordOnlyTools(): Record<string, Tool> {
  return Object.fromEntries(
    ADVISOR_TOOL_NAMES.map((name) => [name, tool(CHAT_TOOL_DEFINITIONS[name]) as Tool]),
  )
}

/** The UTF-8 size of a text, which is how the request body carries it. */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * Input tokens to reserve for a request whose text is `bytes` UTF-8 bytes: one
 * token per byte, plus the framing allowance. A token covers at least one
 * byte of the text it encodes, so the byte count bounds the token count of
 * that text whatever the script (ASCII, CJK, emoji).
 */
export function estimateTokens(bytes: number): number {
  return bytes + RESERVE_OVERHEAD_TOKENS
}

async function toolBytes(tools: Record<string, Tool>): Promise<number> {
  let bytes = 0
  for (const [name, definition] of Object.entries(tools)) {
    const schema = await asSchema(definition.inputSchema).jsonSchema
    bytes += utf8Bytes(JSON.stringify({ name, description: definition.description, schema }))
  }
  return bytes
}

/**
 * The request the chat route would send for this case: the route's own system
 * prompt (one cached system message), history transform, context block opening
 * the newest user turn, cache breakpoint on the reply before it, and tool
 * definitions (cybond-specs#52). No tool choice is set, as in the route.
 */
export async function buildEvalRequest(
  evalCase: EvalCase,
  model: string,
  maxOutputTokens: number,
): Promise<ModelRequest> {
  const instructions = buildChatInstructions(buildSystemPrompt())
  const messages = buildChatMessages(
    toModelTurns([...evalCase.history, { role: 'user', content: evalCase.userTurn }]),
    renderCaseContext(evalCase.context),
  )
  const tools = buildRecordOnlyTools()
  const bytes = utf8Bytes(JSON.stringify({ instructions, messages })) + (await toolBytes(tools))
  return {
    model,
    instructions,
    messages,
    tools,
    maxOutputTokens,
    estimatedInputTokens: estimateTokens(bytes),
  }
}

/** Where a request puts its parts and cache marks, shown on placeholder text. */
export interface RequestLayout {
  readonly instructions: SystemModelMessage[]
  readonly messages: ModelMessage[]
}

/**
 * The route's request layout (cybond-specs#52): placeholder text run through
 * the route's own builders, so where the context block and the cache marks sit
 * is part of the fingerprint without any case's text in it.
 */
export function requestLayout(): RequestLayout {
  return {
    instructions: buildChatInstructions('<system>'),
    messages: buildChatMessages(
      [
        { role: 'user', content: '<earlier turn>' },
        { role: 'assistant', content: '<reply>' },
        { role: 'user', content: '<turn>' },
      ],
      '<context>',
    ),
  }
}

/**
 * A sha-256 of what every turn request shares before the case: the system prompt, the request
 * layout, and each tool's name, description and input schema, in the order they are sent. A
 * measurement records it so a later run can tell the request shape it was taken on from the one
 * that would be sent now.
 */
export async function fingerprintPrefix(
  systemPrompt: string,
  tools: Record<string, Tool>,
  layout: RequestLayout = requestLayout(),
): Promise<string> {
  const described = []
  for (const [name, definition] of Object.entries(tools)) {
    const schema = await asSchema(definition.inputSchema).jsonSchema
    described.push({ name, description: definition.description, schema })
  }
  return createHash('sha256')
    .update(JSON.stringify({ systemPrompt, layout, tools: described }))
    .digest('hex')
}

/** The fingerprint of the request prefix the harness would send now. */
export function requestPrefixFingerprint(): Promise<string> {
  return fingerprintPrefix(buildSystemPrompt(), buildRecordOnlyTools())
}
