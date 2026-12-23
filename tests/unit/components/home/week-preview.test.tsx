import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'

import { WeekPreview } from '@/components/home/week-preview'

describe('WeekPreview', () => {
  it('is one labelled picture: nothing in it can be focused or pressed', () => {
    const { container } = render(<WeekPreview />)
    expect(screen.getByRole('img', { name: /example week.*cy proposes/i })).toBeInTheDocument()
    expect(container.querySelector('a, button, input, [tabindex]')).toBeNull()
  })

  it('shows Monday to Friday, with the proposed event on the week and in the proposal', () => {
    render(<WeekPreview />)
    for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) {
      expect(screen.getByText(day)).toBeInTheDocument()
    }
    expect(screen.getAllByText('Run')).toHaveLength(2)
  })

  it('places a block by its hours: 4 pm to 5 pm of a 7 am to 7 pm day', () => {
    const { container } = render(<WeekPreview />)
    const proposed = container.querySelector<HTMLElement>('[data-proposed]')!
    expect(proposed.style.top).toBe('75%')
    expect(parseFloat(proposed.style.height)).toBeCloseTo(100 / 12)
  })

  it('locks the fixed events only', () => {
    const { container } = render(<WeekPreview />)
    const locked = [...container.querySelectorAll('.lucide-lock')].map(
      (icon) => icon.parentElement!.textContent,
    )
    expect(new Set(locked)).toEqual(new Set(['Class', 'Work']))
  })

  it('passes axe accessibility check', async () => {
    const { container } = render(<WeekPreview />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
