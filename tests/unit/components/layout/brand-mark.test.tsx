import { createHash } from 'node:crypto'
import { render, screen } from '@testing-library/react'
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { SplashProvider, useSplash } from '@/components/splash/splash-provider'
import { BrandCrest, BrandMark } from '@/components/layout/brand-mark'

function ShowSplashButton(): React.JSX.Element {
  const { showSplash } = useSplash()
  return <button onClick={showSplash}>show</button>
}

function renderMark(): void {
  render(
    <SplashProvider>
      <BrandMark />
      <ShowSplashButton />
    </SplashProvider>,
  )
}

describe('BrandMark', () => {
  it('renders the Cybond wordmark', () => {
    renderMark()
    expect(screen.getByText('Cybond')).toBeInTheDocument()
  })

  it('sets the whole wordmark in one uniform tone and weight, never a split "Cy" and "bond"', () => {
    renderMark()
    const mark = screen.getByText('Cybond')
    expect(mark.children).toHaveLength(0)
    expect(mark.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['text-foreground', 'text-sm', 'font-bold']),
    )
  })

  it('carries the brand-wordmark view-transition-name while the splash is inactive', () => {
    renderMark()
    const mark = screen.getByText('Cybond') as HTMLElement
    expect(mark.style.viewTransitionName).toBe('brand-wordmark')
  })

  it('drops the view-transition-name while the splash is active', async () => {
    renderMark()
    await act(async () => screen.getByText('show').click())
    const mark = screen.getByText('Cybond') as HTMLElement
    expect(mark.style.viewTransitionName).toBe('')
  })
})

describe('BrandCrest', () => {
  // The approved Twin Link mark (cybond-specs#12): one Potrace path of four
  // rotational subpaths. SHA-256 of that path's `d` attribute as approved;
  // the four lobes, joined back with single spaces, must reproduce it byte
  // for byte, so the geometry can never be hand-edited.
  const APPROVED_PATH_SHA256 = '9a6f5e3fc62b4382106e37aaf9e0934458db1e396fd899a700980750c5d4909e'
  const LOBE_STARTS = {
    nw: 'M151.0 64.0 ',
    ne: 'M338.8 64.0 ',
    se: 'M274.7 172.9 ',
    sw: 'M99.4 272.6 ',
  } as const

  function lobes(): SVGPathElement[] {
    const { container } = render(<BrandCrest />)
    return Array.from(container.querySelectorAll<SVGPathElement>('path'))
  }

  it('draws a decorative, filled mark in the current text colour', () => {
    const { container } = render(<BrandCrest className="size-8" />)
    const svg = container.querySelector('svg') as SVGSVGElement
    expect(svg).toHaveAttribute('viewBox', '0 0 500 500')
    expect(svg).toHaveAttribute('fill', 'currentColor')
    expect(svg).toHaveAttribute('stroke', 'none')
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg).toHaveAttribute('focusable', 'false')
    expect(svg.getAttribute('class')).toBe('size-8')
  })

  it('is the four Twin Link lobes, nw, ne, se, sw, each its own even-odd path', () => {
    const paths = lobes()
    expect(paths.map((path) => path.getAttribute('data-crest-lobe'))).toEqual([
      'nw',
      'ne',
      'se',
      'sw',
    ])
    for (const path of paths) {
      expect(path).toHaveAttribute('fill-rule', 'evenodd')
      expect(path.getAttribute('d')?.endsWith('z')).toBe(true)
    }
  })

  it('starts each lobe at its own subpath of the approved mark', () => {
    for (const path of lobes()) {
      const lobe = path.getAttribute('data-crest-lobe') as keyof typeof LOBE_STARTS
      expect(path.getAttribute('d')?.startsWith(LOBE_STARTS[lobe])).toBe(true)
    }
  })

  it('copies the approved geometry verbatim', () => {
    const joined = lobes()
      .map((path) => path.getAttribute('d'))
      .join(' ')
    expect(createHash('sha256').update(joined).digest('hex')).toBe(APPROVED_PATH_SHA256)
  })

  it('keeps nothing of the stroked shield crest', () => {
    const { container } = render(<BrandCrest />)
    expect(container.querySelectorAll('circle')).toHaveLength(0)
    expect(container.querySelectorAll('[data-crest]')).toHaveLength(0)
    expect(container.querySelectorAll('[pathLength]')).toHaveLength(0)
  })
})
