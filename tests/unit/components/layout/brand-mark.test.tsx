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
})
