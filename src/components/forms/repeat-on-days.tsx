'use client'
import * as React from 'react'
import { cn } from '@/lib/utils'

const DAY_ABBR = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const
const DAY_FULL = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const
const WEEKDAYS: readonly number[] = [0, 1, 2, 3, 4, 5, 6]

export interface RepeatOnDaysProps {
  /** The event's own Sunday-first weekday: always created, shown pressed and disabled. */
  readonly ownDay: number
  /** The extra weekdays picked so far (never the own day). */
  readonly value: readonly number[]
  readonly onChange: (days: number[]) => void
  /** The id of an error about the picked days (#624), added to the group's description. */
  readonly errorId?: string
}

/**
 * "Copy to other days" (cybond-specs#19): the touch stand-in for Shift+drag across
 * days. Each picked weekday of the event's Sunday-first week gets its own
 * one-off copy at the same time (`toRepeatOnCreateInputs`); nothing repeats.
 * 44px toggles in a wrapping row, so all seven fit a 375px phone.
 */
export function RepeatOnDays({
  ownDay,
  value,
  onChange,
  errorId,
}: RepeatOnDaysProps): React.JSX.Element {
  const labelId = React.useId()
  const hintId = React.useId()

  function toggle(day: number): void {
    const next = value.includes(day) ? value.filter((d) => d !== day) : [...value, day]
    onChange(next.sort((a, b) => a - b))
  }

  return (
    <div
      role="group"
      aria-labelledby={labelId}
      aria-describedby={errorId === undefined ? hintId : `${hintId} ${errorId}`}
      className="flex flex-col gap-1.5"
    >
      <span id={labelId} className="text-sm leading-none font-medium">
        Copy to other days
      </span>
      <div data-testid="repeat-on-days" className="flex flex-wrap gap-1">
        {WEEKDAYS.map((day) => {
          const own = day === ownDay
          const pressed = own || value.includes(day)
          return (
            <button
              key={day}
              type="button"
              aria-label={DAY_FULL[day]}
              aria-pressed={pressed}
              disabled={own}
              onClick={() => toggle(day)}
              className={cn(
                'focus-visible:ring-ring size-11 rounded-full text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:outline-none disabled:cursor-not-allowed',
                pressed
                  ? 'bg-primary text-primary-foreground'
                  : 'border-input bg-background text-muted-foreground hover:text-foreground border',
              )}
            >
              {DAY_ABBR[day]}
            </button>
          )
        })}
      </div>
      <p id={hintId} className="text-muted-foreground text-xs">
        One-time copies, this week only. For every week, set Repeat to Weekly.
      </p>
    </div>
  )
}
