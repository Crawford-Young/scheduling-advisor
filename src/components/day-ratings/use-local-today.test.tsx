import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLocalToday } from './use-local-today'

// #268: a page left open past midnight must not keep treating a day that has
// left the edit window as editable. The server's `today` moves on by the local
// midnights the browser sees pass, until the server sends a new one.

const SERVER_TODAY = '2026-12-07'
const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

function Shown({ today }: { readonly today: string }): React.JSX.Element {
  return <p>{useLocalToday(today)}</p>
}

function shown(): string | null {
  return screen.getByRole('paragraph').textContent
}

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
  fireEvent(document, new Event('visibilitychange'))
}

beforeEach(() => {
  // One minute before the browser's local midnight.
  vi.useFakeTimers({ now: new Date(2026, 11, 7, 23, 59) })
})

afterEach(() => {
  vi.useRealTimers()
  Reflect.deleteProperty(document, 'visibilityState')
})

describe('useLocalToday', () => {
  it('is the server’s today until a local midnight passes', () => {
    render(<Shown today={SERVER_TODAY} />)
    expect(shown()).toBe(SERVER_TODAY)
    act(() => vi.advanceTimersByTime(MINUTE_MS - 1))
    expect(shown()).toBe(SERVER_TODAY)
  })

  it('moves on a day at each local midnight', () => {
    render(<Shown today={SERVER_TODAY} />)
    act(() => vi.advanceTimersByTime(MINUTE_MS))
    expect(shown()).toBe('2026-12-08')
    act(() => vi.advanceTimersByTime(DAY_MS))
    expect(shown()).toBe('2026-12-09')
  })

  it('counts from the server’s today, whatever date the browser’s clock shows', () => {
    // A browser in another zone than the server's tz cookie: only midnights count.
    render(<Shown today="2026-12-06" />)
    act(() => vi.advanceTimersByTime(MINUTE_MS))
    expect(shown()).toBe('2026-12-07')
  })

  it('catches up when the tab shows again after its timer slept past midnight', () => {
    render(<Shown today={SERVER_TODAY} />)
    // A device asleep runs no timers: the clock jumps two days on.
    vi.setSystemTime(new Date(2026, 11, 9, 8, 0))
    setVisibility('hidden')
    expect(shown()).toBe(SERVER_TODAY)
    act(() => setVisibility('visible'))
    expect(shown()).toBe('2026-12-09')
  })

  it('takes a new server today as the one to count from', () => {
    const { rerender } = render(<Shown today={SERVER_TODAY} />)
    act(() => vi.advanceTimersByTime(MINUTE_MS))
    expect(shown()).toBe('2026-12-08')
    // A refresh after midnight brings the server's word on the new day.
    rerender(<Shown today="2026-12-08" />)
    expect(shown()).toBe('2026-12-08')
    act(() => vi.advanceTimersByTime(DAY_MS))
    expect(shown()).toBe('2026-12-09')
  })

  it('never goes back when the browser’s clock does', () => {
    render(<Shown today={SERVER_TODAY} />)
    vi.setSystemTime(new Date(2026, 11, 5, 12, 0))
    act(() => setVisibility('visible'))
    expect(shown()).toBe(SERVER_TODAY)
  })

  it('stops its timer and listener once unmounted', () => {
    const added = vi.spyOn(document, 'addEventListener')
    const removed = vi.spyOn(document, 'removeEventListener')
    const { unmount } = render(<Shown today={SERVER_TODAY} />)
    expect(vi.getTimerCount()).toBe(1)
    const listener = added.mock.calls.find(([type]) => type === 'visibilitychange')![1]
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    expect(removed).toHaveBeenCalledWith('visibilitychange', listener)
    added.mockRestore()
    removed.mockRestore()
  })
})
