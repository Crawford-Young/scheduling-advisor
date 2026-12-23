import { auth } from '@/auth'
import { getUserEvents } from '@/server/queries/events'
import { getTokenBalance } from '@/server/queries/tokens'
import { getSeriesForUser, type SeriesRowDb } from '@/server/queries/series'
import { listTrackedSeries } from '@/lib/habits'
import { formatSeriesLabel } from '@/lib/pattern-label'
import {
  MAX_DETAIL_LINES,
  MAX_DETAIL_LINES_PER_EVENT,
  summarizeDetailBlocks,
} from '@/lib/chat/detail-summary'
import { parseStoredDetails } from '@/lib/schemas/detail-blocks'
import {
  contextClock,
  formatContextDetailLine,
  formatContextEventLine,
  formatContextHabitLine,
  formatContextSeriesLine,
  renderContextBlock,
} from '@/lib/chat/context-format'
import type { TurnRefs } from '@/lib/chat/turn-refs'

// `formatSeriesLabel`'s time rendering — the context block is a fixed
// convention (not user-preference-threaded), 24h keeps it compact/unambiguous
// for the model.
const SERIES_LABEL_USE_24H = true
// The whole label goes through the block's data cleaning, so typed titles may be in it.
const SERIES_LABEL_OPTIONS = { slotTitles: true } as const
// The repeating-series block (untracked event_series rows) has no natural time-window bound the way `eventLines` bounds itself to the
// current week — cap the line count directly so an unbounded rule count can
// never blow up the context block.
const MAX_STANDALONE_SERIES_LINES = 20
// The habits block is capped the same way: a user with many tracked series
// must never blow up the context block.
const MAX_HABIT_LINES = 20

/**
 * `[ref] Title — <series label>` lines for untracked series, capped for token
 * budget. A series merged into another is listed only as that one.
 */
function repeatingSeriesLines(seriesList: readonly SeriesRowDb[], refs: TurnRefs): string {
  return seriesList
    .filter((series) => !series.tracked && series.mergedIntoId == null)
    .slice(0, MAX_STANDALONE_SERIES_LINES)
    .map((series) =>
      formatContextSeriesLine({
        ref: refs.series.refFor(series.id),
        title: series.title,
        label: formatSeriesLabel(series, SERIES_LABEL_USE_24H, SERIES_LABEL_OPTIONS),
      }),
    )
    .join('\n')
}

/**
 * Volatile chat context block (dates + this-week user data). It opens the newest
 * user turn, after the history cache mark, so its churn never invalidates the
 * cached prefix; mode `buildSystem()` output stays byte-stable independently.
 * Each event, habit and series is named by its short ref in `refs`, the
 * request's one table (cybond-specs#52), never by its id: the tools resolve
 * those refs through the same table.
 */
export async function buildContextBlock(
  timezone: string,
  refs: TurnRefs,
  now: Date = new Date(),
): Promise<string> {
  const session = await auth()
  const userId = session?.user?.id ?? ''

  const [events, balance, seriesList] = await Promise.all([
    getUserEvents(),
    getTokenBalance(userId),
    getSeriesForUser(userId),
  ])

  const clock = contextClock(now, timezone)
  const { weekStart, weekEnd } = clock

  const habitLines = listTrackedSeries(seriesList, events, now, timezone)
    .slice(0, MAX_HABIT_LINES)
    .map((habit) =>
      formatContextHabitLine({
        ref: refs.series.refFor(habit.id),
        title: habit.title,
        label: formatSeriesLabel(habit.series, SERIES_LABEL_USE_24H, SERIES_LABEL_OPTIONS),
        completed: habit.fit.completed,
        target: habit.fit.target,
      }),
    )
    .join('\n')

  // Block summaries share one budget across the week; once it is spent, an
  // event shows only its "+N more" marker (markers are not counted — the
  // week's event count already bounds them).
  let detailBudget = MAX_DETAIL_LINES
  const eventLines = events
    .filter(
      (event) =>
        event.startAt !== null &&
        event.startAt.getTime() >= weekStart.getTime() &&
        event.startAt.getTime() < weekEnd.getTime(),
    )
    .sort((a, b) => a.startAt!.getTime() - b.startAt!.getTime())
    .flatMap((event) => {
      const blocks = parseStoredDetails(event.details, 'event')
      const shown = Math.min(MAX_DETAIL_LINES_PER_EVENT, detailBudget)
      detailBudget -= Math.min(blocks.length, shown)
      return [
        formatContextEventLine(
          {
            ref: refs.events.refFor(event.id),
            title: event.title,
            startAt: event.startAt!,
            allDay: event.allDay,
            completed: event.status === 'completed',
            fixed: event.fixed,
          },
          clock,
        ),
        ...summarizeDetailBlocks(blocks, shown).map(formatContextDetailLine),
      ]
    })
    .join('\n')

  return renderContextBlock({
    todayStr: clock.todayStr,
    weekRange: clock.weekRange,
    timezone,
    balance,
    habitLines,
    eventLines,
    seriesLines: repeatingSeriesLines(seriesList, refs),
  })
}
