import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const setRatingMock = vi.hoisted(() => vi.fn())
const clearRatingMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: (input: unknown) => setRatingMock(input),
  clearDayRating: (input: unknown) => clearRatingMock(input),
}))

import { RatingPickFields } from './rating-pick-fields'
import { useRatingPick } from './use-rating-pick'
import type { DayRating } from '@/lib/day-rating'

const DATE = '2026-12-05'
const LABEL = 'How was this day?'

function Host({
  rating,
  clearable,
}: {
  readonly rating: DayRating | null
  readonly clearable?: boolean
}): React.JSX.Element {
  const pick = useRatingPick(DATE, rating)
  return (
    <RatingPickFields
      pick={pick}
      date={DATE}
      note={null}
      label={LABEL}
      subject="this day"
      clearable={clearable}
    />
  )
}

beforeEach(() => {
  setRatingMock.mockReset().mockResolvedValue({ data: {} })
  clearRatingMock.mockReset().mockResolvedValue({ data: {} })
})

describe('RatingPickFields', () => {
  it('names the group, the radios and the note by the label and subject', () => {
    render(<Host rating={null} />)
    expect(screen.getByRole('radiogroup', { name: LABEL })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Rate this day 3 of 5' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('saves a tap and shows the status line and its note once rated', async () => {
    render(<Host rating={null} />)
    await userEvent.setup().click(screen.getByRole('radio', { name: 'Rate this day 4 of 5' }))
    expect(setRatingMock).toHaveBeenCalledWith({ date: DATE, rating: 4 })
    expect(await screen.findByText('Rating saved.')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Note for this day (optional)' })).toBeVisible()
  })

  it('offers Clear only when clearable', () => {
    const { rerender } = render(<Host rating={3} clearable />)
    expect(screen.getByRole('button', { name: /clear/i })).toBeInTheDocument()
    rerender(<Host rating={3} />)
    expect(screen.queryByRole('button', { name: /clear/i })).toBeNull()
  })

  it('shows a failed write in the alert', async () => {
    setRatingMock.mockResolvedValue({ error: 'Nope' })
    render(<Host rating={null} />)
    await userEvent.setup().click(screen.getByRole('radio', { name: 'Rate this day 2 of 5' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Nope')
  })
})
