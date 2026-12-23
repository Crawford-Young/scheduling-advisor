import * as React from 'react'
import type { TargetView } from '@/lib/goals/view'
import { Progress } from '@/lib/ui'
import { GoalStatusLine } from './goal-progress'
import { TargetChart } from './target-chart'

interface TargetCardProps {
  readonly target: TargetView
}

/** One target on its goal's page. Server-safe; only the chart is a client island. */
export function TargetCard({ target }: TargetCardProps): React.JSX.Element {
  const headingId = `target-${target.id}`
  return (
    <article aria-labelledby={headingId} className="bg-card space-y-3 rounded-lg border p-4">
      <div className="space-y-1">
        <h2 id={headingId} className="text-base font-semibold">
          {target.label}
        </h2>
        <GoalStatusLine
          status={target.status}
          percent={target.progressPercent}
          detail={target.progressLabel}
        />
      </div>
      <Progress
        size="lg"
        tone={target.nearCap ? 'warning' : 'default'}
        value={target.progressPercent}
        aria-label={`${target.label} progress`}
        aria-valuetext={target.progressLabel}
      />
      <div className="space-y-1 text-sm">
        <p>{target.rule}</p>
        <p className="text-muted-foreground">{target.reading}</p>
        {target.history !== null && <p className="text-muted-foreground">{target.history}</p>}
        {target.hint !== null && <p className="text-muted-foreground">{target.hint}</p>}
      </div>
      <TargetChart label={target.label} chart={target.chart} />
    </article>
  )
}
