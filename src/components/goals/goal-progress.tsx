import * as React from 'react'
import type { TargetStatus } from '@/lib/goals/status'
import { STATUS_LABEL, STATUS_TONE_CLASS } from '@/lib/goals/view'
import { cn } from '@/lib/utils'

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
