import type { Metadata } from 'next'
import * as React from 'react'
import { ViewTransition } from 'react'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { ArrowLeft } from 'lucide-react'
import {
  getDoneEventOptions,
  getGoal,
  getLinkableSeries,
  type DoneEventOption,
} from '@/server/queries/goals'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { startShownIn } from '@/lib/all-day-span'
import { localDateKey } from '@/lib/check-in-prompt'
import { DoneEvent } from '@/components/goals/done-event'
import { LinkedHabits } from '@/components/goals/linked-habits'
import { buildGoalView, buildMeasureViews, formatLocalDate } from '@/lib/goals/view'
import { StaggerReveal } from '@/lib/ui'
import { EntryList } from '@/components/goals/entry-list'
import { GoalActions } from '@/components/goals/goal-actions'
import { GoalSharing } from '@/components/goals/goal-sharing'
import { GoalStatusLine, ProgressBar } from '@/components/goals/goal-progress'
import { MeasureLogForm } from '@/components/goals/measure-log-form'
import { TargetCard } from '@/components/goals/target-card'

export const metadata: Metadata = { title: 'Goal | Cybond' }

interface GoalPageProps {
  readonly params: Promise<{ goalId: string }>
}

/**
 * One goal (cybond-specs#39): its derived status, each target with its chart,
 * and per measure a log form and the entry log. Owner-only: `getGoal` binds the
 * session user, so someone else's goal id reads as not found. An active goal
 * also offers what the owner's friends see of it (slice 5).
 */
export default async function GoalPage({ params }: GoalPageProps): Promise<React.JSX.Element> {
  const { goalId } = await params
  const [data, linkable] = await Promise.all([getGoal(goalId), getLinkableSeries()])
  if (data === null) notFound()
  const goal = buildGoalView(data.goal, data.measures, data.today, data.prefs)
  const measures = buildMeasureViews(data.goal, data.measures, data.prefs)
  // Only a milestone has a done event; its days are the viewer's own local days. An
  // archived goal shows it read-only, so there is nothing to pick from.
  const milestoneDate = goal.kind === 'milestone' ? goal.targetDate : null
  const [options, zone] =
    milestoneDate === null
      ? [[], '']
      : await Promise.all([
          goal.archived ? [] : getDoneEventOptions(milestoneDate),
          getViewerTimeZone(),
        ])
  // An all-day event keeps its own day, whatever zone it was made in.
  const dayOf = (startAt: Date, { endAt, allDay }: Pick<DoneEventOption, 'endAt' | 'allDay'>) =>
    localDateKey(startShownIn(zone, { startAt, endAt, allDay }), zone)
  const { doneEvent } = goal
  const doneDay =
    doneEvent === null || doneEvent.startAt === null ? null : dayOf(doneEvent.startAt, doneEvent)

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <StaggerReveal className="mx-auto max-w-5xl space-y-6">
        <section className="space-y-4">
          <Link
            href="/goals"
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex min-h-11 items-center gap-1 rounded-sm text-sm focus-visible:ring-2 focus-visible:outline-none"
          >
            <ArrowLeft aria-hidden="true" className="size-4" />
            Goals
          </Link>
          {/* The basis lets the actions wrap under the title on a phone, not crush it. */}
          <div className="flex flex-wrap items-start gap-x-4 gap-y-4">
            <div className="min-w-0 flex-1 basis-64 space-y-2">
              <h1 className="text-lg leading-snug font-semibold break-words">{goal.title}</h1>
              {goal.archived && <p className="text-muted-foreground text-sm">Archived</p>}
              <GoalStatusLine
                status={goal.status}
                label={goal.statusLabel}
                percent={goal.progressPercent}
              />
              {goal.targetDateLine !== null && (
                <p className="text-muted-foreground text-sm">{goal.targetDateLine}</p>
              )}
            </div>
            <GoalActions goalId={goal.id} title={goal.title} archived={goal.archived} />
          </div>
          {goal.progressPercent !== null && (
            <ProgressBar percent={goal.progressPercent} label={`${goal.title} progress`} />
          )}
        </section>
        {milestoneDate !== null && (
          <DoneEvent
            goalId={goal.id}
            archived={goal.archived}
            eventTitle={goal.title}
            targetDate={milestoneDate}
            targetDateLabel={formatLocalDate(milestoneDate)}
            event={
              doneEvent === null
                ? null
                : {
                    id: doneEvent.id,
                    title: doneEvent.title,
                    dateLabel: doneDay === null ? null : formatLocalDate(doneDay),
                    href: doneDay === null ? '/calendar' : `/calendar?view=day&date=${doneDay}`,
                    completed: doneEvent.completed,
                  }
            }
            options={options.map((o) => ({
              id: o.id,
              title: o.title,
              dateLabel: formatLocalDate(dayOf(o.startAt, o)),
            }))}
          />
        )}
        <div className="grid gap-4 md:grid-cols-2">
          {goal.targets.map((target) => (
            <TargetCard key={target.id} target={target} />
          ))}
        </div>
        {measures.map((measure) => (
          <section
            key={measure.id}
            aria-labelledby={`measure-${measure.id}`}
            className="bg-card space-y-4 rounded-lg border p-4"
          >
            <h2 id={`measure-${measure.id}`} className="text-base font-semibold wrap-anywhere">
              {measure.name}
            </h2>
            {/* Capped so the Date column ends well left of the Cy fab's corner (#277). */}
            <div className="max-w-xl">
              <MeasureLogForm measure={measure} today={data.today} />
            </div>
            <EntryList
              measure={{
                id: measure.id,
                name: measure.name,
                dimension: measure.dimension,
                freeUnit: measure.freeUnit,
                inputUnit: measure.inputUnit,
              }}
              today={data.today}
              entries={measure.entries}
              totalEntries={measure.totalEntries}
            />
          </section>
        ))}
        <LinkedHabits
          goalId={goal.id}
          archived={goal.archived}
          links={data.goal.links}
          measures={measures.map(({ id, name }) => ({ id, name }))}
          linkable={linkable}
        />
        {/* Friends never see an archived goal, so it has nothing to share. */}
        {!goal.archived && <GoalSharing goalId={goal.id} shareLevel={data.goal.shareLevel} />}
      </StaggerReveal>
    </ViewTransition>
  )
}
