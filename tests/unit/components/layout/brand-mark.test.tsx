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
  it('draws the crest as a decorative SVG in the current text colour', () => {
    const { container } = render(<BrandCrest className="size-8" />)
    const svg = container.querySelector('svg') as SVGSVGElement
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg).toHaveAttribute('stroke', 'currentColor')
    expect(svg.getAttribute('class')).toContain('size-8')
    // shield, heart, and the two heads
    expect(svg.querySelectorAll('path').length).toBeGreaterThanOrEqual(2)
    expect(svg.querySelectorAll('circle').length).toBe(2)
  })

  // The intro draws the crest on (#128). Every partial frame has to read as
  // one growing drawing, so the strokes are ordered: the shield outline grows
  // from its apex down both sides at once, the heart's lobes branch inward
  // from those sides to meet at the dip, and the ring drops from there.
  const APEX = 'M24 4'
  const BOTTOM_POINT = '18.5 17'
  const DIP = '11 7.5'

  function strokes(part: string): SVGPathElement[] {
    const { container } = render(<BrandCrest />)
    return Array.from(container.querySelectorAll<SVGPathElement>(`path[data-crest="${part}"]`))
  }

  it('draws the shield outline as two mirrored halves from the apex to the bottom point', () => {
    const outline = strokes('outline')
    expect(outline).toHaveLength(2)
    for (const half of outline) {
      const d = half.getAttribute('d') ?? ''
      expect(d.startsWith(APEX)).toBe(true)
      expect(d.endsWith(BOTTOM_POINT)).toBe(true)
    }
  })

  it('draws the heart lobes from the shield sides inward to meet at the dip', () => {
    const lobes = strokes('lobe')
    expect(lobes).toHaveLength(2)
    const starts = lobes.map((lobe) => (lobe.getAttribute('d') ?? '').split('c')[0])
    expect(starts).toEqual(['M5.5 26', 'M42.5 26'])
    for (const lobe of lobes) expect(lobe.getAttribute('d')?.endsWith(DIP)).toBe(true)
  })

  it('draws the ring last, from the top, just under the dip', () => {
    const [ring] = strokes('ring')
    expect(ring?.getAttribute('d')?.startsWith('M24 28')).toBe(true)
  })

  it('gives every stroke a unit path length, so a draw-on needs no measuring', () => {
    const { container } = render(<BrandCrest />)
    const paths = container.querySelectorAll('path')
    expect(paths).toHaveLength(5)
    for (const path of paths) expect(path).toHaveAttribute('pathLength', '1')
  })
})
