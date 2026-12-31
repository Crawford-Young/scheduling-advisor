import { act, render, renderHook, waitFor } from '@testing-library/react'
import type * as React from 'react'
import { describe, expect, it, vi } from 'vitest'
import {
  GridSeed,
  useDrawnRows,
  afterShortForm,
  useHeldReseed,
  useReseedAfterPress,
  type DrawnRow,
} from './drawn-rows'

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

describe('the rows a drag holds', () => {
  it('are those drawn at the press, whatever the grid drew since, and are read once', () => {
    const { result } = renderHook(useDrawnRows)
    result.current.seeded([ROW])
    result.current.grabbed()
    result.current.seeded([MOVED])

    expect(result.current.takeGrabbed().get(ROW.id)).toEqual(ROW)
    expect(result.current.takeGrabbed().size).toBe(0)
  })
})

describe('useReseedAfterPress', () => {
  const released = (type = 'pointerup'): Promise<void> =>
    act(async () => {
      window.dispatchEvent(new Event(type))
    })

  it('re-seeds at once with no press under way', () => {
    const reseed = vi.fn()
    const { result } = renderHook(() => useReseedAfterPress(reseed))
    result.current.reseed()
    expect(reseed).toHaveBeenCalledTimes(1)
  })

  it.each(['pointerup', 'pointercancel'])(
    're-seeds once after %s, when what the release starts has run',
    async (type) => {
      const reseed = vi.fn()
      const { result } = renderHook(() => useReseedAfterPress(reseed))
      result.current.press()
      result.current.reseed()
      result.current.reseed()

      window.dispatchEvent(new Event(type))
      expect(reseed).not.toHaveBeenCalled()
      await act(async () => undefined)
      expect(reseed).toHaveBeenCalledTimes(1)

      await released(type)
      expect(reseed).toHaveBeenCalledTimes(1)
    },
  )

  it('re-seeds nothing at the release when nothing was asked, or what was asked is dropped', async () => {
    const reseed = vi.fn()
    const { result } = renderHook(() => useReseedAfterPress(reseed))
    result.current.press()
    await released()
    result.current.press()
    result.current.reseed()
    result.current.drop()
    await released()
    expect(reseed).not.toHaveBeenCalled()
  })

  it('stops listening once unmounted', async () => {
    const reseed = vi.fn()
    const { result, unmount } = renderHook(() => useReseedAfterPress(reseed))
    result.current.press()
    result.current.reseed()
    unmount()
    await released()
    await released('pointercancel')
    expect(reseed).not.toHaveBeenCalled()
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

/** A popover holding a form, as an open short form sits in the document. */
function openShortForm(): HTMLElement {
  const popover = document.createElement('div')
  popover.setAttribute('data-radix-popper-content-wrapper', '')
  const form = document.createElement('form')
  form.append(document.createElement('input'))
  popover.append(form)
  document.body.append(popover)
  return popover
}

function typeIn(popover: HTMLElement): void {
  popover.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true }))
}

/** A MutationObserver reports after the current task. */
const observed = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('useHeldReseed', () => {
  it('re-seeds at once with no short form open', () => {
    const reseed = vi.fn()
    const { result } = renderHook(() => useHeldReseed(reseed))
    result.current.ask()
    expect(reseed).toHaveBeenCalledTimes(1)
    expect(result.current.take()).toBe(false)
  })

  it('re-seeds at once under a form nothing was typed or clicked in', () => {
    const reseed = vi.fn()
    const { result } = renderHook(() => useHeldReseed(reseed))
    const popover = openShortForm()
    // A click elsewhere on the page is not a use of the form.
    document.body.click()
    result.current.ask()
    expect(reseed).toHaveBeenCalledTimes(1)
    popover.remove()
  })

  it('waits for a form that was only clicked in', () => {
    const reseed = vi.fn()
    const { result } = renderHook(() => useHeldReseed(reseed))
    const popover = openShortForm()
    popover.querySelector('input')!.click()
    result.current.ask()
    expect(reseed).not.toHaveBeenCalled()
    popover.remove()
  })

  it('waits while the form is in use, through other changes, and re-seeds once it goes', async () => {
    const reseed = vi.fn()
    const { result } = renderHook(() => useHeldReseed(reseed))
    const popover = openShortForm()
    typeIn(popover)
    result.current.ask()
    result.current.ask()
    const other = document.createElement('div')
    document.body.append(other)
    await observed()
    expect(reseed).not.toHaveBeenCalled()

    popover.remove()
    await waitFor(() => expect(reseed).toHaveBeenCalledTimes(1))
    expect(result.current.take()).toBe(false)
    other.remove()
  })

  it.each(['taken', 'unmounted'])('does not re-seed once the wait is %s', async (end) => {
    const reseed = vi.fn()
    const { result, unmount } = renderHook(() => useHeldReseed(reseed))
    const popover = openShortForm()
    typeIn(popover)
    result.current.ask()
    if (end === 'taken') expect(result.current.take()).toBe(true)
    else unmount()
    popover.remove()
    await observed()
    expect(reseed).not.toHaveBeenCalled()
  })
})

describe('afterShortForm', () => {
  it('runs at once with no short form open', () => {
    const next = vi.fn()
    afterShortForm(next)()
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('waits for an open one, touched or not, and runs once it goes', async () => {
    const next = vi.fn()
    const popover = openShortForm()
    afterShortForm(next)
    const other = document.createElement('div')
    document.body.append(other)
    await observed()
    expect(next).not.toHaveBeenCalled()
    popover.remove()
    other.remove()
    await observed()
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('never runs once it is stopped', async () => {
    const next = vi.fn()
    const popover = openShortForm()
    afterShortForm(next)()
    popover.remove()
    await observed()
    expect(next).not.toHaveBeenCalled()
  })
})
