import * as React from 'react'
import Link from 'next/link'
import type { GoalView } from '@/lib/goals/view'
import { Progress } from '@/lib/ui'
import { GoalStatusLine } from './goal-progress'

interface GoalListProps {
  readonly goals: readonly GoalView[]
}

/** The owner's active goals: title (to its page), status, progress and each target's reading. */
export function GoalList({ goals }: GoalListProps): React.JSX.Element {
  return (
    <ul data-goals="true" className="space-y-4">
      {goals.map((goal) => (
        <li key={goal.id} className="bg-card space-y-3 rounded-lg border p-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold">
              <Link href={`/goals/${goal.id}`} className="hover:underline">
                {goal.title}
              </Link>
            </h2>
            <GoalStatusLine
              status={goal.status}
              label={goal.statusLabel}
              percent={goal.progressPercent}
            />
            {goal.habits.length > 0 && (
              <p className="text-muted-foreground text-xs">{`Habits: ${goal.habits.join(', ')}`}</p>
            )}
          </div>
          {goal.progressPercent !== null && (
            <Progress
              size="lg"
              value={goal.progressPercent}
              aria-label={`${goal.title} progress`}
            />
          )}
          {goal.targets.length > 0 && (
            <ul className="text-muted-foreground space-y-1 text-sm">
              {goal.targets.map((t) => (
                <li key={t.id}>{`${t.label}: ${t.reading}`}</li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  )
}
