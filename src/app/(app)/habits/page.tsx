import * as React from 'react'
import { ViewTransition } from 'react'
import { auth } from '@/auth'
import { redirect } from 'next/navigation'
import { z } from 'zod'
import { getUserEvents, getStandaloneEvents, type EventRowDb } from '@/server/queries/events'
import { getSeriesForUser, type SeriesRowDb } from '@/server/queries/series'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { safeDeleteExpiredEvents } from '@/server/actions/event-ttl'
import { safeGenerateEvents } from '@/server/actions/event-generation'
import { Repeat } from 'lucide-react'
import { StaggerReveal } from '@/lib/ui'
import { EmptyPanel } from '@/components/common/empty-panel'
import { MemberAd } from '@/components/ads/member-ad'
import { OpenChatButton } from '@/components/chat/open-chat-button'
import { NewHabitButton } from '@/components/habits/new-habit-button'
import { ShowAllEventsSwitch } from '@/components/habits/show-all-events-switch'
import {
  HabitList,
  OneOffEventList,
  SeriesList,
  type HabitRow,
  type OneOffEventRow,
  type StandaloneSeriesRow,
} from '@/components/habits/habit-list'
import type { SeriesActionsRow } from '@/components/habits/use-row-actions'
import { listHabits, nextSeriesStart, type Habit } from '@/lib/habits'
import { parseStoredDetails } from '@/lib/schemas/detail-blocks'
import { isShowAllEvents } from '@/lib/habits-view'
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'

const editParamSchema = z.uuid()

function toIso(date: Date | null): string | null {
  return date?.toISOString() ?? null
}

// A plain integer column, zod-validated at write time to one of the offered
// lead times; the dialog contract narrows it to that union.
function toRemindMinutes(value: number | null): RemindMinutesBefore | null {
  return value as RemindMinutesBefore | null
}

function toEventRow(event: EventRowDb): OneOffEventRow {
  return {
    id: event.id,
    title: event.title,
    startAt: toIso(event.startAt),
    endAt: toIso(event.endAt),
    allDay: event.allDay,
    color: event.color,
    location: event.location,
    description: event.description,
    status: event.status,
    visibility: event.visibility,
    locationVisible: event.locationVisible,
    descriptionVisible: event.descriptionVisible,
    fixed: event.fixed,
    details: parseStoredDetails(event.details, 'event'),
    remindMinutesBefore: toRemindMinutes(event.remindMinutesBefore),
  }
}

function toSeriesActionsRow(series: SeriesRowDb): SeriesActionsRow {
  return {
    id: series.id,
    title: series.title,
    description: series.description,
    location: series.location,
    color: series.color,
    visibility: series.visibility,
    locationVisible: series.locationVisible,
    descriptionVisible: series.descriptionVisible,
    tracked: series.tracked,
    weeklyTarget: series.weeklyTarget,
    fixed: series.fixed,
    // DB `freq` is a plain string but zod-validated at write time; the dialog
    // contract narrows it to the 4-value literal union.
    freq: series.freq as SeriesActionsRow['freq'],
    weekdays: series.weekdays,
    dayOfMonth: series.dayOfMonth,
    nthOrdinal: series.nthOrdinal,
    nthWeekday: series.nthWeekday,
    month: series.month,
    startMinutes: series.startMinutes,
    durationMin: series.durationMin,
    until: toIso(series.until),
    details: parseStoredDetails(series.details, 'series'),
    remindMinutesBefore: toRemindMinutes(series.remindMinutesBefore),
  }
}

function toHabitRow(habit: Habit<SeriesRowDb>): HabitRow {
  return {
    series: toSeriesActionsRow(habit.series),
    completedThisWeek: habit.fit.completed,
    weeklyTarget: habit.fit.target,
    nextEventIso: toIso(habit.nextStartAt),
  }
}

interface HabitsPageProps {
  readonly searchParams: Promise<{ edit?: string; all?: string | string[] }>
}

export default async function HabitsPage({
  searchParams,
}: HabitsPageProps): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirect('/login')

  const { edit, all } = await searchParams
  // Habits only unless the header switch asked for every event (?all=1).
  const showAll = isShowAllEvents(all)

  // Read-path-safe sweeps: TTL cleanup first, then slide the generation window.
  await safeDeleteExpiredEvents()
  await safeGenerateEvents()

  const prefs = await getCalendarPrefs()
  const use24h = prefs?.use24h ?? false
  // Seeds the Shared toggles of every dialog on the page (cybond-specs#8).
  const shareDetailsByDefault = prefs?.shareDetailsByDefault ?? false

  const [events, oneOffEvents, seriesRows, timeZone] = await Promise.all([
    getUserEvents(),
    // The one-off list is only read when it is shown.
    showAll ? getStandaloneEvents() : Promise.resolve([]),
    getSeriesForUser(session.user.id),
    getViewerTimeZone(),
  ])

  const now = new Date()
  // "This week" is the viewer's Sunday–Saturday (tz cookie, UTC fallback), #85.
  const habitRows = listHabits(seriesRows, events, now, timeZone).map(toHabitRow)

  // Validate the ?edit deep link: a well-formed uuid naming one of the user's
  // own tracked series (ownership via the session-scoped getSeriesForUser).
  // Anything else is ignored — no crash.
  const parsedEdit = edit ? editParamSchema.safeParse(edit) : null
  const initialEditId =
    parsedEdit?.success && seriesRows.some((s) => s.tracked && s.id === parsedEdit.data)
      ? parsedEdit.data
      : null

  const repeatingRows: StandaloneSeriesRow[] = seriesRows
    .filter((s) => showAll && !s.tracked)
    .map((s) => ({
      ...toSeriesActionsRow(s),
      nextOccurrenceIso: toIso(nextSeriesStart(s.id, events, now)),
    }))
  const oneOffRows = oneOffEvents.map(toEventRow)

  return (
    <>
      <ViewTransition enter="reveal-enter" default="none">
        <StaggerReveal className="mx-auto max-w-5xl space-y-6">
          <section className="space-y-4">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <h1 className="flex-1 text-lg font-semibold">Habits</h1>
              <ShowAllEventsSwitch checked={showAll} />
              <NewHabitButton
                use24h={use24h}
                defaultVisibility={prefs?.defaultVisibility ?? 'private'}
                shareDetailsByDefault={shareDetailsByDefault}
              />
            </div>

            {habitRows.length === 0 ? (
              <EmptyPanel
                icon={Repeat}
                title="No habits yet"
                description="Add one or ask Cy to plan your week."
                action={<OpenChatButton label="Plan with Cy" />}
              />
            ) : (
              <HabitList
                items={habitRows}
                use24h={use24h}
                initialEditId={initialEditId}
                shareDetailsByDefault={shareDetailsByDefault}
              />
            )}
          </section>

          {showAll && repeatingRows.length === 0 && oneOffRows.length === 0 && (
            <p className="text-muted-foreground text-sm">No repeating or one-off events.</p>
          )}

          {repeatingRows.length > 0 && (
            <section className="space-y-2">
              <h2 className="text-base font-semibold">Repeating events</h2>
              <SeriesList
                items={repeatingRows}
                use24h={use24h}
                shareDetailsByDefault={shareDetailsByDefault}
              />
            </section>
          )}

          {oneOffRows.length > 0 && (
            <section className="space-y-2">
              <h2 className="text-base font-semibold">One-off events</h2>
              <OneOffEventList
                items={oneOffRows}
                use24h={use24h}
                shareDetailsByDefault={shareDetailsByDefault}
              />
            </section>
          )}
        </StaggerReveal>
      </ViewTransition>
      {/* Free members only (#129); outside the stagger so no-ad leaves no gap. */}
      <MemberAd />
    </>
  )
}
