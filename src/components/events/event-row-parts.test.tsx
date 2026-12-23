import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { eventColorVariants } from '@/lib/ui'
import { ColorDot } from './event-row-parts'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/server/actions/series', () => ({ updateSeries: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ updateEvent: vi.fn() }))

// The fill is the variant's own `bg-*` class (cn drops the chip's padding and
// type size, which the dot overrides).
function fillOf(color: 'amber' | 'default'): string {
  return (
    eventColorVariants({ color })
      .split(' ')
      .find((c) => c.startsWith('bg-')) ?? ''
  )
}

function dotOf(color: string | null): HTMLElement {
  const { container } = render(<ColorDot color={color} />)
  return container.firstElementChild as HTMLElement
}

describe('ColorDot', () => {
  it('paints a library colour that is not a CSS colour through the chip classes', () => {
    const dot = dotOf('amber')
    expect(fillOf('amber')).toBe('bg-event-amber')
    expect(dot).toHaveClass('bg-event-amber')
    expect(dot.style.backgroundColor).toBe('')
  })

  it('paints null and unknown names as the default colour', () => {
    for (const color of [null, 'not-a-colour']) {
      const dot = dotOf(color)
      expect(dot).toHaveClass(fillOf('default'))
    }
  })

  it('stays a decorative 12px circle', () => {
    const dot = dotOf('amber')
    expect(dot).toHaveAttribute('aria-hidden', 'true')
    expect(dot).toHaveClass('size-3', 'shrink-0', 'rounded-full')
  })
})
