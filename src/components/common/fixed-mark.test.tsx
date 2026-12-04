import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import { FixedMark } from './fixed-mark'

describe('FixedMark', () => {
  it('is an image named "Fixed", with a matching tooltip', () => {
    render(<FixedMark />)
    const mark = screen.getByRole('img', { name: 'Fixed' })
    expect(mark).toHaveAttribute('title', 'Fixed')
  })

  it('draws the lock glyph and hides it from assistive tech', () => {
    render(<FixedMark />)
    const glyph = screen.getByRole('img', { name: 'Fixed' }).querySelector('svg')
    expect(glyph).toHaveClass('lucide-lock')
    expect(glyph).toHaveAttribute('aria-hidden', 'true')
  })

  it('merges a caller class onto the mark', () => {
    render(<FixedMark className="ml-1" />)
    expect(screen.getByRole('img', { name: 'Fixed' })).toHaveClass('ml-1')
  })

  it('has no axe violations', async () => {
    const { container } = render(
      <p>
        Gym class <FixedMark />
      </p>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
