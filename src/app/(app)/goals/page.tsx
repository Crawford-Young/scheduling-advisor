import type { Metadata } from 'next'
import * as React from 'react'
import { ViewTransition } from 'react'
import Link from 'next/link'
import { redirectToLoginAt } from '@/server/login-redirect'
import { Plus, Target } from 'lucide-react'
import { getArchivedGoals, getGoals, getUnusedMeasures } from '@/server/queries/goals'
import { buildGoalView } from '@/lib/goals/view'
import { Button, StaggerReveal } from '@/lib/ui'
import { EmptyPanel } from '@/components/common/empty-panel'
import { GoalList } from '@/components/goals/goal-list'
import { DeletedGoalNotice } from '@/components/goals/deleted-goal'
import { UnusedMeasures } from '@/components/goals/unused-measures'

export const metadata: Metadata = { title: 'Goals | Cybond' }

/**
 * Goals (cybond-specs#39): the owner's active goals, each with the status the
 * engine derives on this read (nothing is cached) and a reading per target,
 * then links to any archived goals, whose own pages offer Restore, and the
 * measures nothing uses any more, which can be deleted.
 */
export default async function GoalsPage(): Promise<React.JSX.Element> {
  const [data, archived, unused] = await Promise.all([
    getGoals(),
    getArchivedGoals(),
    getUnusedMeasures(),
  ])
  if (data === null || archived === null) redirectToLoginAt('/goals')
  const goals = data.goals.map((goal) => buildGoalView(goal, data.measures, data.today, data.prefs))

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <StaggerReveal className="mx-auto max-w-5xl space-y-6">
        <section className="space-y-4">
          <DeletedGoalNotice />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <h1 className="flex-1 text-lg font-semibold">Goals</h1>
            {/* Never buttonVariants() here: the ui barrel is a client module. */}
            <Button asChild>
              <Link href="/goals/new" data-new-goal="">
                <Plus aria-hidden="true" />
                New goal
              </Link>
            </Button>
          </div>
          {goals.length === 0 ? (
            <EmptyPanel
              icon={Target}
              headingLevel={2}
              title="No goals yet"
              description="Set a goal with a target, then log values to see how you are doing."
              className="rounded-lg border"
            />
          ) : (
            <GoalList goals={goals} />
          )}
        </section>
        {archived.length > 0 && (
          <section aria-labelledby="archived-goals" className="space-y-2">
            <h2 id="archived-goals" className="text-base font-semibold">
              Archived
            </h2>
            <ul className="divide-y rounded-lg border">
              {archived.map((goal) => (
                <li key={goal.id}>
                  <Link
                    href={`/goals/${goal.id}`}
                    className="hover:bg-muted block px-4 py-3 text-sm wrap-anywhere hover:underline"
                  >
                    {goal.title}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}
        {/* Always mounted: emptied by a delete, it still has focus to hold. */}
        <UnusedMeasures measures={unused} />
      </StaggerReveal>
    </ViewTransition>
  )
}
