import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const setRatingMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: (input: unknown) => setRatingMock(input),
  clearDayRating: vi.fn(),
}))

import { YesterdayPrompt } from './yesterday-prompt'

const YESTERDAY = '2026-12-06'
const NAME = 'Catch up on yesterday'

function region(): HTMLElement {
  return screen.getByRole('region', { name: NAME })
}

beforeEach(() => {
  setRatingMock.mockReset().mockResolvedValue({ data: { date: YESTERDAY, rating: 4 } })
})

describe('YesterdayPrompt', () => {
  it('asks about yesterday, by name, when it has no rating', () => {
    render(<YesterdayPrompt date={YESTERDAY} rating={null} note={null} />)
    expect(region()).toHaveTextContent('Sunday, December 6, 2026')
    expect(
      within(region()).getByRole('radiogroup', { name: 'How was yesterday?' }),
    ).toBeInTheDocument()
    expect(within(region()).getByRole('radio', { name: 'Rate yesterday 4 of 5' })).toHaveClass(
      'min-w-11',
    )
  })

  it('says nothing when yesterday is already rated', () => {
    const { container } = render(<YesterdayPrompt date={YESTERDAY} rating={3} note={null} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('saves a tap for yesterday and stays to say so after the rating lands', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<YesterdayPrompt date={YESTERDAY} rating={null} note={null} />)
    await user.click(within(region()).getByRole('radio', { name: 'Rate yesterday 4 of 5' }))
    expect(setRatingMock).toHaveBeenCalledWith({ date: YESTERDAY, rating: 4 })
    await within(region()).findByText('Rating saved.')
    // The page refreshes with the saved rating; the card holds its place.
    rerender(<YesterdayPrompt date={YESTERDAY} rating={4} note={null} />)
    expect(within(region()).getByText('Rating saved.')).toBeInTheDocument()
    expect(within(region()).getByRole('radio', { name: 'Rate yesterday 4 of 5' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
  })

  it('offers yesterday’s note once it is rated, and shows the saved one after a refresh', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<YesterdayPrompt date={YESTERDAY} rating={null} note={null} />)
    expect(within(region()).queryByRole('textbox')).toBeNull()
    await user.click(within(region()).getByRole('radio', { name: 'Rate yesterday 4 of 5' }))
    const name = 'Note for yesterday (optional)'
    expect(within(region()).getByRole('textbox', { name })).toHaveValue('')
    rerender(<YesterdayPrompt date={YESTERDAY} rating={4} note="slept well" />)
    expect(within(region()).getByRole('textbox', { name })).toHaveValue('slept well')
  })

  // The card saves a tap at once, so "Save note" is there with the field and
  // carries the tapped rating; leaving with unsaved text saves it the same way.
  it('saves yesterday’s note with the tapped rating, by "Save note" or by going away', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<YesterdayPrompt date={YESTERDAY} rating={null} note={null} />)
    await user.click(within(region()).getByRole('radio', { name: 'Rate yesterday 4 of 5' }))
    const field = within(region()).getByRole('textbox', { name: 'Note for yesterday (optional)' })
    await user.type(field, 'slept well')
    await user.click(within(region()).getByRole('button', { name: 'Save note' }))
    expect(setRatingMock).toHaveBeenLastCalledWith({
      date: YESTERDAY,
      rating: 4,
      note: 'slept well',
      expectedRating: 4,
    })
    await user.type(field, '!')
    unmount()
    expect(setRatingMock).toHaveBeenLastCalledWith({
      date: YESTERDAY,
      rating: 4,
      note: 'slept well!',
      expectedRating: 4,
      noteFrom: 'slept well',
      noteSent: 'slept well',
    })
  })

  it('moves on with the day: a new unrated yesterday is asked about afresh', () => {
    const { rerender } = render(<YesterdayPrompt date={YESTERDAY} rating={3} note={null} />)
    rerender(<YesterdayPrompt date="2026-12-07" rating={null} note={null} />)
    expect(region()).toHaveTextContent('Monday, December 7, 2026')
  })

  it('has no axe violations', async () => {
    const { container } = render(<YesterdayPrompt date={YESTERDAY} rating={null} note={null} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
