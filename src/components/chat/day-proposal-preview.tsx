'use client'
import * as React from 'react'
import type { RecurrenceFrequency } from '@/components/chat/event-proposal-card'
import { FixedMark } from '@/components/common/fixed-mark'
import type { DayRange } from '@/lib/chat/day-range'

/**
 * A scheduled task on a given day, as returned by `getEventsForDay`. Lives here
 * (not in the `'use server'` action file, which may export only async functions)
 * and is type-imported by the action for its return type.
 */
export interface DayEvent {
  readonly id: string
  readonly title: string
  readonly start: string
  readonly end: string
  /** Fixed (cybond-specs#9): the proposal card warns when a proposal overlaps one. */
  readonly fixed: boolean
  readonly allDay: boolean
}

/** Open, added or declined. */
export type PreviewState = 'ghost' | 'confirmed' | 'removed'

export interface DayProposalPreviewProps {
  /** The proposal day's local range, as looked up by the parent (`useDayEvents`). */
  readonly range: DayRange
  /** That day's events, fetched ONCE by the parent and shared with the card. */
  readonly events: readonly DayEvent[]
  readonly proposal: {
    readonly title: string
    readonly start: string
    readonly end: string
  }
  readonly state: PreviewState
  // Set when the proposal is a recurring series — surfaces a "repeats …" badge on
  // the anchor-day column. The column still shows only the anchor occurrence; the
  // full set of occurrences lands on the calendar after the createEvents fan-out.
  readonly recurrence?: RecurrenceFrequency
}

const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
export const MINUTES_PER_DAY = HOURS_PER_DAY * MINUTES_PER_HOUR
const HOUR_HEIGHT_PX = 28
const MIN_BLOCK_HEIGHT_PX = 14

export type BlockVariant = 'solid' | 'ghost' | 'confirmed'

interface Block {
  readonly key: string
  readonly title: string
  readonly startMinutes: number
  readonly endMinutes: number
  readonly variant: BlockVariant
  /** The user's fixed event (cybond-specs#9); the proposal itself never is. */
  readonly fixed: boolean
}

/**
 * Local-wall-clock minutes-since-midnight from a persisted UTC instant, clipped
 * to the day: an event that began the previous evening starts at 0, one running
 * past midnight ends at 24:00.
 */
export function isoToDayMinutes(iso: string, range: DayRange): number {
  const time = Date.parse(iso)
  if (time <= Date.parse(range.dayStart)) return 0
  if (time >= Date.parse(range.dayEnd)) return MINUTES_PER_DAY
  const d = new Date(time)
  return d.getHours() * MINUTES_PER_HOUR + d.getMinutes()
}

/** Minutes-since-midnight from a typed `HH:MM` local time. */
function timeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return h! * MINUTES_PER_HOUR + m!
}

/** The look of a block, shared with the week strip (`WeekProposalPreview`). */
export const BLOCK_VARIANT_CLASS: Readonly<Record<BlockVariant, string>> = {
  solid: 'border-border bg-surface-raised text-foreground',
  ghost: 'border-dashed border-primary bg-primary/5 text-foreground',
  confirmed: 'border-primary bg-primary/10 text-foreground',
}

/**
 * Compact single-day column showing the day's existing events (solid) alongside
 * a proposed event (dashed ghost → solid once confirmed, hidden once removed).
 * Slotted under the chat popup's `EventProposalCard` so the user sees the
 * proposal in the context of their day. The parent renders it only once its
 * day lookup succeeded, so a failed lookup never blocks approval.
 */
export function DayProposalPreview({
  range,
  events,
  proposal,
  state,
  recurrence,
}: DayProposalPreviewProps): React.JSX.Element | null {
  const blocks: Block[] = events.map((e) => ({
    key: e.id,
    title: e.title,
    startMinutes: isoToDayMinutes(e.start, range),
    endMinutes: isoToDayMinutes(e.end, range),
    variant: 'solid',
    fixed: e.fixed,
  }))

  if (state !== 'removed') {
    blocks.push({
      key: 'proposal',
      title: proposal.title,
      startMinutes: timeToMinutes(proposal.start),
      endMinutes: timeToMinutes(proposal.end),
      variant: state === 'confirmed' ? 'confirmed' : 'ghost',
      fixed: false,
    })
  }

  if (blocks.length === 0) return null

  const rangeStart = Math.min(...blocks.map((b) => b.startMinutes))
  const rangeEnd = Math.max(...blocks.map((b) => b.endMinutes))
  const rangeMinutes = Math.max(rangeEnd - rangeStart, MINUTES_PER_HOUR)
  const columnHeight = (rangeMinutes / MINUTES_PER_HOUR) * HOUR_HEIGHT_PX

  return (
    <div
      data-testid="day-proposal-preview"
      aria-label="Proposed event in context of your day"
      className="border-border bg-background relative w-full rounded-md border"
      style={{ height: columnHeight }}
    >
      {recurrence && state !== 'removed' && (
        <span
          data-testid="recurrence-badge"
          className="bg-surface-raised text-muted-foreground border-border absolute top-1 right-1 z-10 rounded border px-1 text-[10px] leading-tight"
        >
          repeats {recurrence}
        </span>
      )}
      {blocks.map((block) => {
        const top = ((block.startMinutes - rangeStart) / MINUTES_PER_HOUR) * HOUR_HEIGHT_PX
        const height = Math.max(
          ((block.endMinutes - block.startMinutes) / MINUTES_PER_HOUR) * HOUR_HEIGHT_PX,
          MIN_BLOCK_HEIGHT_PX,
        )
        return (
          <div
            key={block.key}
            data-testid="day-block"
            data-variant={block.variant}
            className={`absolute right-1 left-1 overflow-hidden rounded border px-1.5 text-[10px] leading-tight ${BLOCK_VARIANT_CLASS[block.variant]}`}
            style={{ top, height }}
          >
            {/* One line: the title truncates and the lock (sized to the 10px
                text, so it fits the minimum block height) stays whole. */}
            <span className="flex items-center gap-1">
              <span className="min-w-0 truncate">{block.title}</span>
              {block.fixed && <FixedMark className="[&>svg]:size-3" />}
            </span>
          </div>
        )
      })}
    </div>
  )
}
