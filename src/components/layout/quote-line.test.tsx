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
import { PHONE_QUERY } from '@/lib/phone-width'
import {
  QUOTE_FADE_MS,
  QUOTE_INTERVAL_MS,
  QUOTE_ROTATION_STORAGE_KEY,
  SSR_QUOTE_SEED,
  QuoteLine,
} from './quote-line'

const navigation = vi.hoisted(() => ({ pathname: '/calendar' }))
vi.mock('next/navigation', () => ({ usePathname: () => navigation.pathname }))

const STORED: QuoteRotation = { seed: 4242, cycle: 0, position: 3 }
const NEXT_QUOTE = /\(Next quote\)$/

function labelAt(rotation: QuoteRotation): string {
  return quoteLabel(QUOTES[rotationIndex(rotation, QUOTES.length)]!)
}

function button(): HTMLElement {
  return screen.getByRole('button', { name: NEXT_QUOTE })
}

/** The quote on show: the button's last child, after the hidden sizer. */
function shownText(): HTMLElement {
  return button().lastElementChild as HTMLElement
}

function sizer(): HTMLElement {
  return button().firstElementChild as HTMLElement
}

function classes(element: Element): string[] {
  return element.className.split(/\s+/)
}

function storedRotation(): QuoteRotation {
  return JSON.parse(sessionStorage.getItem(QUOTE_ROTATION_STORAGE_KEY) ?? 'null') as QuoteRotation
}

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'
const media = { reduce: false, phone: false }
const phoneListeners = new Set<() => void>()

/** Answers the reduced-motion and phone-width queries, and tells listeners of a resize. */
function stubMedia(): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        get matches(): boolean {
          if (query === REDUCED_MOTION) return media.reduce
          return query === PHONE_QUERY && media.phone
        },
        media: query,
        addEventListener: (_type: string, listener: () => void) => {
          if (query === PHONE_QUERY) phoneListeners.add(listener)
        },
        removeEventListener: (_type: string, listener: () => void) => {
          phoneListeners.delete(listener)
        },
      }) as unknown as MediaQueryList,
  )
}

function setReducedMotion(reduce: boolean): void {
  media.reduce = reduce
}

function resizeTo(phone: boolean): void {
  media.phone = phone
  act(() => {
    for (const listener of phoneListeners) listener()
  })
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
  navigation.pathname = '/calendar'
  vi.useFakeTimers()
  sessionStorage.clear()
  sessionStorage.setItem(QUOTE_ROTATION_STORAGE_KEY, JSON.stringify(STORED))
  media.phone = false
  phoneListeners.clear()
  setReducedMotion(false)
  stubMedia()
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('QuoteLine', () => {
  it('renders one stable quote on the server, with no randomness during render', () => {
    const random = vi.spyOn(Math, 'random')
    const html = renderToString(<QuoteLine />)
    const ssrLabel = labelAt(startRotation(SSR_QUOTE_SEED))
    expect(html).toContain(ssrLabel.replace(/'/g, '&#x27;').replace(/"/g, '&quot;'))
    expect(random).not.toHaveBeenCalled()
  })

  it('resumes the session’s stored rotation once mounted', () => {
    render(<QuoteLine />)
    expect(shownText()).toHaveTextContent(labelAt(STORED))
    expect(shownText()).toHaveClass('opacity-100')
  })

  it('seeds a new session when nothing is stored, and keeps that seed', () => {
    sessionStorage.clear()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    render(<QuoteLine />)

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
    render(<QuoteLine />)

    expect(shownText()).toHaveTextContent(labelAt(startRotation(0)))
    fireEvent.click(button())
    expect(shownText()).toHaveTextContent(labelAt(nextRotation(startRotation(0), QUOTES.length)))
  })

  it('is a Next quote button whose name carries the whole quote and its author', () => {
    render(<QuoteLine />)
    expect(button()).toHaveAccessibleName(`${labelAt(STORED)} (Next quote)`)
    expect(button()).toHaveAttribute('type', 'button')
  })

  it('wraps the whole quote and author instead of cutting it off', () => {
    render(<QuoteLine />)
    const tokens = classes(shownText())
    expect(tokens).not.toContain('truncate')
    expect(tokens).not.toContain('whitespace-nowrap')
    expect(tokens.some((token) => token.startsWith('line-clamp'))).toBe(false)
  })

  it('centres the quote, wrapped lines included (#760)', () => {
    render(<QuoteLine />)
    expect(classes(button())).toContain('text-center')
    expect(classes(button())).not.toContain('text-left')
  })

  it('reserves the tallest quote’s height, so a swap never moves the page', () => {
    render(<QuoteLine />)
    // Every line sits in the same grid cell as the quote on show, invisibly, so
    // the cell is as tall as the longest one at whatever width the line has.
    expect(classes(button())).toContain('grid')
    expect(classes(sizer())).toEqual(expect.arrayContaining(['invisible', '[grid-area:1/1]']))
    expect(classes(shownText())).toContain('[grid-area:1/1]')
    const stacked = Array.from(sizer().children).map((line) => line.textContent)
    expect(stacked).toEqual(QUOTES.map(quoteLabel))
  })

  it('keeps the stacked sizer out of the accessibility tree', () => {
    render(<QuoteLine />)
    expect(sizer()).toHaveAttribute('aria-hidden', 'true')
  })

  it('is hidden below md by CSS, in the server markup too, and shown from md', () => {
    expect(renderToString(<QuoteLine />)).toContain('max-md:hidden')
    const { container } = render(<QuoteLine />)
    expect(classes(container.firstElementChild!)).toContain('max-md:hidden')
    expect(classes(container.firstElementChild!)).not.toContain('hidden')
  })

  it('runs no timer on a phone', () => {
    media.phone = true
    render(<QuoteLine />)
    expect(vi.getTimerCount()).toBe(0)
    advance(QUOTE_INTERVAL_MS * 3)
    expect(storedRotation()).toEqual(STORED)
  })

  it('stops its timer, a fade included, when the window narrows below md', () => {
    render(<QuoteLine />)
    advance(QUOTE_INTERVAL_MS)
    resizeTo(true)
    expect(vi.getTimerCount()).toBe(0)
    advance(QUOTE_INTERVAL_MS * 3)
    expect(storedRotation()).toEqual(STORED)
    expect(shownText()).toHaveClass('opacity-100')
  })

  it('starts a full interval when the window widens to md', () => {
    media.phone = true
    render(<QuoteLine />)
    advance(QUOTE_INTERVAL_MS)
    resizeTo(false)

    advance(QUOTE_INTERVAL_MS - 1)
    expect(shownText()).toHaveTextContent(labelAt(STORED))
    advance(1 + QUOTE_FADE_MS)
    expect(shownText()).toHaveTextContent(labelAt(nextRotation(STORED, QUOTES.length)))
  })

  it('stays stopped on a phone when the tab becomes visible again', () => {
    media.phone = true
    render(<QuoteLine />)
    setVisibility('hidden')
    setVisibility('visible')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('is a slim strip of its own under the top bar, ruled off from the page', () => {
    const { container } = render(<QuoteLine />)
    const strip = container.firstElementChild as HTMLElement
    expect(strip).toHaveAttribute('data-quote-line')
    expect(classes(strip)).toEqual(expect.arrayContaining(['shrink-0', 'border-b', 'px-4']))
    // A whole-pixel 16 px line (text-xs alone is 1/0.75 rem, 15.99996 px), so the strip never
    // leaves main on a fractional offset that rounds a 44 px target below 44.
    expect(classes(button())).toEqual(expect.arrayContaining(['text-xs', 'leading-4']))
  })

  it.each(['/chat/conversation-1', '/sessions/event-1'])(
    'stays out of the focused flow at %s',
    (pathname) => {
      navigation.pathname = pathname
      const { container } = render(<QuoteLine />)
      expect(container).toBeEmptyDOMElement()
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it.each(['/calendar', '/events', '/reflections', '/me', '/chatter'])(
    'shows on the main screen at %s',
    (pathname) => {
      navigation.pathname = pathname
      render(<QuoteLine />)
      expect(button()).toBeInTheDocument()
    },
  )

  it('announces nothing on its own: no live region', () => {
    const { container } = render(<QuoteLine />)
    expect(container.querySelector('[aria-live]')).toBeNull()
    expect(container.querySelector('[role="status"], [role="log"], [role="marquee"]')).toBeNull()
  })

  it('fades out, swaps, and fades back in every interval', () => {
    render(<QuoteLine />)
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
    render(<QuoteLine />)

    advance(QUOTE_INTERVAL_MS)
    expect(shownText()).toHaveClass('opacity-100')
    expect(shownText()).toHaveTextContent(labelAt(nextRotation(STORED, QUOTES.length)))
    expect(shownText()).toHaveClass('motion-reduce:transition-none')
  })

  it('shows the next quote on tap and gives it a full interval', () => {
    render(<QuoteLine />)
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
    render(<QuoteLine />)
    advance(QUOTE_INTERVAL_MS)
    expect(shownText()).toHaveClass('opacity-0')

    fireEvent.click(button())
    const next = nextRotation(STORED, QUOTES.length)
    expect(shownText()).toHaveClass('opacity-100')
    advance(QUOTE_FADE_MS)
    expect(shownText()).toHaveTextContent(labelAt(next))
  })

  it('pauses while the tab is hidden and restarts a full interval when it is visible again', () => {
    render(<QuoteLine />)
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
    render(<QuoteLine />)
    advance(QUOTE_INTERVAL_MS)
    expect(shownText()).toHaveClass('opacity-0')

    setVisibility('hidden')
    expect(vi.getTimerCount()).toBe(0)
    expect(shownText()).toHaveClass('opacity-100')
    expect(shownText()).toHaveTextContent(labelAt(STORED))
  })

  it('starts no timer when mounted in a hidden tab', () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    render(<QuoteLine />)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears its timers on unmount', () => {
    const { unmount } = render(<QuoteLine />)
    advance(QUOTE_INTERVAL_MS)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('has no axe violations between the top bar and the page', async () => {
    vi.useRealTimers()
    const { container } = render(
      <>
        <header>top bar</header>
        <QuoteLine />
        <main>page</main>
      </>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
