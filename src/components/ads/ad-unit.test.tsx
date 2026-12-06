import { StrictMode } from 'react'
import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AdUnit } from './ad-unit'

// next/script injects into the document after hydration; the mock surfaces the
// props it was given so the loader's source and strategy can be asserted.
vi.mock('next/script', () => ({
  default: ({
    id,
    src,
    strategy,
    crossOrigin,
  }: {
    readonly id?: string
    readonly src?: string
    readonly strategy?: string
    readonly crossOrigin?: string
  }) => (
    <div
      data-testid="next-script"
      data-id={id}
      data-src={src}
      data-strategy={strategy}
      data-crossorigin={crossOrigin}
    />
  ),
}))

const LOADER =
  'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-4628379278051632'

function adSlot(container: HTMLElement): HTMLElement {
  const ins = container.querySelector<HTMLElement>('ins.adsbygoogle')
  if (!ins) throw new Error('no ad slot rendered')
  return ins
}

describe('AdUnit', () => {
  beforeEach(() => {
    window.adsbygoogle = []
  })

  afterEach(() => {
    delete window.adsbygoogle
  })

  it('renders one responsive AdSense slot for the given unit', () => {
    const { container } = render(<AdUnit slot="2520849293" />)
    const ins = adSlot(container)
    expect(ins).toHaveAttribute('data-ad-client', 'ca-pub-4628379278051632')
    expect(ins).toHaveAttribute('data-ad-slot', '2520849293')
    expect(ins).toHaveAttribute('data-ad-format', 'auto')
    expect(ins).toHaveAttribute('data-full-width-responsive', 'true')
    expect(container.querySelectorAll('ins')).toHaveLength(1)
  })

  it('loads the AdSense loader after hydration', () => {
    render(<AdUnit slot="2520849293" />)
    const script = screen.getByTestId('next-script')
    expect(script).toHaveAttribute('data-src', LOADER)
    expect(script).toHaveAttribute('data-strategy', 'afterInteractive')
    expect(script).toHaveAttribute('data-crossorigin', 'anonymous')
  })

  it('adds no chrome: no heading, label or text around the slot', () => {
    const { container } = render(<AdUnit slot="2520849293" />)
    expect(container.textContent).toBe('')
    expect(screen.queryByRole('heading')).not.toBeInTheDocument()
  })

  it('collapses away when AdSense reports the slot unfilled', () => {
    const { container } = render(<AdUnit slot="2520849293" />)
    // AdSense sets data-ad-status="unfilled"; the value-scoped variant hides it.
    expect(adSlot(container).className).toContain('data-[ad-status=unfilled]:hidden!')
  })

  it('stays invisible until AdSense marks it filled, so a pending slot shows no blank box (#152)', () => {
    const { container } = render(<AdUnit slot="2520849293" />)
    // Invisible, not hidden: AdSense still measures the slot's width to size it.
    expect(adSlot(container).className.split(/\s+/)).toContain(
      'not-data-[ad-status=filled]:invisible',
    )
  })

  it('takes no space until AdSense fills it: the section gap comes with the ad', () => {
    const { container } = render(<AdUnit slot="2520849293" />)
    const classes = adSlot(container).className.split(/\s+/)
    // A margin below the ad falls outside the scrollable overflow of the
    // fixed-height page column, so no spacing but the top gap lives on the slot.
    expect(classes.filter((c) => /(^|:)(m|mt|mb|my|p|pt|pb|py|min-h|h)-/.test(c))).toEqual([
      'data-[ad-status=filled]:mt-10',
    ])
  })

  it('clears the floating Cy button with wrapper padding that only a filled slot turns on', () => {
    const { container } = render(<AdUnit slot="2520849293" />)
    const wrapper = adSlot(container).parentElement
    expect(wrapper).not.toBe(container)
    expect(wrapper?.tagName).toBe('DIV')
    const classes = (wrapper?.className ?? '').split(/\s+/).filter(Boolean)
    // 80 px = the Cy button's 56 px plus its 24 px inset; the button only exists from md up.
    expect(classes).toEqual(['md:has-[ins[data-ad-status=filled]]:pb-20'])
  })

  it('asks AdSense to fill the slot once per mount', () => {
    render(<AdUnit slot="2520849293" />)
    expect(window.adsbygoogle).toEqual([{}])
  })

  it('creates the adsbygoogle queue when the loader has not run yet', () => {
    delete window.adsbygoogle
    render(<AdUnit slot="2520849293" />)
    expect(window.adsbygoogle).toEqual([{}])
  })

  it('pushes only once for the same slot under StrictMode effect replay', () => {
    render(
      <StrictMode>
        <AdUnit slot="2520849293" />
      </StrictMode>,
    )
    expect(window.adsbygoogle).toHaveLength(1)
  })

  it('pushes again for the new slot after a route change remounts it', () => {
    const first = render(<AdUnit slot="2520849293" />)
    first.unmount()
    render(<AdUnit slot="2520849293" />)
    expect(window.adsbygoogle).toHaveLength(2)
  })

  it('keeps the page up when AdSense rejects the push', () => {
    const push = vi.fn(() => {
      throw new Error('TagError')
    })
    window.adsbygoogle = { push } as unknown as unknown[]
    const { container } = render(<AdUnit slot="2520849293" />)
    expect(push).toHaveBeenCalledTimes(1)
    expect(adSlot(container)).toBeInTheDocument()
  })

  it('passes axe accessibility check', async () => {
    const { container } = render(
      <main>
        <AdUnit slot="2520849293" />
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
