import * as React from 'react'
import { act, renderHook } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TIMER_MUTE_STORAGE_KEY, useTimerMute } from './use-timer-mute'

function Probe(): React.JSX.Element {
  const [muted] = useTimerMute()
  return <span>{muted ? 'muted' : 'sound on'}</span>
}

afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.clear()
})

describe('useTimerMute', () => {
  it('uses the key the session page persists under', () => {
    expect(TIMER_MUTE_STORAGE_KEY).toBe('session-timer-muted')
  })

  it('renders unmuted on the server, whatever is stored, so hydration matches', () => {
    window.localStorage.setItem(TIMER_MUTE_STORAGE_KEY, '1')
    expect(renderToString(<Probe />)).toContain('sound on')
  })

  it('reads the stored choice in the browser', () => {
    window.localStorage.setItem(TIMER_MUTE_STORAGE_KEY, '1')
    const { result } = renderHook(() => useTimerMute())
    expect(result.current[0]).toBe(true)
  })

  it('defaults to sound on', () => {
    const { result } = renderHook(() => useTimerMute())
    expect(result.current[0]).toBe(false)
  })

  it('persists a change and updates every reader', () => {
    const a = renderHook(() => useTimerMute())
    const b = renderHook(() => useTimerMute())

    act(() => a.result.current[1](true))
    expect(window.localStorage.getItem(TIMER_MUTE_STORAGE_KEY)).toBe('1')
    expect(b.result.current[0]).toBe(true)

    act(() => a.result.current[1](false))
    expect(window.localStorage.getItem(TIMER_MUTE_STORAGE_KEY)).toBeNull()
    expect(b.result.current[0]).toBe(false)
  })

  it('follows a change made in another tab', () => {
    const { result } = renderHook(() => useTimerMute())
    act(() => {
      window.localStorage.setItem(TIMER_MUTE_STORAGE_KEY, '1')
      window.dispatchEvent(new StorageEvent('storage', { key: TIMER_MUTE_STORAGE_KEY }))
    })
    expect(result.current[0]).toBe(true)
  })

  it('keeps the choice for this page when storage is unavailable', () => {
    // Blocked storage throws on access to `localStorage` itself.
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('denied')
    })
    const { result } = renderHook(() => useTimerMute())
    expect(result.current[0]).toBe(false)

    act(() => result.current[1](true))
    expect(result.current[0]).toBe(true)

    act(() => result.current[1](false))
    expect(result.current[0]).toBe(false)
  })

  it('lets the in-memory choice win once a write fails, even though reads still work', async () => {
    // A fresh module, so the failed write cannot leak into other tests.
    vi.resetModules()
    const fresh = await import('./use-timer-mute')
    const stored = new Map<string, string>()
    const readOnly = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: () => {
        throw new Error('quota exceeded')
      },
      removeItem: () => {
        throw new Error('quota exceeded')
      },
    } as unknown as Storage
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue(readOnly)
    const { result } = renderHook(() => fresh.useTimerMute())

    act(() => result.current[1](true))
    expect(result.current[0]).toBe(true)

    act(() => result.current[1](false))
    expect(result.current[0]).toBe(false)
  })
})
