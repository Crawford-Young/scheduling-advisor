/**
 * The tool outputs `ToolResultRenderer` draws. Every other tool output (the
 * read tools `getWeekSchedule`/`getHabits` and the write tools
 * `createEvent(s)`/`updateEvent`/`deleteEvent`) only feeds the model and
 * renders as nothing. A plain module, so the message list can ask without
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

/** Whether `ToolResultRenderer` draws anything for an output of this tool. */
export function rendersToolResult(toolName: string): boolean {
  return DRAWN_TOOL_NAMES.has(toolName)
}
