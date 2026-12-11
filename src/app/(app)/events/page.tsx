import * as React from 'react'
import { ViewTransition } from 'react'
import { redirect } from 'next/navigation'
import { z } from 'zod'
import { auth } from '@/auth'
import { getEventTable } from '@/server/queries/event-table'
import { getSeriesByIdForUser } from '@/server/queries/series'
import { getGoalLabelsBySeries } from '@/server/queries/goals'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { safeDeleteExpiredEvents } from '@/server/actions/event-ttl'
import { safeGenerateEvents } from '@/server/actions/event-generation'
import { importedTargets } from '@/server/google-import/links'
import { StaggerReveal } from '@/lib/ui'
import { MemberAd } from '@/components/ads/member-ad'
import { NewHabitButton } from '@/components/habits/new-habit-button'
import { EventsToolbar } from '@/components/events/events-toolbar'
import { EventsTable } from '@/components/events/events-table'
import { EditSeriesDeepLink } from '@/components/events/edit-series-deep-link'
import { toEventsTableRows, toSeriesActionsRow } from '@/components/events/event-table-rows'
import { hasActiveFilters, parseEventsView, type EventsSearchParams } from '@/lib/events-view'

const editParamSchema = z.uuid()

interface EventsPageProps {
  readonly searchParams: Promise<EventsSearchParams>
}

/**
 * Events: every series and one-off of the user in one searchable, filterable,
 * sortable table, paged on the server from the URL state (`events-view.ts`).
 */
export default async function EventsPage({
  searchParams,
}: EventsPageProps): Promise<React.JSX.Element> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) redirect('/login')

  const params = await searchParams
  const view = parseEventsView(params)

  // Read-path-safe sweeps: TTL cleanup first, then slide the generation window.
  await safeDeleteExpiredEvents()
  await safeGenerateEvents()

  // ?edit=<seriesId> (global search, old /habits links): a uuid naming one of
  // the user's own series, looked up apart from the table so its page, search
  // and filters don't matter. Anything else is ignored, never an error.
  const parsedEdit = editParamSchema.safeParse(params.edit)
  const now = new Date()
  // The session user's import links (#444) stay on the server: each row gets
  // one boolean from them.
  const [prefs, data, timeZone, editSeries, goalLabels, imported] = await Promise.all([
    getCalendarPrefs(),
    getEventTable(view, now),
    getViewerTimeZone(),
    parsedEdit.success ? getSeriesByIdForUser(userId, parsedEdit.data) : Promise.resolve(null),
    getGoalLabelsBySeries(),
    importedTargets(userId, now),
  ])
  const use24h = prefs?.use24h ?? false
  // Seeds the Shared toggles of every dialog on the page (cybond-specs#8).
  const shareDetailsByDefault = prefs?.shareDetailsByDefault ?? false
  const shownView = { ...view, page: data.page }

  return (
    <>
      <ViewTransition enter="reveal-enter" default="none">
        <StaggerReveal className="mx-auto max-w-5xl space-y-6">
          <section className="space-y-4">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <h1 className="flex-1 text-lg font-semibold">Events</h1>
              <NewHabitButton
                use24h={use24h}
                defaultVisibility={prefs?.defaultVisibility ?? 'private'}
                shareDetailsByDefault={shareDetailsByDefault}
              />
            </div>
            {(data.total > 0 || hasActiveFilters(view)) && <EventsToolbar view={shownView} />}
            <EventsTable
              rows={toEventsTableRows(data, now, timeZone, goalLabels, imported)}
              view={shownView}
              total={data.total}
              page={data.page}
              pageCount={data.pageCount}
              use24h={use24h}
              shareDetailsByDefault={shareDetailsByDefault}
            />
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
    </>
  )
}
