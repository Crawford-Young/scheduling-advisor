import * as React from 'react'
import type { TargetStatus } from '@/lib/goals/status'
import { STATUS_LABEL, STATUS_TONE_CLASS } from '@/lib/goals/view'
import { cn } from '@/lib/utils'

const PERCENT_MAX = 100

interface ProgressBarProps {
  readonly percent: number
  readonly label: string
  /** What the value means when a bare percent would mislead: "90% used" (#238). */
  readonly valueText?: string
  /** Fill in the warning tone: an "at most" limit near its cap (#238). */
  readonly warning?: boolean
}

/**
 * A thin progress track. Server-safe (no client hooks), so pages render it
 * directly. The warning fill is the AA text token, which also clears 3:1 as a
 * graphic on the muted track in both themes; the plain warning token does not.
 */
export function ProgressBar({
  percent,
  label,
  valueText,
  warning = false,
}: ProgressBarProps): React.JSX.Element {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={PERCENT_MAX}
      aria-valuenow={percent}
      aria-valuetext={valueText}
      className="bg-muted h-2 w-full overflow-hidden rounded-full"
    >
      <div
        className={cn('h-full rounded-full', warning ? 'bg-warning-text' : 'bg-primary')}
        style={{ width: `${percent}%` }}
      />
    </div>
  )
}

interface GoalStatusLineProps {
  readonly status: TargetStatus
  /** Null: no percent to show (limits only, or no targets, #238): the status word stands alone. */
  readonly percent: number | null
  /** What follows the status word in place of "60% there"; a target passes its own. */
  readonly detail?: string
  /** The word shown for the status; a goal's headline passes its own ("Achieved"). */
  readonly label?: string
  readonly className?: string
}

/** "On track · 60% there", the status in its tone-as-text token. */
export function GoalStatusLine({
  status,
  percent,
  detail = percent === null ? undefined : `${percent}% there`,
  label = STATUS_LABEL[status],
  className,
}: GoalStatusLineProps): React.JSX.Element {
  return (
    <p className={cn('flex flex-wrap items-center gap-x-2 text-sm', className)}>
      <span className={cn('font-medium', STATUS_TONE_CLASS[status])}>{label}</span>
      {detail !== undefined && (
        <>
          <span aria-hidden="true" className="text-muted-foreground">
            ·
          </span>
          <span className="text-muted-foreground">{detail}</span>
        </>
      )}
    </p>
  )
}
