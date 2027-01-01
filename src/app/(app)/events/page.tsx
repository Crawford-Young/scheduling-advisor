import type { Metadata } from 'next'
import * as React from 'react'
import { ViewTransition } from 'react'
import { redirectToLoginAt } from '@/server/login-redirect'
import { z } from 'zod'
import { auth } from '@/auth'
import { getEventTable } from '@/server/queries/event-table'
import { getSeriesByIdForUser } from '@/server/queries/series'
import { getSeriesEvents } from '@/server/queries/series-events'
import { getGoalLabelsBySeries } from '@/server/queries/goals'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { saveEventAsTemplate } from '@/server/actions/event-templates'
import { safeDeleteExpiredEvents } from '@/server/actions/event-ttl'
import { safeGenerateEvents } from '@/server/actions/event-generation'
import { importedTargets } from '@/server/google-import/links'
import { getMyTemplates } from '@/server/queries/event-templates'
import { getMyGearNames } from '@/server/queries/gear'
import { getAddChoices } from '@/server/queries/series-added'
import { getUndoableMerges } from '@/server/queries/series-merges'
import { logger } from '@/lib/logger'
import { calendarDayWindows } from '@/lib/calendar-windows'
import { StaggerReveal } from '@/lib/ui'
import { MemberAd } from '@/components/ads/member-ad'
import { NewEventButton } from '@/components/events/new-event-button'
import { EventsToolbar } from '@/components/events/events-toolbar'
import { EventTemplatesProvider } from '@/components/events/event-templates-context'
import { EventsList } from '@/components/events/events-list'
import { AddToSeriesButton, AddToSeriesProvider } from '@/components/events/add-to-series'
import { MergeSeriesButton } from '@/components/events/merge-series'
import { PAGE_HEADING_ID } from '@/components/events/focus-fell'
import { EditSeriesDeepLink } from '@/components/events/edit-series-deep-link'
import { SeriesEventsPanel } from '@/components/events/series-events-panel'
import { toEventGroups, toSeriesActionsRow } from '@/components/events/event-table-rows'
import { menuTemplates } from '@/lib/event-templates'
import { hasActiveFilters, parseEventsView, type EventsSearchParams } from '@/lib/events-view'

export const metadata: Metadata = { title: 'Events | Cybond' }

const editParamSchema = z.uuid()

/** The names of the session user's gear. A failed read marks no template. */
async function ownGearNames(): Promise<string[]> {
  try {
    return await getMyGearNames()
  } catch (error) {
    logger.error({ error }, 'events gear read failed')
    return []
  }
}

interface EventsPageProps {
  readonly searchParams: Promise<EventsSearchParams>
}

/**
 * Events: every series and one-off of the user in one searchable, filterable
 * list, grouped into Recurring, Upcoming and Past on the server from the URL
 * state (`events-view.ts`, #802).
 */
export default async function EventsPage({
  searchParams,
}: EventsPageProps): Promise<React.JSX.Element> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) redirectToLoginAt('/events')

  const params = await searchParams
  const view = parseEventsView(params)

  // Read-path-safe sweeps: TTL cleanup first, then slide the generation window.
  await safeDeleteExpiredEvents()
  await safeGenerateEvents()

  // ?edit=<seriesId> (global search, old /habits links): a uuid naming one of
  // the user's own series, looked up apart from the list so its groups, search
  // and filters don't matter. Anything else is ignored, never an error.
  const parsedEdit = editParamSchema.safeParse(params.edit)
  const now = new Date()
  // The list's weeks (fit, streak) and printed times are the viewer's, so the zone comes first.
  const timeZone = await getViewerTimeZone()
  // The session user's import links (#444) stay on the server: each row gets
  // one boolean from them.
  // ?open=<seriesId> (cybond-specs#57): that series' own events, read only
  // when it is one of the user's (null otherwise, so nothing opens).
  const [prefs, data, editSeries, goalLabels, imported, seriesEvents, myTemplates, addChoices] =
    await Promise.all([
      getCalendarPrefs(),
      getEventTable(view, now, timeZone),
      parsedEdit.success ? getSeriesByIdForUser(userId, parsedEdit.data) : Promise.resolve(null),
      getGoalLabelsBySeries(),
      importedTargets(userId, now),
      view.open === null ? Promise.resolve(null) : getSeriesEvents(view.open, now),
      // "New event" and a one-off's editor offer them, as the calendar does (#799), each
      // with only the gear it is missing.
      getMyTemplates().then((templates) => menuTemplates(templates, ownGearNames)),
      // What "Add to series" offers (cybond-specs#46), whatever the list shows.
      getAddChoices(now),
    ])
  const listed = [data.recurring, data.upcoming, data.past].flatMap((group) =>
    group.entries.flatMap((entry) => (entry.kind === 'series' ? [entry.series] : [])),
  )
  // The listed series whose merge can still be undone (cybond-specs#57): each row
  // gets the one merge id its Undo names, or why it has none any more.
  const undoClosed = new Set<string>()
  const undoableMerges = await getUndoableMerges(
    listed.map((series) => series.id),
    undoClosed,
  )
  // Merging picks from the series that still repeat: the Recurring group's.
  const groups = toEventGroups(data, now, goalLabels, imported, undoableMerges, undoClosed)
  const mergeCandidates = groups.recurring.rows.flatMap((row) =>
    row.kind === 'series' ? [{ series: row.series, zoneNote: row.zoneNote }] : [],
  )
  const use24h = prefs?.use24h ?? false
  // Seeds the Shared toggles of every dialog on the page (cybond-specs#8).
  const shareDetailsByDefault = prefs?.shareDetailsByDefault ?? false
  const total = data.upcoming.count + data.recurring.count + data.past.count

  return (
    <AddToSeriesProvider choices={addChoices} use24h={use24h} timeZone={timeZone}>
      <ViewTransition enter="reveal-enter" default="none">
        <StaggerReveal className="mx-auto max-w-5xl space-y-6">
          <section className="space-y-4">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {/* Focusable from script only: where focus goes when nothing nearer is left. */}
              <h1
                id={PAGE_HEADING_ID}
                tabIndex={-1}
                className="focus-visible:ring-ring flex-1 rounded-sm text-lg font-semibold focus-visible:ring-2 focus-visible:outline-none"
              >
                Events
              </h1>
              <AddToSeriesButton />
              <MergeSeriesButton series={mergeCandidates} use24h={use24h} />
              <NewEventButton
                view={view}
                myTemplates={myTemplates}
                dayWindows={calendarDayWindows(prefs)}
                use24h={use24h}
                defaultVisibility={prefs?.defaultVisibility ?? 'private'}
                shareDetailsByDefault={shareDetailsByDefault}
              />
            </div>
            {(total > 0 || hasActiveFilters(view)) && <EventsToolbar view={view} />}
            <EventTemplatesProvider
              myTemplates={myTemplates}
              saveEventAsTemplate={saveEventAsTemplate}
            >
              <EventsList
                groups={groups}
                view={view}
                use24h={use24h}
                shareDetailsByDefault={shareDetailsByDefault}
                timeZone={timeZone}
                openSeries={
                  seriesEvents === null
                    ? undefined
                    : {
                        seriesId: seriesEvents.seriesId,
                        panel: (
                          <SeriesEventsPanel
                            data={seriesEvents}
                            view={view}
                            use24h={use24h}
                            timeZone={timeZone}
                            now={now}
                          />
                        ),
                      }
                }
              />
            </EventTemplatesProvider>
          </section>
        </StaggerReveal>
      </ViewTransition>
      {editSeries !== null && (
        <EditSeriesDeepLink
          // Keyed so ?edit=A → ?edit=B remounts: the dialog's open flag and
          // seed are mount-time state, and App Router keeps it otherwise.
          key={editSeries.id}
          series={toSeriesActionsRow(editSeries, imported.seriesIds)}
          use24h={use24h}
          shareDetailsByDefault={shareDetailsByDefault}
        />
      )}
      {/* Free members only (#129); outside the stagger so no-ad leaves no gap. */}
      <MemberAd />
    </AddToSeriesProvider>
  )
}
