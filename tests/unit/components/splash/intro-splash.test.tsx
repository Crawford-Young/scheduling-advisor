import { fireEvent, render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INTRO_DURATION_MS, IntroSplash } from '@/components/splash/intro-splash'

/** The issue's budget for the whole intro, splash plus handoff morph. */
const INTRO_BUDGET_MS = 1200
/** --motion-slow: the brand-wordmark morph duration set in globals.css. */
const HANDOFF_MS = 400

function overlay(): HTMLElement {
  return screen.getByRole('status', { name: /cybond/i })
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('IntroSplash', () => {
  it('fits the splash and its handoff morph inside the intro budget', () => {
    expect(INTRO_DURATION_MS + HANDOFF_MS).toBeLessThanOrEqual(INTRO_BUDGET_MS)
  })

  it('shows the crest and the wordmark on the page background, with no flash colour', () => {
    render(<IntroSplash onComplete={vi.fn()} />)
    expect(overlay().className.split(/\s+/)).toContain('bg-background')
    expect(overlay().querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    expect(screen.getByText('Cybond')).toBeInTheDocument()
  })

  it('sets the crest over the wordmark as one centred column, spaced on the layout scale', () => {
    render(<IntroSplash onComplete={vi.fn()} />)
    const classes = overlay().className.split(/\s+/)
    expect(classes).toEqual(
      expect.arrayContaining(['flex', 'flex-col', 'items-center', 'justify-center', 'gap-6']),
    )
    const crest = overlay().querySelector('svg') as SVGSVGElement
    // A deliberate size: about three wordmark line heights (text-4xl, 40px).
    expect(crest.getAttribute('class')?.split(/\s+/)).toContain('size-28')
    // The accent TEXT token's own utility, not an arbitrary value around it.
    expect(crest.getAttribute('class')?.split(/\s+/)).toContain('text-accent-text')
    expect(crest.nextElementSibling).toBe(screen.getByText('Cybond'))
  })

  it('names the wordmark for the view-transition handoff to the sidebar BrandMark', () => {
    render(<IntroSplash onComplete={vi.fn()} />)
    expect((screen.getByText('Cybond') as HTMLElement).style.viewTransitionName).toBe(
      'brand-wordmark',
    )
  })

  it('completes once, after the intro duration', () => {
    const onComplete = vi.fn()
    render(<IntroSplash onComplete={onComplete} />)
    vi.advanceTimersByTime(INTRO_DURATION_MS - 1)
    expect(onComplete).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it('skips on a click or tap, and never completes twice', () => {
    const onComplete = vi.fn()
    render(<IntroSplash onComplete={onComplete} />)
    fireEvent.click(overlay())
    expect(onComplete).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(INTRO_DURATION_MS)
    fireEvent.click(overlay())
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it('skips on any key', () => {
    const onComplete = vi.fn()
    render(<IntroSplash onComplete={onComplete} />)
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it('tells assistive tech how to skip', () => {
    render(<IntroSplash onComplete={vi.fn()} />)
    expect(overlay().textContent).toMatch(/press any key or tap to skip/i)
  })

  it('stops its timer and key listener on unmount', () => {
    const onComplete = vi.fn()
    const { unmount } = render(<IntroSplash onComplete={onComplete} />)
    unmount()
    vi.advanceTimersByTime(INTRO_DURATION_MS)
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onComplete).not.toHaveBeenCalled()
  })

  it('has no axe violations', async () => {
    vi.useRealTimers()
    const { container } = render(<IntroSplash onComplete={vi.fn()} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
