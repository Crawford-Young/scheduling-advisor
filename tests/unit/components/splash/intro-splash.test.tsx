import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INTRO_DURATION_MS, IntroSplash } from '@/components/splash/intro-splash'

/** The issue's budget for the whole intro, splash plus handoff morph. */
const INTRO_BUDGET_MS = 1200
/** --motion-slow: the brand-wordmark morph and lobe convergence duration. */
const HANDOFF_MS = 400
const LOBE_MS = 400
/** When the wordmark starts rising (cybond-specs#12: 350-800 ms). */
const WORDMARK_RISE_START_MS = 350

const GLOBALS_CSS = readFileSync(path.resolve(__dirname, '../../../../src/app/globals.css'), 'utf8')

/** The body of the block opened by the first `{` after `start`, braces balanced. */
function blockAfter(css: string, start: number): string {
  const open = css.indexOf('{', start)
  let depth = 0
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++
    if (css[i] === '}') depth--
    if (depth === 0) return css.slice(open + 1, i)
  }
  throw new Error('unbalanced block')
}

/** The motion-safe block that animates the intro. */
function introMotionCss(): string {
  const marker = '@media (prefers-reduced-motion: no-preference)'
  let at = GLOBALS_CSS.indexOf(marker)
  while (at !== -1) {
    const body = blockAfter(GLOBALS_CSS, at)
    if (body.includes('.intro-crest')) return body
    at = GLOBALS_CSS.indexOf(marker, at + marker.length)
  }
  throw new Error('no motion-safe intro block')
}

function ruleBody(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  if (at === -1) throw new Error(`no rule for ${selector}`)
  return blockAfter(css, at)
}

function msValues(declarations: string): number[] {
  return Array.from(declarations.matchAll(/(\d+)ms/g), (match) => Number(match[1]))
}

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
    expect(crest.getAttribute('class')?.split(/\s+/)).toContain('intro-crest')
    // A deliberate size: about three wordmark line heights (text-4xl, 40px).
    expect(crest.getAttribute('class')?.split(/\s+/)).toContain('size-28')
    // The accent TEXT token's own utility, not an arbitrary value around it.
    expect(crest.getAttribute('class')?.split(/\s+/)).toContain('text-accent-text')
    expect(crest.nextElementSibling).toBe(screen.getByText('Cybond'))
  })

  it('shows the Twin Link mark, whose four lobes the intro converges', () => {
    render(<IntroSplash onComplete={vi.fn()} />)
    const lobes = Array.from(overlay().querySelectorAll('svg [data-crest-lobe]'))
    expect(lobes.map((lobe) => lobe.getAttribute('data-crest-lobe'))).toEqual([
      'nw',
      'ne',
      'se',
      'sw',
    ])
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

describe('intro motion (globals.css)', () => {
  const LOBES = [
    { lobe: 'nw', x: '-18px', y: '-18px', delayMs: 0 },
    { lobe: 'ne', x: '18px', y: '-18px', delayMs: 50 },
    { lobe: 'se', x: '18px', y: '18px', delayMs: 100 },
    { lobe: 'sw', x: '-18px', y: '18px', delayMs: 150 },
  ] as const

  it.each(LOBES)(
    'converges the $lobe lobe from ($x, $y) after $delayMs ms',
    ({ lobe, x, y, delayMs }) => {
      const body = ruleBody(introMotionCss(), `.intro-crest [data-crest-lobe='${lobe}']`)
      expect(body).toMatch(new RegExp(`--lobe-x:\\s*${x};`))
      expect(body).toMatch(new RegExp(`--lobe-y:\\s*${y};`))
      expect(body).toMatch(new RegExp(`animation-delay:\\s*${delayMs}ms;`))
    },
  )

  it('eases every lobe from its offset, transparent, to rest over --motion-slow', () => {
    const lobes = ruleBody(introMotionCss(), '.intro-crest [data-crest-lobe]')
    expect(lobes).toMatch(
      /animation:\s*intro-converge var\(--motion-slow\) var\(--ease-out\) both;/,
    )
    const keyframes = blockAfter(GLOBALS_CSS, GLOBALS_CSS.indexOf('@keyframes intro-converge'))
    const from = ruleBody(keyframes, 'from')
    expect(from).toMatch(/opacity:\s*0;/)
    expect(from).toMatch(/transform:\s*translate\(var\(--lobe-x\), var\(--lobe-y\)\);/)
    const to = ruleBody(keyframes, 'to')
    expect(to).toMatch(/opacity:\s*1;/)
    expect(to).toMatch(/transform:\s*translate\(0, 0\);/)
  })

  it('lands the last lobe before the intro hands off', () => {
    const lastDelay = Math.max(...LOBES.map((lobe) => lobe.delayMs))
    expect(lastDelay + LOBE_MS).toBeLessThanOrEqual(INTRO_DURATION_MS)
  })

  it('keeps the crest settle from 0.94 scale', () => {
    expect(ruleBody(introMotionCss(), '.intro-crest')).toMatch(/animation:\s*intro-settle /)
    const settle = blockAfter(GLOBALS_CSS, GLOBALS_CSS.indexOf('@keyframes intro-settle'))
    expect(ruleBody(settle, 'from')).toMatch(/scale\(0\.94\)/)
  })

  it('rises the wordmark from 350 ms and lands it by the handoff', () => {
    const body = ruleBody(introMotionCss(), '.intro-wordmark')
    expect(body).toMatch(/animation:\s*intro-rise /)
    const [durationMs, delayMs] = msValues(body)
    expect(delayMs).toBe(WORDMARK_RISE_START_MS)
    expect((delayMs ?? 0) + (durationMs ?? 0)).toBe(INTRO_DURATION_MS)
  })

  it('drops the stroked crest draw-on', () => {
    expect(GLOBALS_CSS).not.toMatch(/\[data-crest=/)
    expect(GLOBALS_CSS).not.toMatch(/stroke-dash/)
  })
})
