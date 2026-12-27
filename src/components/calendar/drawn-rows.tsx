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
}

export function useDrawnRows(): DrawnRows {
  const drawnRef = React.useRef(new Map<string, DrawnRow>())
  return React.useMemo(
    () => ({
      seeded: (rows) => {
        drawnRef.current = new Map(rows.map((row) => [row.id, row]))
      },
      shown: (row) => {
        const drawn = drawnRef.current.get(row.id)
        if (drawn === undefined) return row
        const { title, start, end, allDay, color, location, description } = drawn
        return { ...row, title, start, end, allDay, color, location, description }
      },
      drew: (row) => {
        drawnRef.current.set(row.id, row)
      },
    }),
    [],
  )
}

interface GridSeedProps {
  /** The column view's `resyncToken`. */
  readonly token: number
  readonly rows: readonly DrawnRow[]
  readonly onSeed: DrawnRows['seeded']
}

/**
 * Beside a column view: reports the rows the grid's copy starts from, as it
 * mounts and at every bump of its token.
 */
export function GridSeed({ token, rows, onSeed }: GridSeedProps): null {
  const seenRef = React.useRef<number | null>(null)
  React.useEffect(() => {
    if (seenRef.current === token) return
    seenRef.current = token
    onSeed(rows)
  }, [token, rows, onSeed])
  return null
}
