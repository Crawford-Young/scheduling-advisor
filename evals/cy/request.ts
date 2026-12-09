import { asSchema, tool, type SystemModelMessage, type Tool } from 'ai'
import { ADVISOR_TOOL_NAMES } from '@/lib/chat/modes/advisor-core'
import { buildSystemPrompt } from '@/lib/chat/system-prompt'
import { buildChatInstructions, toModelTurns, type Turn } from '@/lib/chat/request-parts'
import { CHAT_TOOL_DEFINITIONS } from '@/lib/chat/tool-definitions'
import {
  contextClock,
  formatContextDetailLine,
  formatContextEventLine,
  formatContextHabitLine,
  formatContextSeriesLine,
  renderContextBlock,
} from '@/lib/chat/context-format'
import type { EvalCase, EvalCaseContext } from './case-schema'

/**
 * A deliberately LOW characters-per-token figure, so the input estimate the
 * spend ledger reserves against errs high for any tokenizer.
 */
const RESERVE_CHARS_PER_TOKEN = 2
/** Allowance for request framing the provider adds around tools and messages. */
const RESERVE_OVERHEAD_TOKENS = 1000

/** One request to a model: what the chat route sends, minus tool executors. */
export interface ModelRequest {
  readonly model: string
  readonly instructions: SystemModelMessage[]
  readonly messages: Turn[]
  readonly tools: Record<string, Tool>
  readonly maxOutputTokens: number
  /** Upper-bound input size, used only to reserve spend before sending. */
  readonly estimatedInputTokens: number
}

/** The case's context as the route's volatile context block. */
export function renderCaseContext(context: EvalCaseContext): string {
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
      formatContextEventLine(event, clock),
      ...event.details.map(formatContextDetailLine),
    ])
    .join('\n')
  return renderContextBlock({
    todayStr: clock.todayStr,
    weekRange: clock.weekRange,
    timezone: context.timeZone,
    balance: context.credits,
    habitLines: context.habits
      .map((habit) => formatContextHabitLine({ ...habit, label: habit.pattern }))
      .join('\n'),
    eventLines,
    seriesLines: context.series
      .map((series) => formatContextSeriesLine({ ...series, label: series.pattern }))
      .join('\n'),
  })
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

/** Upper-bound token count for a request body of `chars` characters. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / RESERVE_CHARS_PER_TOKEN) + RESERVE_OVERHEAD_TOKENS
}

async function toolChars(tools: Record<string, Tool>): Promise<number> {
  let chars = 0
  for (const [name, definition] of Object.entries(tools)) {
    const schema = await asSchema(definition.inputSchema).jsonSchema
    chars += JSON.stringify({ name, description: definition.description, schema }).length
  }
  return chars
}

/**
 * The request the chat route would send for this case: the route's own system
 * prompt, system-message pair (cache breakpoint on the stable prefix), history
 * transform and tool definitions. No tool choice is set, as in the route.
 */
export async function buildEvalRequest(
  evalCase: EvalCase,
  model: string,
  maxOutputTokens: number,
): Promise<ModelRequest> {
  const instructions = buildChatInstructions(
    buildSystemPrompt(),
    renderCaseContext(evalCase.context),
  )
  const messages = toModelTurns([...evalCase.history, { role: 'user', content: evalCase.userTurn }])
  const tools = buildRecordOnlyTools()
  const chars = JSON.stringify({ instructions, messages }).length + (await toolChars(tools))
  return {
    model,
    instructions,
    messages,
    tools,
    maxOutputTokens,
    estimatedInputTokens: estimateTokens(chars),
  }
}
