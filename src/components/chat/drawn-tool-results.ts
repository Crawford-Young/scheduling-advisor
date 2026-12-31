import { CHECK_IN_PROPOSAL_TOOL_NAME, parseCheckInProposal } from '@/lib/chat/check-in-proposal'
import { parseHabitProposal } from '@/lib/chat/habit-proposal'
import { parseMeasureProposal } from '@/lib/chat/measure-proposal'
import { PLAN_CHANGE_TOOL_NAME, parsePlanChangeProposal } from '@/lib/chat/plan-change'
import { SERIES_CHANGE_TOOL_NAME, parseSeriesChangeProposal } from '@/lib/chat/series-change'

/**
 * The tool outputs `ToolResultRenderer` draws. Every other tool output (the
 * read tools `getWeekSchedule`/`getHabits` and the write tools
 * `createEvent(s)`/`updateEvent`/`deleteEvent`) only feeds the model and
 * renders as nothing; a `proposeMeasureEntry`, `proposeHabit`, `proposeCheckIn`,
 * `proposePlanChange` or `proposeSeriesChanges` output is drawn only when it is a proposal, never when
 * the tool refused, and a `proposeEvent` or `proposeAction`/`proposeChanges`
 * output that is a tool error (a template that is not the caller's, an event
 * that is fixed or not found) is not drawn. A plain module, so the message list
 * can ask without pulling in the renderer's card and server-action imports; the
 * renderer gates on the same predicate, so the two cannot drift.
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
  'proposeChanges',
  'proposeEvent',
  ...DRAWN_CARD_TOOL_NAMES,
])

export const MEASURE_PROPOSAL_TOOL_NAME = 'proposeMeasureEntry'
export const HABIT_PROPOSAL_TOOL_NAME = 'proposeHabit'
/** Proposal tools whose refusal is an error for the model, never a card. */
const REFUSABLE_PROPOSAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'proposeEvent',
  'proposeAction',
  'proposeChanges',
])

/** A tool's refusal (`{ error }`): an answer for the model, never a card. */
export function isToolError(result: unknown): boolean {
  return typeof result === 'object' && result !== null && 'error' in result
}

/** Whether `ToolResultRenderer` draws anything for this output of this tool. */
export function rendersToolResult(toolName: string, result?: unknown): boolean {
  if (toolName === MEASURE_PROPOSAL_TOOL_NAME) return parseMeasureProposal(result) !== null
  if (toolName === HABIT_PROPOSAL_TOOL_NAME) return parseHabitProposal(result) !== null
  if (toolName === CHECK_IN_PROPOSAL_TOOL_NAME) return parseCheckInProposal(result) !== null
  if (toolName === PLAN_CHANGE_TOOL_NAME) return parsePlanChangeProposal(result) !== null
  if (toolName === SERIES_CHANGE_TOOL_NAME) return parseSeriesChangeProposal(result) !== null
  if (REFUSABLE_PROPOSAL_TOOL_NAMES.has(toolName) && isToolError(result)) return false
  return DRAWN_TOOL_NAMES.has(toolName)
}

/** Every proposal is a card that waits for Confirm or Deny. */
export function isProposalCard(toolName: string, result?: unknown): boolean {
  return toolName.startsWith('propose') && rendersToolResult(toolName, result)
}
