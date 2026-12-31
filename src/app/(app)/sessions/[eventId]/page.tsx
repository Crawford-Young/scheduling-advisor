import type { Metadata } from 'next'
import * as React from 'react'
import { ViewTransition } from 'react'
import { auth } from '@/auth'
import { redirectToLoginAt } from '@/server/login-redirect'
import { notFound } from 'next/navigation'
import { getSessionForEvent } from '@/server/queries/sessions'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import { getCheckInForEvent } from '@/server/queries/check-ins'
import { SessionBreadcrumb } from '@/components/sessions/session-breadcrumb'
import { MoveSessionLink } from '@/components/sessions/move-session-link'
import { SessionWhen } from '@/components/sessions/session-when'
import { SessionPlanView } from '@/components/sessions/session-plan-view'
import { FixedMark } from '@/components/common/fixed-mark'
import { ForGoals } from '@/components/goals/for-goals'
import { getCheckInMeasures, getEventGoalLabels } from '@/server/queries/goals'
import { checkInMeasureFields } from '@/lib/goals/check-in-measures'
import { StaggerReveal } from '@/lib/ui'
import { sessionDurationMinutes } from '@/lib/session-plan-format'

export const metadata: Metadata = { title: 'Session | Cybond' }

interface SessionPageProps {
  readonly params: Promise<{ eventId: string }>
}

/**
 * A habit occurrence's session page (habits slice 3): what the session holds,
 * before it starts. Owner-only — `getSessionForEvent` scopes the read to the
 * session user, so someone else's event id is a 404. Times are formatted in the
 * browser (`SessionWhen`), never here, because the server cannot know the
 * viewer's zone.
 */
export default async function SessionPage({
  params,
}: SessionPageProps): Promise<React.JSX.Element> {
  const { eventId } = await params
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt(`/sessions/${eventId}`)

  const [view, prefs, checkIn, goalLabels, prompts] = await Promise.all([
    getSessionForEvent(eventId),
    getCalendarPrefs(),
    getCheckInForEvent(eventId),
    getEventGoalLabels(eventId),
    getCheckInMeasures([eventId]),
  ])
  if (view === null) notFound()

  const startAt = view.startAt?.toISOString() ?? null
  const endAt = view.endAt?.toISOString() ?? null
  // Not where the calendar would refuse or could not show it: a fixed event is
  // changed on purpose only, and the grid draws no event without both times. A
  // checked-in session has happened.
  const canMove = !view.fixed && checkIn === null && endAt !== null

  return (
    <ViewTransition enter="reveal-enter" default="none">
      {/* Full width so the plan view's sticky action bar spans main; the header
          centres at the plan's own width. */}
      <StaggerReveal className="w-full space-y-6">
        <div className="mx-auto w-full max-w-2xl space-y-6 lg:max-w-5xl">
          <SessionBreadcrumb
            startAt={startAt}
            endAt={endAt}
            allDay={view.allDay}
            title={view.title}
          />
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-x-3 empty:hidden">
              <SessionWhen
                startAt={startAt}
                endAt={endAt}
                allDay={view.allDay}
                use24h={prefs?.use24h ?? false}
              />
              {canMove && startAt !== null && (
                <MoveSessionLink
                  eventId={view.id}
                  startAt={startAt}
                  endAt={endAt}
                  allDay={view.allDay}
                />
              )}
            </div>
            <div className="flex items-center gap-2">
              <h1 className="min-w-0 text-2xl font-semibold tracking-tight break-words">
                {view.title}
              </h1>
              {view.fixed && <FixedMark className="[&>svg]:size-5" />}
            </div>
            <ForGoals goals={goalLabels} className="text-sm" />
            {view.description !== null && (
              <p className="text-muted-foreground break-words">{view.description}</p>
            )}
          </div>
        </div>
        <SessionPlanView
          eventId={view.id}
          title={view.title}
          startAt={startAt}
          plan={view.plan}
          checkIn={checkIn}
          canCheckIn={view.startAt !== null}
          durationMin={sessionDurationMinutes(view.startAt, view.endAt, view.allDay)}
          measureFields={checkInMeasureFields(prompts.byEvent[view.id] ?? [], prompts.prefs)}
        />
      </StaggerReveal>
    </ViewTransition>
  )
}
