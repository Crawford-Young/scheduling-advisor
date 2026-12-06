'use client'

import * as React from 'react'
import { useEffect, useRef } from 'react'
import { ArrowRight, Pause, Play, RotateCcw, SkipForward } from 'lucide-react'
import { Button, Progress } from '@/lib/ui'
import { cn } from '@/lib/utils'
import { useSegmentTimer, type SegmentTimerStatus } from '@/hooks/use-segment-timer'
import { formatClock, totalSeconds, type TimerSegment } from '@/lib/session-timer'
import type { ExerciseDiagram } from '@/lib/schemas/exercise-diagram'
import { ExerciseDiagramView } from './exercise-diagram'

const ICON_CLASS = 'size-4'

const PRIMARY_LABEL: Readonly<Record<SegmentTimerStatus, string>> = {
  idle: 'Start',
  running: 'Pause',
  paused: 'Resume',
  done: 'Restart',
}

interface TimerLauncherProps {
  readonly itemName: string
  readonly totalSeconds: number
  readonly onStart: () => void
}

/** The compact control on an item with a timer: its total time and a Start button. */
export function TimerLauncher({
  itemName,
  totalSeconds: total,
  onStart,
}: TimerLauncherProps): React.JSX.Element {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <span className="text-muted-foreground font-mono text-sm tabular-nums">
        {formatClock(total)}
      </span>
      <Button type="button" variant="outline" size="sm" className="h-11" onClick={onStart}>
        <Play aria-hidden="true" className={ICON_CLASS} />
        Start<span className="sr-only"> timer, {itemName}</span>
      </Button>
    </div>
  )
}

interface ItemTimerPanelProps {
  readonly itemName: string
  /** The item's diagram, shown larger while its timer is open. */
  readonly diagram?: ExerciseDiagram
  /**
   * True while another copy on the page (the item's open details) already
   * names the picture, so this one is hidden from assistive tech.
   */
  readonly diagramDecorative: boolean
  /** Must be stable (memoized) for the life of the panel. */
  readonly segments: readonly TimerSegment[]
  /** Called inside the click that starts a fresh run (Start after Reset, Restart). */
  readonly onStart: () => void
  /** Called inside the click that resumes a paused run (audio unlock). */
  readonly onResume: () => void
  readonly onSegmentChange: (prev: TimerSegment, next: TimerSegment) => void
  readonly onDone: () => void
  /** The next item with a timer, for walking the session; null on the last. */
  readonly nextItem: NextTimedItem | null
}

export interface NextTimedItem {
  readonly name: string
  readonly onOpen: () => void
}

function segmentLabel(status: SegmentTimerStatus, label: string): string {
  if (status === 'idle') return 'Ready'
  if (status === 'done') return 'Done'
  return status === 'paused' ? `${label} (paused)` : label
}

/**
 * One item's running timer. It mounts already running — opened by the click
 * that starts it — and unmounting it (another item's timer starting) stops it.
 * The clock is `role="timer"` with live announcements off; segment changes are
 * announced by the page's own polite live region, never every second.
 */
export function ItemTimerPanel({
  itemName,
  diagram,
  diagramDecorative,
  segments,
  onStart,
  onResume,
  onSegmentChange,
  onDone,
  nextItem,
}: ItemTimerPanelProps): React.JSX.Element {
  const timer = useSegmentTimer(segments, { autoStart: true, onSegmentChange, onDone })
  const panelRef = useRef<HTMLDivElement>(null)
  const primaryRef = useRef<HTMLButtonElement>(null)

  // The control that opened this panel is gone, so bring the panel into view
  // and hand focus to its Pause button.
  useEffect(() => {
    panelRef.current!.scrollIntoView({ block: 'nearest' })
    primaryRef.current!.focus({ preventScroll: true })
  }, [])

  const { status } = timer
  const idle = status === 'idle'
  const stopped = idle || status === 'done'
  // The lead-in and the switch cue are the moments to look up: highlight both.
  const highlighted = !stopped && (timer.segmentIndex === 0 || timer.segment.kind === 'switch')
  const clockSeconds = idle ? totalSeconds(segments) : timer.remainingSeconds
  const primaryLabel = PRIMARY_LABEL[status]

  function handlePrimary(): void {
    if (status === 'paused') onResume()
    else if (stopped) onStart()
    timer.toggle()
  }

  return (
    <div
      ref={panelRef}
      role="group"
      aria-label={`Timer, ${itemName}`}
      className={cn(
        // Scrolled into view above the sticky action bar, not under it.
        'scroll-mb-(--sticky-action-bar-height) space-y-3 rounded-lg border p-3 transition-colors',
        highlighted ? 'bg-accent-subtle text-accent-subtle-foreground' : 'bg-surface',
      )}
    >
      {diagram !== undefined && (
        <ExerciseDiagramView
          diagram={diagram}
          itemName={itemName}
          size="large"
          decorative={diagramDecorative}
          className="mx-auto"
        />
      )}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="min-w-0 font-medium break-words">
          {segmentLabel(status, timer.segment.label)}
        </p>
        <p role="timer" aria-live="off" className="font-mono text-3xl font-medium tabular-nums">
          {formatClock(clockSeconds)}
        </p>
      </div>
      <Progress
        size="lg"
        value={Math.round(timer.progress)}
        aria-label={`Timer progress, ${itemName}`}
      />
      <div className="flex flex-wrap gap-3">
        <Button ref={primaryRef} type="button" size="sm" onClick={handlePrimary}>
          {status === 'running' ? (
            <Pause aria-hidden="true" className={ICON_CLASS} />
          ) : (
            <Play aria-hidden="true" className={ICON_CLASS} />
          )}
          {primaryLabel}
          <span className="sr-only"> timer, {itemName}</span>
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={timer.reset}>
          <RotateCcw aria-hidden="true" className={ICON_CLASS} />
          Reset<span className="sr-only"> timer, {itemName}</span>
        </Button>
        {/* aria-disabled, not disabled: a natively disabled button drops its focus to
            <body> when Next itself finishes the run. `next` is a no-op when stopped. */}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={timer.next}
          aria-disabled={stopped}
          className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent"
        >
          <SkipForward aria-hidden="true" className={ICON_CLASS} />
          Next<span className="sr-only"> segment, {itemName}</span>
        </Button>
        {nextItem !== null && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={nextItem.onOpen}
            aria-label={`Next item, ${nextItem.name}`}
          >
            Next item
            <ArrowRight aria-hidden="true" className={ICON_CLASS} />
          </Button>
        )}
      </div>
    </div>
  )
}
