// The "for: <goal>" line: the active goals a habit (series) works toward, each
// linking to its goal page. Server-safe (no 'use client'), so the Events row,
// the Events card and the session page all share this one piece.
import * as React from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'

export interface ForGoalLabel {
  readonly id: string
  readonly title: string
}

interface ForGoalsProps {
  readonly goals: readonly ForGoalLabel[]
  readonly className?: string
}

export function ForGoals({ goals, className }: ForGoalsProps): React.JSX.Element | null {
  if (goals.length === 0) return null
  return (
    <p className={cn('text-muted-foreground text-xs wrap-anywhere', className)}>
      {'for: '}
      {goals.map((goal, index) => (
        <React.Fragment key={goal.id}>
          {index > 0 && ', '}
          <Link
            href={`/goals/${goal.id}`}
            className="hover:text-foreground underline underline-offset-2"
          >
            {goal.title}
          </Link>
        </React.Fragment>
      ))}
    </p>
  )
}
