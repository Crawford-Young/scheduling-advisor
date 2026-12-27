import { render, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { GridSeed, useDrawnRows, type DrawnRow } from './drawn-rows'

const ROW: DrawnRow = {
  id: 'evt-1',
  title: 'Run',
  start: '2026-01-06T09:00:00.000Z',
  end: '2026-01-06T10:00:00.000Z',
}
const MOVED: DrawnRow = { ...ROW, start: '2026-01-06T08:00:00.000Z' }

describe('useDrawnRows', () => {
  it('shows a row as it is when the grid has no chip of it yet', () => {
    const { result } = renderHook(useDrawnRows)
    expect(result.current.shown(ROW)).toBe(ROW)
  })

  it('shows what the grid drew until it is seeded again, and keeps the other fields', () => {
    const { result } = renderHook(useDrawnRows)
    const fresh = { ...ROW, fixed: true }
    result.current.seeded([ROW])
    result.current.drew(MOVED)
    expect(result.current.shown(fresh)).toEqual({ ...MOVED, fixed: true })

    result.current.seeded([ROW])
    expect(result.current.shown(fresh)).toEqual(fresh)
  })
})

describe('GridSeed', () => {
  it('reports the rows as it mounts and as the token moves, not for new rows alone', () => {
    const onSeed = vi.fn()
    const { rerender } = render(<GridSeed token={0} rows={[ROW]} onSeed={onSeed} />)
    rerender(<GridSeed token={0} rows={[MOVED]} onSeed={onSeed} />)
    expect(onSeed).toHaveBeenCalledExactlyOnceWith([ROW])

    rerender(<GridSeed token={1} rows={[MOVED]} onSeed={onSeed} />)
    expect(onSeed).toHaveBeenLastCalledWith([MOVED])
    expect(onSeed).toHaveBeenCalledTimes(2)
  })
})
