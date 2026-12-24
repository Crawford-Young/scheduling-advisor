import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import { ChatPopupSkeleton } from './chat-popup-skeleton'

describe('ChatPopupSkeleton', () => {
  it('says the chat is loading, its shapes hidden from assistive tech', () => {
    render(<ChatPopupSkeleton />)
    const status = screen.getByRole('status')
    // Text, not a label: a live region announces its content.
    expect(status).toHaveTextContent(/^Loading chat$/)
    expect(status.children).toHaveLength(2)
    expect(status.lastElementChild).toHaveAttribute('aria-hidden', 'true')
  })

  it('draws bubbles on both sides over a composer bar', () => {
    render(<ChatPopupSkeleton />)
    const rows = screen.getAllByTestId('skeleton-bubble')
    expect(rows.length).toBeGreaterThanOrEqual(3)
    expect(rows.some((row) => row.classList.contains('ml-auto'))).toBe(true)
    expect(rows.some((row) => !row.classList.contains('ml-auto'))).toBe(true)
    expect(screen.getByTestId('skeleton-composer')).toHaveClass('h-11')
  })

  // The library's shimmer base is the panel's own fill, so an unraised shape
  // would vanish on it; the sweep itself stops under reduced motion.
  it('raises every shape off the panel and holds it still under reduced motion', () => {
    render(<ChatPopupSkeleton />)
    const shapes = [
      ...screen.getAllByTestId('skeleton-bubble'),
      screen.getByTestId('skeleton-composer'),
    ]
    for (const shape of shapes) {
      expect(shape).toHaveClass('bg-surface-raised', 'motion-reduce:after:hidden')
      expect(shape).not.toHaveClass('bg-surface')
    }
  })

  it('has no axe violations', async () => {
    const { container } = render(<ChatPopupSkeleton />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
