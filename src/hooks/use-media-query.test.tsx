import { act, render } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useMediaQuery } from './use-media-query'

const WIDE_QUERY = '(min-width: 1024px)'
const originalMatchMedia = window.matchMedia
let wide = false
const listeners = new Set<() => void>()

function stubMatchMedia(): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === WIDE_QUERY ? wide : false,
    media: query,
    addEventListener: (_type: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_type: string, fn: () => void) => listeners.delete(fn),
  })) as unknown as typeof window.matchMedia
}

function Probe(): React.JSX.Element {
  return <span>{useMediaQuery(WIDE_QUERY) ? 'wide' : 'narrow'}</span>
}

describe('useMediaQuery', () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia
    wide = false
    listeners.clear()
  })

  it('is false in a server render, whatever the browser would say', () => {
    wide = true
    stubMatchMedia()
    expect(renderToString(<Probe />)).toContain('narrow')
  })

  it('follows the query in the browser and re-renders when it changes', () => {
    stubMatchMedia()
    const { container } = render(<Probe />)
    expect(container).toHaveTextContent('narrow')
    wide = true
    act(() => listeners.forEach((notify) => notify()))
    expect(container).toHaveTextContent('wide')
  })

  it('stops listening on unmount', () => {
    stubMatchMedia()
    const { unmount } = render(<Probe />)
    expect(listeners.size).toBe(1)
    unmount()
    expect(listeners.size).toBe(0)
  })
})
