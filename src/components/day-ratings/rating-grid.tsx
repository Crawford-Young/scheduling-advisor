'use client'

import * as React from 'react'
import { cn } from '@/lib/utils'

// The one keyboard and focus layer of the "Your days" grids (cybond-specs#34):
// an ARIA grid with a roving tab stop. Cells are plain elements marked with
// `gridCellProps`; this moves focus and the tab stop between them by their
// row and column, imperatively, so a few thousand cells never re-render.

const HINT = 'Tap or focus a square to read its day.'

const MOVES: Readonly<Record<string, readonly [number, number]>> = {
  ArrowRight: [0, 1],
  ArrowLeft: [0, -1],
  ArrowDown: [1, 0],
  ArrowUp: [-1, 0],
}

export interface RatingGridProps {
  readonly label: string
  /** The id of the visible summary. */
  readonly describedBy: string
  readonly className?: string
  /**
   * Scroll sideways inside a `relative` box when wider than the page (it
   * starts at its end, where today is), so the page never scrolls sideways.
   */
  readonly scroll?: boolean
  /** With `scroll`: open at the end (default, today in a year of days) or at the start. */
  readonly startAtEnd?: boolean
  /** Decoration beside the grid (weekday labels); stays put while it scrolls. */
  readonly aside?: React.ReactNode
  /** Decoration over the grid (month labels); scrolls with it. */
  readonly header?: React.ReactNode
  /** The readout line before any cell is focused. */
  readonly hint?: string
  /** A tap, Enter or Space on a cell marked `data-activate` (one that opens something). */
  readonly onActivate?: (cell: HTMLElement) => void
  readonly children: React.ReactNode
}

const ACTIVATE_KEYS = new Set(['Enter', ' '])

/** The cell `target` names when it may be activated, else null. */
function activatable(target: EventTarget): HTMLElement | null {
  const cell = cellOf(target)
  return cell?.hasAttribute('data-activate') ? cell : null
}

function cellOf(target: EventTarget): HTMLElement | null {
  return target instanceof HTMLElement && target.hasAttribute('data-cell') ? target : null
}

function position(cell: HTMLElement): readonly [number, number] {
  return [Number(cell.dataset.row), Number(cell.dataset.col)]
}

function rowCells(grid: HTMLElement, row: number): HTMLElement[] {
  return Array.from(grid.querySelectorAll<HTMLElement>(`[data-cell][data-row="${row}"]`))
}

/** The cell a key leads to from `cell`, or null when there is none. */
function target(grid: HTMLElement, cell: HTMLElement, key: string): HTMLElement | null {
  const [row, col] = position(cell)
  if (key === 'Home') return rowCells(grid, row)[0]!
  if (key === 'End') return rowCells(grid, row).at(-1)!
  const [dRow, dCol] = MOVES[key]!
  return grid.querySelector<HTMLElement>(
    `[data-cell][data-row="${row + dRow}"][data-col="${col + dCol}"]`,
  )
}

export function RatingGrid({
  label,
  describedBy,
  className,
  scroll = false,
  startAtEnd = true,
  aside,
  header,
  hint = HINT,
  onActivate,
  children,
}: RatingGridProps): React.JSX.Element {
  const ref = React.useRef<HTMLDivElement>(null)
  const [readout, setReadout] = React.useState(hint)

  // A sideways scroller starts at its end, where today is, unless told otherwise.
  React.useEffect(() => {
    if (!scroll || !startAtEnd) return
    const scroller = ref.current!.parentElement!
    scroller.scrollLeft = scroller.scrollWidth
  }, [scroll, startAtEnd])

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    const opens = ACTIVATE_KEYS.has(event.key) ? activatable(event.target) : null
    if (opens !== null && onActivate) {
      event.preventDefault()
      onActivate(opens)
      return
    }
    const cell = cellOf(event.target)
    if (cell === null || !(event.key in MOVES || event.key === 'Home' || event.key === 'End')) {
      return
    }
    event.preventDefault()
    target(ref.current!, cell, event.key)?.focus()
  }

  // Focus by key, tap or click: the focused cell becomes the one tab stop.
  function onFocus(event: React.FocusEvent<HTMLDivElement>): void {
    const cell = cellOf(event.target)
    if (cell === null) return
    for (const stop of ref.current!.querySelectorAll<HTMLElement>('[data-cell][tabindex="0"]')) {
      stop.tabIndex = -1
    }
    cell.tabIndex = 0
    setReadout(cell.getAttribute('aria-label')!)
  }

  function onClick(event: React.MouseEvent<HTMLDivElement>): void {
    const cell = activatable(event.target)
    if (cell !== null) onActivate?.(cell)
  }

  return (
    <>
      <div className="flex gap-1">
        {aside}
        <div
          data-grid-scroller={scroll ? '' : undefined}
          className={cn('min-w-0 flex-1', scroll && 'relative overflow-x-auto pb-1')}
        >
          {header}
          <div
            ref={ref}
            role="grid"
            aria-label={label}
            aria-describedby={describedBy}
            className={className}
            onKeyDown={onKeyDown}
            onFocus={onFocus}
            onClick={onClick}
          >
            {children}
          </div>
        </div>
      </div>
      {/* The cell's own name reads it to a screen reader; this line is for eyes. */}
      <p aria-hidden="true" className="text-muted-foreground mt-2 min-h-5 text-sm">
        {readout}
      </p>
    </>
  )
}
