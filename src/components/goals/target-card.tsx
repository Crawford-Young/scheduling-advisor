import * as React from 'react'
import type { TargetView } from '@/lib/goals/view'
import { GoalStatusLine, ProgressBar } from './goal-progress'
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
        <h2 id={headingId} className="text-base font-semibold wrap-anywhere">
          {target.label}
        </h2>
        <GoalStatusLine
          status={target.status}
          percent={target.progressPercent}
          detail={target.progressLabel}
        />
      </div>
      <ProgressBar
        percent={target.progressPercent}
        label={`${target.label} progress`}
        valueText={target.progressLabel}
        warning={target.nearCap}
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
