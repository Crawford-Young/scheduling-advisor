import type { Metadata } from 'next'
import * as React from 'react'
import { ViewTransition } from 'react'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { ArrowLeft } from 'lucide-react'
import { getGoal, getMeasureList } from '@/server/queries/goals'
import type { StoredGoal } from '@/lib/goals/builder-form'
import { Button } from '@/lib/ui'
import { GoalBuilder } from '@/components/goals/goal-builder'

export const metadata: Metadata = { title: 'Edit goal | Cybond' }

interface EditGoalPageProps {
  readonly params: Promise<{ goalId: string }>
}

/**
 * The goal builder on a stored goal (cybond-specs#39). Owner-only: `getGoal`
 * binds the session user, so someone else's goal id reads as not found, as
 * does an archived goal, which is restored before it is edited. The page sends
 * no user id anywhere: `saveGoalChanges` takes the caller from `auth()`.
 */
export default async function EditGoalPage({
  params,
}: EditGoalPageProps): Promise<React.JSX.Element> {
  const { goalId } = await params
  const [data, measures] = await Promise.all([getGoal(goalId), getMeasureList()])
  if (data === null || data.goal.archivedAt !== null) notFound()
  const { goal } = data
  // Field by field: only what the form edits crosses to the client.
  const stored: StoredGoal = {
    id: goal.id,
    title: goal.title,
    kind: goal.kind,
    startedOn: goal.startedOn,
    targetDate: goal.targetDate,
    doneEventTitle: goal.doneEvent?.title ?? null,
    targets: goal.targets.map((target) => ({
      id: target.id,
      measureId: target.measureId,
      label: target.label,
      kind: target.kind,
      window: target.window,
      aggregation: target.aggregation,
      comparator: target.comparator,
      value: target.value,
      valueHi: target.valueHi,
      baseline: target.baseline,
      startsOn: target.startsOn,
      dueOn: target.dueOn,
    })),
  }

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <div className="mx-auto max-w-3xl space-y-6">
        <div className="space-y-2">
          <Button asChild variant="ghost" size="sm" className="-ml-3 min-h-11">
            <Link href={`/goals/${goal.id}`}>
              <ArrowLeft aria-hidden="true" />
              Back to goal
            </Link>
          </Button>
          <h1 className="text-lg font-semibold">Edit goal</h1>
        </div>
        <GoalBuilder measures={measures} prefs={data.prefs} today={data.today} edit={stored} />
      </div>
    </ViewTransition>
  )
}
