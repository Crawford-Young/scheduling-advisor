// The column views draw from the library's own copy of the events, which can be
// ahead of the rows (a drag, a popover Save) or behind them (a refresh its next
// re-seed waits for). This keeps the rows as that copy draws them, so an edit is
// measured against what its form showed.
import * as React from 'react'

/** What a chip shows of its row, besides the flags. */
export interface DrawnRow {
  readonly id: string
  readonly title: string
  readonly start: string
  readonly end: string
  readonly allDay?: boolean
  readonly color?: string | null
  readonly location?: string | null
  readonly description?: string | null
}

export interface DrawnRows {
  /** The grid seeded its copy from these rows: whatever it drew over them is gone. */
  readonly seeded: (rows: readonly DrawnRow[]) => void
  /** `row` with what its chip shows; as it is when the grid has no chip of it. */
  readonly shown: <Row extends DrawnRow>(row: Row) => Row
  /** The grid has drawn this over its copy. */
  readonly drew: (row: DrawnRow) => void
  /**
   * For every press on the grid, before the library reads it: a chip's short form
   * is filled in as it opens and never again, so the rows are kept as drawn then.
   * A press in an open short form is not another opening.
   */
  readonly pressed: (event: React.SyntheticEvent) => void
  /** `row` with what its short form opened with; as `shown` when none was opened. */
  readonly openedWith: <Row extends DrawnRow>(row: Row) => Row
  /**
   * For every pointer press on the grid. A drag works from the event its chip
   * showed at the press, so the rows are kept as drawn then.
   */
  readonly grabbed: () => void
  /** The rows kept at the last press, read once; none when already read. */
  readonly takeGrabbed: () => ReadonlyMap<string, DrawnRow>
}

type DrawnMap = ReadonlyMap<string, DrawnRow>

function drawnOver<Row extends DrawnRow>(row: Row, drawn: DrawnRow | undefined): Row {
  if (drawn === undefined) return row
  const { title, start, end, allDay, color, location, description } = drawn
  return { ...row, title, start, end, allDay, color, location, description }
}

/** Whether the press is in a popover that shows its short form, not its details. */
function inShortForm(target: EventTarget): boolean {
  return (target as Element).closest('[role=dialog]')?.querySelector('form') != null
}

export function useDrawnRows(): DrawnRows {
  // Never written in place: `openedRef` and `grabbedRef` are older ones of these,
  // kept as they were.
  const drawnRef = React.useRef<DrawnMap>(new Map())
  const openedRef = React.useRef<DrawnMap>(new Map())
  const grabbedRef = React.useRef<DrawnMap>(new Map())
  return React.useMemo(() => {
    const shown: DrawnRows['shown'] = (row) => drawnOver(row, drawnRef.current.get(row.id))
    return {
      seeded: (rows) => {
        drawnRef.current = new Map(rows.map((row) => [row.id, row]))
      },
      shown,
      drew: (row) => {
        drawnRef.current = new Map(drawnRef.current).set(row.id, row)
      },
      pressed: ({ target }) => {
        if (!inShortForm(target)) openedRef.current = drawnRef.current
      },
      openedWith: (row) => {
        const opened = openedRef.current.get(row.id)
        return opened === undefined ? shown(row) : drawnOver(row, opened)
      },
      grabbed: () => {
        grabbedRef.current = drawnRef.current
      },
      takeGrabbed: () => {
        const grabbed = grabbedRef.current
        grabbedRef.current = new Map()
        return grabbed
      },
    }
  }, [])
}

interface GridSeedProps {
  /** The column view's `resyncToken`. */
  readonly token: number
  readonly rows: readonly DrawnRow[]
  readonly onSeed: DrawnRows['seeded']
}

/**
 * Beside a column view: reports the rows the grid's copy starts from, as it
 * mounts and at every bump of its token. In the same commit as the grid takes
 * them, so a press after it reads the rows it was made on.
 */
export function GridSeed({ token, rows, onSeed }: GridSeedProps): null {
  const seenRef = React.useRef<number | null>(null)
  React.useLayoutEffect(() => {
    if (seenRef.current === token) return
    seenRef.current = token
    onSeed(rows)
  }, [token, rows, onSeed])
  return null
}

/** A chip's short form (or the grid's new-event form), which sits in a popover. */
const SHORT_FORM = '[data-radix-popper-content-wrapper] form'

export interface HeldReseed {
  /** Re-seeds now, or once the short form in use has closed. */
  readonly ask: () => void
  /**
   * Drops a waiting re-seed, for a caller that re-seeds on its own later. True
   * when one was waiting: the rows are then newer than the grid's copy.
   */
  readonly take: () => boolean
}

/**
 * A re-seed draws a chip that changed day inside another column, which would
 * close its short form. So it waits for a form that has been typed in or
 * clicked in; an untouched one has nothing to keep.
 */
export function useHeldReseed(reseed: () => void): HeldReseed {
  const watchRef = React.useRef<MutationObserver | null>(null)
  const usedRef = React.useRef(new WeakSet<Element>())
  React.useEffect(() => {
    const used = ({ target }: Event): void => {
      const form = (target as Element).closest(SHORT_FORM)
      if (form !== null) usedRef.current.add(form)
    }
    document.addEventListener('input', used, true)
    document.addEventListener('click', used, true)
    return () => {
      document.removeEventListener('input', used, true)
      document.removeEventListener('click', used, true)
      watchRef.current?.disconnect()
    }
  }, [])
  return React.useMemo(() => {
    const inUse = (): boolean => {
      const form = document.querySelector(SHORT_FORM)
      return form !== null && usedRef.current.has(form)
    }
    const stop = (): void => {
      watchRef.current?.disconnect()
      watchRef.current = null
    }
    return {
      ask: () => {
        stop()
        if (!inUse()) {
          reseed()
          return
        }
        watchRef.current = new MutationObserver(() => {
          if (inUse()) return
          stop()
          reseed()
        })
        watchRef.current.observe(document.body, { childList: true, subtree: true })
      },
      take: () => {
        const waiting = watchRef.current !== null
        stop()
        return waiting
      },
    }
  }, [reseed])
}

/**
 * Runs `next` now, or once no short form is on the page, touched or not: what
 * it opens would take the place of that form. The returned function stops the wait.
 */
export function afterShortForm(next: () => void): () => void {
  const isOpen = (): boolean => document.querySelector(SHORT_FORM) !== null
  const observer = new MutationObserver(() => {
    if (isOpen()) return
    observer.disconnect()
    next()
  })
  if (isOpen()) observer.observe(document.body, { childList: true, subtree: true })
  else next()
  return () => observer.disconnect()
}

export interface ReseedAfterPress {
  /** A pointer pressed on the grid. */
  readonly press: () => void
  /** Re-seeds now, or at the release of the press under way. */
  readonly reseed: () => void
  /** Drops a waiting re-seed: a save is on its way, and re-seeds when it lands. */
  readonly drop: () => void
}

/**
 * The grid puts a re-seed that arrives mid-drag over the drop it then draws, so
 * one waits for the release. The release listeners sit on the window, past the
 * grid's own, and let the save a drop starts run first.
 */
export function useReseedAfterPress(reseed: () => void): ReseedAfterPress {
  const pressedRef = React.useRef(false)
  const waitingRef = React.useRef(false)
  React.useEffect(() => {
    let mounted = true
    const released = (): void => {
      if (!pressedRef.current) return
      queueMicrotask(() => {
        pressedRef.current = false
        if (!mounted || !waitingRef.current) return
        waitingRef.current = false
        reseed()
      })
    }
    window.addEventListener('pointerup', released)
    window.addEventListener('pointercancel', released)
    return () => {
      mounted = false
      window.removeEventListener('pointerup', released)
      window.removeEventListener('pointercancel', released)
    }
  }, [reseed])
  return React.useMemo(
    () => ({
      press: () => {
        pressedRef.current = true
      },
      reseed: () => {
        if (pressedRef.current) waitingRef.current = true
        else reseed()
      },
      drop: () => {
        waitingRef.current = false
      },
    }),
    [reseed],
  )
}
