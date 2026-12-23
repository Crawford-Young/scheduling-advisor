import { Check, X } from 'lucide-react'

import { cn } from '@/lib/utils'

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const
const FIRST_HOUR = 8
const LAST_HOUR = 20
const HOUR_STEP = 3
const HOURS_SHOWN = LAST_HOUR - FIRST_HOUR
const NOON = 12
const PERCENT = 100

type PreviewKind = 'event' | 'habit' | 'proposal'

interface PreviewEvent {
  readonly day: (typeof DAYS)[number]
  readonly title: string
  readonly start: number
  readonly end: number
  readonly kind: PreviewKind
}

/** Invented events: this page never shows anyone's calendar. */
const EVENTS: readonly PreviewEvent[] = [
  { day: 'Mon', title: 'Work', start: 9, end: 17, kind: 'event' },
  { day: 'Mon', title: 'Run', start: 18, end: 19.5, kind: 'habit' },
  { day: 'Tue', title: 'Work', start: 9, end: 17, kind: 'event' },
  { day: 'Wed', title: 'Work', start: 9, end: 17, kind: 'event' },
  { day: 'Wed', title: 'Run', start: 18, end: 19.5, kind: 'habit' },
  { day: 'Thu', title: 'Work', start: 9, end: 17, kind: 'event' },
  { day: 'Fri', title: 'Work', start: 9, end: 15, kind: 'event' },
  { day: 'Sat', title: 'Run', start: 9, end: 11, kind: 'proposal' },
  { day: 'Sun', title: 'Read', start: 12, end: 14, kind: 'habit' },
]

const KIND_CLASS: Readonly<Record<PreviewKind, string>> = {
  event: 'bg-secondary text-secondary-foreground border-border',
  habit: 'bg-accent-subtle text-accent-subtle-foreground border-transparent',
  proposal: 'border-accent-text text-accent-text border-dashed',
}

const HOUR_LABELS: readonly number[] = Array.from(
  { length: HOURS_SHOWN / HOUR_STEP },
  (_, index) => FIRST_HOUR + index * HOUR_STEP,
)

function hourLabel(hour: number): string {
  return `${hour > NOON ? hour - NOON : hour} ${hour < NOON ? 'AM' : 'PM'}`
}

function percentDown(hour: number): string {
  return `${((hour - FIRST_HOUR) / HOURS_SHOWN) * PERCENT}%`
}

function percentUp(hour: number): string {
  return `${((LAST_HOUR - hour) / HOURS_SHOWN) * PERCENT}%`
}

/**
 * A drawing of the product for the public page: a week with one event Cy has
 * proposed, waiting for an answer, as the chat's proposal card shows it. It is
 * one picture to a screen reader, and nothing in it can be pressed.
 */
export function WeekPreview(): React.JSX.Element {
  return (
    <div
      role="img"
      aria-label="Example week in Cybond: work, habits, and a Saturday run that Cy suggests, waiting for your approval"
      className="flex flex-col gap-3 select-none"
    >
      <p className="text-muted-foreground text-xs">Example week</p>
      <div className="border-border overflow-hidden rounded-lg border">
        <div className="border-border text-muted-foreground flex border-b pl-10 text-xs">
          {DAYS.map((day) => (
            <span key={day} className="flex-1 py-2 text-center">
              {day}
            </span>
          ))}
        </div>
        <div className="flex h-72">
          <div className="text-muted-foreground relative w-10 shrink-0 text-[10px]">
            {HOUR_LABELS.map((hour) => (
              <span
                key={hour}
                className="absolute right-1.5 pt-1 whitespace-nowrap"
                style={{ top: percentDown(hour) }}
              >
                {hourLabel(hour)}
              </span>
            ))}
          </div>
          <div className="relative flex flex-1">
            {HOUR_LABELS.slice(1).map((hour) => (
              <span
                key={hour}
                className="border-border absolute inset-x-0 border-t"
                style={{ top: percentDown(hour) }}
              />
            ))}
            {DAYS.map((day) => (
              <div key={day} className="border-border relative flex-1 border-l">
                {EVENTS.filter((event) => event.day === day).map((event) => (
                  <span
                    key={event.start}
                    className={cn(
                      'absolute inset-x-0.5 truncate rounded border px-1 py-0.5 text-[11px] font-medium',
                      KIND_CLASS[event.kind],
                    )}
                    style={{ top: percentDown(event.start), bottom: percentUp(event.end) }}
                  >
                    {event.title}
                  </span>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="border-border bg-surface flex items-center justify-between gap-4 rounded-lg border p-4">
        <div className="min-w-0">
          <p className="text-muted-foreground text-xs">Cy suggests</p>
          <p className="text-foreground text-sm font-medium">Run</p>
          <p className="text-muted-foreground text-xs">Saturday, 9:00 – 11:00 AM</p>
        </div>
        <div className="flex shrink-0 gap-2">
          <span className="bg-success/10 text-success-text flex size-8 items-center justify-center rounded-full">
            <Check className="size-4" />
          </span>
          <span className="bg-destructive/10 text-destructive-text flex size-8 items-center justify-center rounded-full">
            <X className="size-4" />
          </span>
        </div>
      </div>
    </div>
  )
}
