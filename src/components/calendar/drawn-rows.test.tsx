import { render, renderHook } from '@testing-library/react'
import type * as React from 'react'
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

  describe('the row a short form opened with', () => {
    const FRESH = { ...ROW, title: 'Renamed', fixed: true }

    function press(inside: string): React.SyntheticEvent {
      document.body.innerHTML = inside
      return { target: document.querySelector('button')! } as unknown as React.SyntheticEvent
    }

    it.each([
      ['a chip', '<button></button>'],
      ['the details of a chip', '<div role="dialog"><button></button></div>'],
    ])('is the one drawn at the press on %s, whatever the grid drew since', (_name, inside) => {
      const { result } = renderHook(useDrawnRows)
      result.current.seeded([ROW])
      result.current.pressed(press(inside))
      result.current.seeded([FRESH])
      result.current.drew({ ...FRESH, end: '2026-01-06T12:00:00.000Z' })

      expect(result.current.openedWith(FRESH)).toEqual({ ...ROW, fixed: true })
    })

    it('stands through a press in the short form', () => {
      const { result } = renderHook(useDrawnRows)
      result.current.seeded([ROW])
      result.current.pressed(press('<button></button>'))
      result.current.seeded([FRESH])
      result.current.pressed(press('<div role="dialog"><form></form><button></button></div>'))

      expect(result.current.openedWith(FRESH)).toEqual({ ...ROW, fixed: true })
    })

    it('is the row as drawn now when nothing was pressed', () => {
      const { result } = renderHook(useDrawnRows)
      result.current.drew(MOVED)
      expect(result.current.openedWith(ROW)).toEqual(MOVED)
    })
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
