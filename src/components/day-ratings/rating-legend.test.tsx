import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import { RatingLegend } from './rating-legend'

describe('RatingLegend', () => {
  it('lists the five ratings low to high, each with its number and word', () => {
    render(<RatingLegend />)
    const list = screen.getByRole('list', { name: 'Rating colours' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['1 Rough', '2 Hard', '3 Okay', '4 Good', '5 Great'])
  })

  it('draws each swatch with its rating token pair, the number on the fill', () => {
    render(<RatingLegend />)
    const items = within(screen.getByRole('list')).getAllByRole('listitem')
    items.forEach((item, index) => {
      const rating = index + 1
      const swatch = item.querySelector('[data-rating-swatch]')!
      expect(swatch).toHaveTextContent(String(rating))
      expect(swatch.className).toContain(`bg-rating-${rating}`)
      expect(swatch.className).toContain(`text-rating-${rating}-foreground`)
    })
  })

  it('takes a className for placement', () => {
    render(<RatingLegend className="mt-2" />)
    expect(screen.getByRole('list')).toHaveClass('mt-2')
  })

  it('has no axe violations', async () => {
    const { container } = render(<RatingLegend />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
