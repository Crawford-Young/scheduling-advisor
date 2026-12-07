import { act, fireEvent, render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QUOTES, quoteLabel } from '@/lib/quotes'
import {
  nextRotation,
  rotationIndex,
  startRotation,
  type QuoteRotation,
} from '@/lib/quote-rotation'
import {
  QUOTE_FADE_MS,
  QUOTE_INTERVAL_MS,
  QUOTE_ROTATION_STORAGE_KEY,
  SSR_QUOTE_SEED,
  TopbarQuote,
} from './topbar-quote'

const STORED: QuoteRotation = { seed: 4242, cycle: 0, position: 3 }
const NEXT_QUOTE = /\(Next quote\)$/

function labelAt(rotation: QuoteRotation): string {
  return quoteLabel(QUOTES[rotationIndex(rotation, QUOTES.length)]!)
}

function button(): HTMLElement {
  return screen.getByRole('button', { name: NEXT_QUOTE })
}

function shownText(): HTMLElement {
  return button().firstElementChild as HTMLElement
}

function storedRotation(): QuoteRotation {
  return JSON.parse(sessionStorage.getItem(QUOTE_ROTATION_STORAGE_KEY) ?? 'null') as QuoteRotation
}

function setReducedMotion(reduce: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: reduce && query === '(prefers-reduced-motion: reduce)',
        media: query,
      }) as MediaQueryList,
  )
}

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  sessionStorage.clear()
  sessionStorage.setItem(QUOTE_ROTATION_STORAGE_KEY, JSON.stringify(STORED))
  setReducedMotion(false)
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('TopbarQuote', () => {
  it('renders one stable quote on the server, with no randomness during render', () => {
    const random = vi.spyOn(Math, 'random')
    const html = renderToString(<TopbarQuote />)
    const ssrLabel = labelAt(startRotation(SSR_QUOTE_SEED))
    expect(html).toContain(ssrLabel.replace(/'/g, '&#x27;').replace(/"/g, '&quot;'))
    expect(random).not.toHaveBeenCalled()
  })

  it('resumes the session’s stored rotation once mounted', () => {
    render(<TopbarQuote />)
    expect(shownText()).toHaveTextContent(labelAt(STORED))
    expect(shownText()).toHaveClass('opacity-100')
  })

  it('seeds a new session when nothing is stored, and keeps that seed', () => {
    sessionStorage.clear()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    render(<TopbarQuote />)

    const fresh = startRotation(2 ** 31)
    expect(storedRotation()).toEqual(fresh)
    expect(shownText()).toHaveTextContent(labelAt(fresh))
  })

  it('still rotates when session storage is blocked', () => {
    // Blocked storage throws on access itself (a SecurityError in the browser).
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    render(<TopbarQuote />)

    expect(shownText()).toHaveTextContent(labelAt(startRotation(0)))
    fireEvent.click(button())
    expect(shownText()).toHaveTextContent(labelAt(nextRotation(startRotation(0), QUOTES.length)))
  })

  it('is a labelled Next quote button carrying the whole quote and author in its name and title', () => {
    render(<TopbarQuote />)
    const label = labelAt(STORED)
    expect(button()).toHaveAccessibleName(`${label} (Next quote)`)
    expect(button()).toHaveAttribute('title', label)
    expect(button()).toHaveAttribute('type', 'button')
  })

  it('truncates to a single line', () => {
    render(<TopbarQuote />)
    expect(shownText()).toHaveClass('truncate')
  })

  it('announces nothing on its own: no live region', () => {
    const { container } = render(<TopbarQuote />)
    expect(container.querySelector('[aria-live]')).toBeNull()
    expect(container.querySelector('[role="status"], [role="log"], [role="marquee"]')).toBeNull()
  })

  it('fades out, swaps, and fades back in every interval', () => {
    render(<TopbarQuote />)
    const next = nextRotation(STORED, QUOTES.length)

    advance(QUOTE_INTERVAL_MS - 1)
    expect(shownText()).toHaveClass('opacity-100')

    advance(1)
    expect(shownText()).toHaveClass('opacity-0')
    expect(shownText()).toHaveTextContent(labelAt(STORED))

    advance(QUOTE_FADE_MS)
    expect(shownText()).toHaveClass('opacity-100')
    expect(shownText()).toHaveTextContent(labelAt(next))
    expect(storedRotation()).toEqual(next)
  })

  it('swaps at once with no fade under reduced motion', () => {
    setReducedMotion(true)
    render(<TopbarQuote />)

    advance(QUOTE_INTERVAL_MS)
    expect(shownText()).toHaveClass('opacity-100')
    expect(shownText()).toHaveTextContent(labelAt(nextRotation(STORED, QUOTES.length)))
    expect(shownText()).toHaveClass('motion-reduce:transition-none')
  })

  it('shows the next quote on tap and gives it a full interval', () => {
    render(<TopbarQuote />)
    const next = nextRotation(STORED, QUOTES.length)

    advance(QUOTE_INTERVAL_MS - 1)
    fireEvent.click(button())
    expect(shownText()).toHaveTextContent(labelAt(next))
    expect(shownText()).toHaveClass('opacity-100')

    advance(QUOTE_INTERVAL_MS - 1)
    expect(shownText()).toHaveClass('opacity-100')
    advance(1 + QUOTE_FADE_MS)
    expect(shownText()).toHaveTextContent(labelAt(nextRotation(next, QUOTES.length)))
  })

  it('cancels a fade in progress when tapped', () => {
    render(<TopbarQuote />)
    advance(QUOTE_INTERVAL_MS)
    expect(shownText()).toHaveClass('opacity-0')

    fireEvent.click(button())
    const next = nextRotation(STORED, QUOTES.length)
    expect(shownText()).toHaveClass('opacity-100')
    advance(QUOTE_FADE_MS)
    expect(shownText()).toHaveTextContent(labelAt(next))
  })

  it('pauses while the tab is hidden and restarts a full interval when it is visible again', () => {
    render(<TopbarQuote />)
    advance(QUOTE_INTERVAL_MS - 1)
    setVisibility('hidden')

    advance(QUOTE_INTERVAL_MS * 3)
    expect(vi.getTimerCount()).toBe(0)
    expect(shownText()).toHaveTextContent(labelAt(STORED))

    setVisibility('visible')
    advance(QUOTE_INTERVAL_MS - 1)
    expect(shownText()).toHaveClass('opacity-100')
    advance(1 + QUOTE_FADE_MS)
    expect(shownText()).toHaveTextContent(labelAt(nextRotation(STORED, QUOTES.length)))
  })

  it('drops a half-finished fade when the tab is hidden, showing the quote again', () => {
    render(<TopbarQuote />)
    advance(QUOTE_INTERVAL_MS)
    expect(shownText()).toHaveClass('opacity-0')

    setVisibility('hidden')
    expect(vi.getTimerCount()).toBe(0)
    expect(shownText()).toHaveClass('opacity-100')
    expect(shownText()).toHaveTextContent(labelAt(STORED))
  })

  it('starts no timer when mounted in a hidden tab', () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    render(<TopbarQuote />)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears its timers on unmount', () => {
    const { unmount } = render(<TopbarQuote />)
    advance(QUOTE_INTERVAL_MS)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stays out of narrow bars: shown only when its slot is wide enough, from sm up', () => {
    const { container } = render(<TopbarQuote />)
    const slot = container.firstElementChild as HTMLElement
    expect(slot.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['@container', 'hidden', 'sm:block', 'min-w-0']),
    )
    expect(button().className.split(/\s+/)).toEqual(
      expect.arrayContaining(['hidden', '@min-[10rem]:flex']),
    )
  })

  it('has no axe violations inside the top bar landmark', async () => {
    vi.useRealTimers()
    const { container } = render(
      <header>
        <TopbarQuote />
      </header>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
