import * as React from 'react'
import { ViewTransition } from 'react'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { Plus, Target } from 'lucide-react'
import { getGoals } from '@/server/queries/goals'
import { buildGoalView } from '@/lib/goals/view'
import { Button, StaggerReveal } from '@/lib/ui'
import { EmptyPanel } from '@/components/common/empty-panel'
import { GoalList } from '@/components/goals/goal-list'

/**
 * Goals (cybond-specs#39): the owner's active goals, each with the status the
 * engine derives on this read (nothing is cached) and a reading per target.
 */
export default async function GoalsPage(): Promise<React.JSX.Element> {
  const data = await getGoals()
  if (data === null) redirect('/login')
  const goals = data.goals.map((goal) => buildGoalView(goal, data.measures, data.today, data.prefs))

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <StaggerReveal className="mx-auto max-w-5xl space-y-6">
        <section className="space-y-4">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <h1 className="flex-1 text-lg font-semibold">Goals</h1>
            {/* Never buttonVariants() here: the ui barrel is a client module. */}
            <Button asChild>
              <Link href="/goals/new">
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
      </StaggerReveal>
    </ViewTransition>
  )
}
