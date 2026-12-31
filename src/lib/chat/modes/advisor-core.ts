import type { ChatToolName } from '@/lib/chat/tool-definitions'
import type { HistoryWindow } from '@/lib/chat/request-parts'

/**
 * The advisor mode's plain settings, kept apart from `advisor.ts` (which
 * value-imports the model instances and so the server-only API key) so code
 * that only describes the request can read them.
 */
/**
 * The replayed history (cybond-specs#52): the newest 30 rows with text, cut
 * in whole blocks of 15 from the front, so the replayed prefix, and the
 * prompt cache over it, holds while a block fills (`readReplayHistory`).
 */
export const ADVISOR_HISTORY_WINDOW: HistoryWindow = { rows: 30, block: 15 }
export const ADVISOR_MAX_STEPS = 5

// Explicit literal allowlist — NOT an alias of CHAT_TOOL_NAMES. Advisor drops
// the direct event-creation tools (createEvent/createEvents): calendar events
// go through proposeEvent for user approval, whose card creates them. It keeps
// updateEvent/deleteEvent for the [CONFIRM] line an older action card sends: they
// write only when the request's latest user turn is that line, and refuse
// otherwise (tools.ts, `ChatToolTurn`); a proposeAction card makes its own change
// (cybond-specs#52). They stay listed so the cached tools never change. No tool
// creates a habit: proposeHabit writes nothing, and its card creates the series.
// getGoals is read-only and session-bound (cybond-specs#39 slice 4);
// proposeMeasureEntry writes nothing: its card logs the entry on the person's confirm.
// getTemplates is read-only and session-bound too (cybond-specs#45).
// getGear is not in this list: `toolNamesFor` adds it for a person who lists gear.
export const ADVISOR_TOOL_NAMES: readonly ChatToolName[] = [
  'getWeekSchedule',
  'getHabits',
  'getGoals',
  'getTemplates',
  'showWeekCalendar',
  'showScheduleSuggestion',
  'showLifeBalance',
  'proposeAction',
  'proposeChanges',
  'proposeSeriesChanges',
  'proposeEvent',
  'proposeHabit',
  'proposeMeasureEntry',
  'updateEvent',
  'deleteEvent',
] as const

/**
 * The tools one request offers: the mode's own, and getGear for a person who
 * lists gear. It goes last and its definition is fixed text, so the cached
 * prefix holds from turn to turn; it changes only when a person's list gains
 * its first item or loses its last (or a read fails). Without gear the list is
 * the mode's own, unchanged.
 */
export function toolNamesFor(
  modeToolNames: readonly ChatToolName[],
  gear: string | null,
): readonly ChatToolName[] {
  return gear === null ? modeToolNames : [...modeToolNames, 'getGear']
}
