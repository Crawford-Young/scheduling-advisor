import { auth } from '@/auth'
import { getUserEvents, type EventRowDb } from '@/server/queries/events'
import { getTokenBalance } from '@/server/queries/tokens'
import { getSeriesForUser, type SeriesRowDb } from '@/server/queries/series'
import { localWeekBounds } from '@/lib/weekly-fit'
import { listHabits, type Habit } from '@/lib/habits'
import { formatSeriesLabel } from '@/lib/pattern-label'

// `formatSeriesLabel`'s time rendering — the context block is a fixed
// convention (not user-preference-threaded), 24h keeps it compact/unambiguous
// for the model.
const SERIES_LABEL_USE_24H = true
// The repeating-series block (untracked event_series rows) has no natural time-window bound the way `eventLines` bounds itself to the
// current week — cap the line count directly so an unbounded rule count can
// never blow up the context block.
const MAX_STANDALONE_SERIES_LINES = 20

/** `[id] Title — <series label>` lines for untracked series, capped for token budget. */
function repeatingSeriesLines(seriesList: readonly SeriesRowDb[]): string {
  return seriesList
    .filter((series) => !series.tracked)
    .slice(0, MAX_STANDALONE_SERIES_LINES)
    .map(
      (series) =>
        `  [${series.id}] ${series.title} — ${formatSeriesLabel(series, SERIES_LABEL_USE_24H)}`,
    )
    .join('\n')
}

/** "target N/wk · this week c/N", or a bare count when the habit has no target. */
function fitLabel(habit: Habit<SeriesRowDb, EventRowDb>): string {
  const { completed, target } = habit.fit
  return target === null
    ? `no weekly target · this week ${completed}`
    : `target ${target}/wk · this week ${completed}/${target}`
}

/**
 * Volatile chat context block (dates + this-week user data). It travels OUTSIDE
 * the cached system prefix, so its churn never invalidates the prompt cache;
 * mode `buildSystem()` output stays byte-stable independently of this.
 */
export async function buildContextBlock(timezone: string, now: Date = new Date()): Promise<string> {
  const session = await auth()
  const userId = session?.user?.id ?? ''

  const [events, balance, seriesList] = await Promise.all([
    getUserEvents(),
    getTokenBalance(userId),
    getSeriesForUser(userId),
  ])

  const dateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone })
  const todayStr = dateFormatter.format(now)

  // Week header in the user's timezone (display only).
  const nowInTz = new Date(now.toLocaleString('en-US', { timeZone: timezone }))
  const day = nowInTz.getDay()
  const mondayInTz = new Date(nowInTz)
  mondayInTz.setDate(nowInTz.getDate() - ((day + 6) % 7))
  const sundayInTz = new Date(mondayInTz)
  sundayInTz.setDate(mondayInTz.getDate() + 6)
  const weekRange = `${dateFormatter.format(mondayInTz)} – ${dateFormatter.format(sundayInTz)}`

  const timeFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })

  // this-week fit + event window both derive from the same local-wall-clock
  // bounds the /habits page uses (listHabits → computeWeeklyFit), so the
  // numbers Cy sees match what the user sees on screen.
  const { start: weekStart, end: weekEnd } = localWeekBounds(now)

  const habitLines = listHabits(seriesList, events, now)
    .map((habit) => {
      const pattern =
        habit.kind === 'series'
          ? formatSeriesLabel(habit.series, SERIES_LABEL_USE_24H)
          : habit.event.startAt === null
            ? 'one-off, unscheduled'
            : `one-off ${dateFormatter.format(habit.event.startAt)} ${timeFormatter.format(habit.event.startAt)}`
      return `  [${habit.id}] ${habit.title} — ${pattern} · ${fitLabel(habit)}`
    })
    .join('\n')

  const eventLines = events
    .filter(
      (event) =>
        event.startAt !== null &&
        event.startAt.getTime() >= weekStart.getTime() &&
        event.startAt.getTime() < weekEnd.getTime(),
    )
    .sort((a, b) => a.startAt!.getTime() - b.startAt!.getTime())
    .map((event) => {
      const dateStr = dateFormatter.format(event.startAt!)
      const timeStr = event.allDay ? 'all day' : timeFormatter.format(event.startAt!)
      const status = event.status === 'completed' ? 'done' : 'pending'
      return `  [${event.id}] ${event.title} · ${dateStr} ${timeStr} — ${status}`
    })
    .join('\n')

  const seriesLines = repeatingSeriesLines(seriesList)

  return `--- Current Context ---
Date: ${todayStr}
Week: ${weekRange}
Timezone: ${timezone}
Credits remaining: ${balance}

Habits (tracked series and one-off events, with this week's progress):
${habitLines || '  (none)'}

This week's events:
${eventLines || '  (none)'}

Repeating series (not tracked as habits):
${seriesLines || '  (none)'}
--- End Context ---`
}
