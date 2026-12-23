import { act, renderHook } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { THEME_STORAGE_KEY } from '@/lib/theme'
import { useResolvedTheme } from './use-resolved-theme'

let systemDark: boolean
let onSystemChange: (() => void) | null

beforeEach(() => {
  systemDark = false
  onSystemChange = null
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return query === '(prefers-color-scheme: dark)' && systemDark
    },
    addEventListener: (_: string, listener: () => void) => {
      onSystemChange = listener
    },
    removeEventListener: () => {
      onSystemChange = null
    },
  }))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

describe('useResolvedTheme', () => {
  it.each(['light', 'dark'])('answers the stored %s theme', (theme) => {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme)
    expect(renderHook(() => useResolvedTheme()).result.current).toBe(theme)
  })

  it('answers dark when nothing is stored, whatever the system prefers', () => {
    expect(renderHook(() => useResolvedTheme()).result.current).toBe('dark')
  })

  it('answers dark for a stored value that is no theme', () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'sepia')
    expect(renderHook(() => useResolvedTheme()).result.current).toBe('dark')
  })

  it('follows the system, and its changes, when the stored theme is system', () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'system')
    const { result, unmount } = renderHook(() => useResolvedTheme())
    expect(result.current).toBe('light')
    act(() => {
      systemDark = true
      onSystemChange?.()
    })
    expect(result.current).toBe('dark')
    unmount()
    expect(onSystemChange).toBeNull()
  })

  it('answers dark when storage is blocked', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked')
      },
      clear: () => {},
    })
    expect(renderHook(() => useResolvedTheme()).result.current).toBe('dark')
  })

  it('answers dark on the server', () => {
    function Probe(): React.JSX.Element {
      return <i>{useResolvedTheme()}</i>
    }
    expect(renderToStaticMarkup(<Probe />)).toBe('<i>dark</i>')
  })
})
