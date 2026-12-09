import { parseMeasureProposal } from '@/lib/chat/measure-proposal'

/**
 * The tool outputs `ToolResultRenderer` draws. Every other tool output (the
 * read tools `getWeekSchedule`/`getHabits` and the write tools
 * `createEvent(s)`/`updateEvent`/`deleteEvent`) only feeds the model and
 * renders as nothing; a `proposeMeasureEntry` output is drawn only when it is
 * a proposal, never when the tool refused. A plain module, so the message list can ask without
 * pulling in the renderer's card and server-action imports; the renderer gates
 * on the same predicate, so the two cannot drift.
 */
export const DRAWN_CARD_TOOL_NAMES = [
  // Legacy cards: still drawn for old persisted messages (see docs/agents/chat.md).
  'showTaskCard',
  'showHabitCard',
  'showGoalCard',
  'showReflectionCard',
  'showScheduleSuggestion',
  'showLifeBalance',
] as const

export type DrawnCardToolName = (typeof DRAWN_CARD_TOOL_NAMES)[number]

const DRAWN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'showWeekCalendar',
  'proposeAction',
  'proposeEvent',
  ...DRAWN_CARD_TOOL_NAMES,
])

export const MEASURE_PROPOSAL_TOOL_NAME = 'proposeMeasureEntry'

/** Whether `ToolResultRenderer` draws anything for this output of this tool. */
export function rendersToolResult(toolName: string, result?: unknown): boolean {
  if (toolName === MEASURE_PROPOSAL_TOOL_NAME) return parseMeasureProposal(result) !== null
  return DRAWN_TOOL_NAMES.has(toolName)
}
