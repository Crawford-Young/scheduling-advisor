import { Check, Lock, X } from 'lucide-react'

import { cn } from '@/lib/utils'

const DAY_START_HOUR = 7
const DAY_END_HOUR = 19
const PERCENT = 100
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] as const

interface PreviewBlock {
  readonly title: string
  readonly start: number
  readonly end: number
  readonly kind: 'fixed' | 'habit' | 'proposed'
}

// Invented: nobody's real week.
const WEEK: Readonly<Record<(typeof DAYS)[number], readonly PreviewBlock[]>> = {
  Mon: [
    { title: 'Class', start: 9, end: 11, kind: 'fixed' },
    { title: 'Gym', start: 17, end: 18, kind: 'habit' },
  ],
  Tue: [
    { title: 'Work', start: 10, end: 15, kind: 'fixed' },
    { title: 'Read', start: 17, end: 18, kind: 'habit' },
  ],
  Wed: [
    { title: 'Class', start: 9, end: 11, kind: 'fixed' },
    { title: 'Gym', start: 13, end: 14, kind: 'habit' },
  ],
  Thu: [
    { title: 'Work', start: 10, end: 15, kind: 'fixed' },
    { title: 'Run', start: 16, end: 17, kind: 'proposed' },
  ],
  Fri: [
    { title: 'Read', start: 8, end: 9, kind: 'habit' },
    { title: 'Gym', start: 12, end: 13, kind: 'habit' },
  ],
}

const BLOCK_CLASS: Record<PreviewBlock['kind'], string> = {
  fixed: 'bg-event-sky text-event-foreground',
  habit: 'bg-event-default text-event-foreground',
  proposed:
    'border-accent-text bg-accent-subtle text-accent-subtle-foreground border border-dashed',
}

const DECISION_CLASS = 'flex size-8 items-center justify-center rounded-full'

/** An hour of the day as a share of the drawn day. */
function percentOf(hours: number): string {
  return `${(hours / (DAY_END_HOUR - DAY_START_HOUR)) * PERCENT}%`
}

/**
 * A still picture of the product for the public home: a week with fixed events
 * and habits, and one event Cy proposes. One `img` to assistive technology, so
 * its ✓ and ✗ are drawings, never buttons.
 */
export function WeekPreview(): React.JSX.Element {
  return (
    <div
      role="img"
      aria-label="Example week, Monday to Friday, with fixed classes and work, gym and reading habits, and a Thursday run that Cy proposes, waiting for a yes or no"
      className="border-border bg-card w-full rounded-xl border p-4 shadow"
    >
      <div className="grid grid-cols-5 gap-1">
        {DAYS.map((day) => (
          <div key={day} className="min-w-0">
            <p className="text-muted-foreground pb-2 text-center text-xs font-medium">{day}</p>
            <div className="bg-background border-border relative h-56 rounded border">
              {WEEK[day].map(({ title, start, end, kind }) => (
                <div
                  key={title}
                  data-proposed={kind === 'proposed' ? '' : undefined}
                  className={cn(
                    'absolute inset-x-0.5 flex items-start gap-0.5 overflow-hidden rounded px-1 text-[10px] font-medium',
                    BLOCK_CLASS[kind],
                  )}
                  style={{ top: percentOf(start - DAY_START_HOUR), height: percentOf(end - start) }}
                >
                  {title}
                  {kind === 'fixed' && <Lock className="mt-1 ml-auto size-2 shrink-0" />}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-4 space-y-3">
        <p className="bg-surface-raised text-foreground w-fit rounded-lg px-3 py-2 text-sm">
          You&apos;re free after work on Thursday. Go for a run?
        </p>
        <div className="border-border bg-background flex items-center justify-between gap-4 rounded-lg border p-3">
          <div className="min-w-0">
            <p className="text-foreground text-sm font-medium">Run</p>
            <p className="text-muted-foreground text-xs">Thursday, 4:00 PM to 5:00 PM</p>
          </div>
          <div className="flex shrink-0 gap-2">
            <span className={cn(DECISION_CLASS, 'bg-success/10 text-success-text')}>
              <Check className="size-4" />
            </span>
            <span className={cn(DECISION_CLASS, 'bg-destructive/10 text-destructive-text')}>
              <X className="size-4" />
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
