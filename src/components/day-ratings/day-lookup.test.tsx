import { fireEvent, render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import { buildYearHeatmap, type RatedDay } from '@/lib/day-rating-views'
import { DayLookup } from './day-lookup'

// #239 (WCAG 2.5.8): a day past the edit window is a 12 px square that opens
// nothing; rated ones have "Read an older day", and this control reads any
// drawn day, a missed one included, through one 44 px field.

const TODAY = '2026-12-07'
const LABEL = 'Day to look up'
const HINT = 'Pick a date to read its rating.'

function renderLookup(ratings: readonly RatedDay[] = [], joined: string | null = null): void {
  render(<DayLookup heatmap={buildYearHeatmap(TODAY, ratings, joined)} />)
}

function field(): HTMLInputElement {
  return screen.getByLabelText(LABEL)
}

function pick(date: string): void {
  fireEvent.change(field(), { target: { value: date } })
}

function result(): HTMLElement {
  return within(screen.getByRole('region', { name: 'Look up a day' })).getByRole('status')
}

describe('DayLookup', () => {
  it('is a labelled 44 px date field bounded by the drawn days', () => {
    renderLookup([], '2026-06-01')
    expect(field()).toHaveAttribute('type', 'date')
    expect(field()).toHaveClass('h-11')
    expect(field()).toHaveAttribute('min', '2026-06-01')
    expect(field()).toHaveAttribute('max', TODAY)
    expect(field()).toHaveAccessibleDescription(
      'Any day from Monday, June 1, 2026 to today, the squares too small to tap included.',
    )
    expect(result()).toHaveTextContent(HINT)
  })

  it('reads a missed day past the edit window, which no list holds', () => {
    renderLookup()
    pick('2026-11-06')
    expect(result()).toHaveTextContent('Friday, November 6, 2026: missed')
  })

  it('reads a rated older day and today', () => {
    renderLookup([{ date: '2026-03-02', rating: 5 }])
    pick('2026-03-02')
    expect(result()).toHaveTextContent('Monday, March 2, 2026: 5 of 5, Great')
    pick(TODAY)
    expect(result()).toHaveTextContent('Monday, December 7, 2026: not rated yet')
  })

  it('says when a date is not on the heatmap, and asks again once it is cleared', () => {
    renderLookup([], '2026-06-01')
    pick('2026-05-31')
    expect(result()).toHaveTextContent('That date is not on your year.')
    pick('')
    expect(result()).toHaveTextContent(HINT)
  })

  it('has no axe violations', async () => {
    renderLookup()
    pick('2026-11-06')
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
