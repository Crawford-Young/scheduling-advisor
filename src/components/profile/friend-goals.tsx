import * as React from 'react'
import { formatLocalDate } from '@/lib/goals/view'
import { Progress } from '@/lib/ui'

const HEADING_ID = 'profile-goals'

/**
 * What a friend sees of one shared goal: exactly these four fields. Declared
 * here, never imported from the query module, which only the profile page may
 * import (tests/unit/goals-privacy.test.ts).
 */
export interface FriendGoalItem {
  readonly title: string
  /** The headline word: "On track", "Behind", "Achieved"... */
  readonly status: string
  /** Null for a goal of limits only, or no targets: no percent and no bar (#238). */
  readonly progressPercent: number | null
  /** A milestone's date (`YYYY-MM-DD`); null for an ongoing goal. */
  readonly targetDate: string | null
}

interface FriendGoalsProps {
  readonly goals: readonly FriendGoalItem[]
}

/**
 * The "Goals" section of `/u/[username]` (cybond-specs#39 slice 5): the
 * owner's goals shared as progress, as their accepted friends see them.
 * Server-safe and props only. With no goals it renders nothing, so a
 * stranger's page and a friend's page with nothing shared look the same.
 */
export function FriendGoals({ goals }: FriendGoalsProps): React.JSX.Element | null {
  if (goals.length === 0) return null
  return (
    <section aria-labelledby={HEADING_ID} className="bg-card space-y-4 rounded-lg border p-4">
      <h2 id={HEADING_ID} className="text-base font-semibold">
        Goals
      </h2>
      <ul className="space-y-4">
        {goals.map((goal, index) => (
          // The shape carries no id by design; the list is fixed for the render.
          <li key={`${index}:${goal.title}`} className="space-y-1.5">
            <p className="text-sm font-medium break-words">{goal.title}</p>
            <p className="text-muted-foreground flex flex-wrap gap-x-2 text-sm">
              <span className="text-foreground font-medium">{goal.status}</span>
              {goal.progressPercent !== null && <span>{`${goal.progressPercent}% there`}</span>}
              {goal.targetDate !== null && (
                <span>{`Target date: ${formatLocalDate(goal.targetDate)}`}</span>
              )}
            </p>
            {goal.progressPercent !== null && (
              <Progress
                size="lg"
                value={goal.progressPercent}
                aria-label={`${goal.title} progress`}
              />
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
