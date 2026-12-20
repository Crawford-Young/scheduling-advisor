import * as React from 'react'
import { act, renderHook } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DAY_EVENTS_OPEN_STORAGE_KEY, useDayEventsOpen } from './use-day-events-open'

function Probe(): React.JSX.Element {
  const [open] = useDayEventsOpen()
  return <span>{open ? 'expanded' : 'collapsed'}</span>
}

afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.clear()
})

describe('useDayEventsOpen', () => {
  it('names its per-browser key', () => {
    expect(DAY_EVENTS_OPEN_STORAGE_KEY).toBe('cybond:day-check-in-events-open')
  })

  it('renders collapsed on the server, whatever is stored, so hydration matches', () => {
    window.localStorage.setItem(DAY_EVENTS_OPEN_STORAGE_KEY, '1')
    expect(renderToString(<Probe />)).toContain('collapsed')
  })

  it('is collapsed by default in the browser', () => {
    const { result } = renderHook(() => useDayEventsOpen())
    expect(result.current[0]).toBe(false)
  })

  it('reads the stored choice in the browser', () => {
    window.localStorage.setItem(DAY_EVENTS_OPEN_STORAGE_KEY, '1')
    const { result } = renderHook(() => useDayEventsOpen())
    expect(result.current[0]).toBe(true)
  })

  it('persists a change and updates every reader', () => {
    const a = renderHook(() => useDayEventsOpen())
    const b = renderHook(() => useDayEventsOpen())

    act(() => a.result.current[1](true))
    expect(window.localStorage.getItem(DAY_EVENTS_OPEN_STORAGE_KEY)).toBe('1')
    expect(b.result.current[0]).toBe(true)

    act(() => a.result.current[1](false))
    expect(window.localStorage.getItem(DAY_EVENTS_OPEN_STORAGE_KEY)).toBeNull()
    expect(b.result.current[0]).toBe(false)
  })

  it('follows a change made in another tab', () => {
    const { result } = renderHook(() => useDayEventsOpen())
    act(() => {
      window.localStorage.setItem(DAY_EVENTS_OPEN_STORAGE_KEY, '1')
      window.dispatchEvent(new StorageEvent('storage', { key: DAY_EVENTS_OPEN_STORAGE_KEY }))
    })
    expect(result.current[0]).toBe(true)
  })

  it('keeps the choice for this page when storage is unavailable', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('denied')
    })
    const { result } = renderHook(() => useDayEventsOpen())
    expect(result.current[0]).toBe(false)

    act(() => result.current[1](true))
    expect(result.current[0]).toBe(true)

    act(() => result.current[1](false))
    expect(result.current[0]).toBe(false)
  })

  it('lets the in-memory choice win once a write fails, even though reads still work', async () => {
    vi.resetModules()
    const fresh = await import('./use-day-events-open')
    const readOnly = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota exceeded')
      },
      removeItem: () => {
        throw new Error('quota exceeded')
      },
    } as unknown as Storage
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue(readOnly)
    const { result } = renderHook(() => fresh.useDayEventsOpen())

    act(() => result.current[1](true))
    expect(result.current[0]).toBe(true)

    act(() => result.current[1](false))
    expect(result.current[0]).toBe(false)
  })
})
