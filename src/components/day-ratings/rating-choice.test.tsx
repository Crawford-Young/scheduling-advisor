import * as React from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { DAY_RATINGS } from '@/lib/day-rating'
import { RatingChoice } from './rating-choice'

function renderChoice(
  value: 1 | 2 | 3 | 4 | 5 | null = null,
  onClear?: () => void,
): { onChange: ReturnType<typeof vi.fn> } & ReturnType<typeof render> {
  const onChange = vi.fn()
  const view = render(
    <RatingChoice label="How was today?" value={value} onChange={onChange} onClear={onClear} />,
  )
  return { onChange, ...view }
}

function group(): HTMLElement {
  return screen.getByRole('radiogroup', { name: 'How was today?' })
}

describe('RatingChoice', () => {
  it('is a named radio group of five ratings, each named "Rate today N of 5"', () => {
    renderChoice()
    const radios = within(group()).getAllByRole('radio')
    expect(radios.map((r) => r.getAttribute('aria-label'))).toEqual(
      DAY_RATINGS.map((n) => `Rate today ${n} of 5`),
    )
  })

  it('names its ratings for another day when given one', () => {
    render(
      <RatingChoice label="How was this day?" subject="this day" value={null} onChange={vi.fn()} />,
    )
    const radios = within(
      screen.getByRole('radiogroup', { name: 'How was this day?' }),
    ).getAllByRole('radio')
    expect(radios.map((r) => r.getAttribute('aria-label'))).toEqual(
      DAY_RATINGS.map((n) => `Rate this day ${n} of 5`),
    )
  })

  it('shows each rating’s number AND an icon, so colour is never the only cue', () => {
    renderChoice()
    for (const radio of within(group()).getAllByRole('radio')) {
      const n = radio.getAttribute('aria-label')!.match(/(\d) of 5/)![1]
      expect(radio).toHaveTextContent(n!)
      const icon = radio.querySelector('svg')
      expect(icon).not.toBeNull()
      expect(icon).toHaveAttribute('aria-hidden', 'true')
    }
  })

  it('gives every rating a 44 px target', () => {
    renderChoice()
    for (const radio of within(group()).getAllByRole('radio')) {
      expect(radio.className).toMatch(/\bh-11\b/)
      expect(radio.className).toMatch(/\bmin-w-11\b/)
    }
  })

  it('fills the chosen rating with its own token colour pair', () => {
    renderChoice(4)
    const chosen = screen.getByRole('radio', { name: 'Rate today 4 of 5' })
    expect(chosen).toHaveAttribute('aria-checked', 'true')
    expect(chosen.className).toContain('data-[state=on]:bg-rating-4')
    expect(chosen.className).toContain('data-[state=on]:text-rating-4-foreground')
    expect(chosen.className).not.toContain('data-[state=on]:bg-accent')
    // tailwind-merge must drop the library's base pair, not keep both.
    expect(chosen.className).not.toContain('data-[state=on]:text-accent-text')
    // The library's accent border would ring the rating's own colour.
    expect(chosen.className).toContain('data-[state=on]:border-input')
    expect(chosen.className).not.toContain('data-[state=on]:border-accent')
  })

  it('reports a tap as the rating number', () => {
    const { onChange } = renderChoice()
    fireEvent.click(screen.getByRole('radio', { name: 'Rate today 2 of 5' }))
    expect(onChange).toHaveBeenCalledWith(2)
  })

  it('never un-presses: tapping the chosen rating again does nothing', () => {
    const { onChange } = renderChoice(3)
    fireEvent.click(screen.getByRole('radio', { name: 'Rate today 3 of 5' }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('is keyboard operable: arrows move focus, Space picks', async () => {
    const user = userEvent.setup()
    const { onChange } = renderChoice()
    await user.tab()
    expect(screen.getByRole('radio', { name: 'Rate today 1 of 5' })).toHaveFocus()
    await user.keyboard('{ArrowRight}{ArrowRight}')
    expect(screen.getByRole('radio', { name: 'Rate today 3 of 5' })).toHaveFocus()
    await user.keyboard(' ')
    expect(onChange).toHaveBeenCalledWith(3)
  })

  it('offers "Clear rating" only when a rating is chosen and onClear is given', () => {
    const onClear = vi.fn()
    const { rerender } = render(
      <RatingChoice label="How was today?" value={null} onChange={vi.fn()} onClear={onClear} />,
    )
    expect(screen.queryByRole('button', { name: 'Clear rating' })).toBeNull()
    rerender(<RatingChoice label="How was today?" value={5} onChange={vi.fn()} onClear={onClear} />)
    const clear = screen.getByRole('button', { name: 'Clear rating' })
    expect(clear.className).toMatch(/\bmin-h-11\b/)
    fireEvent.click(clear)
    expect(onClear).toHaveBeenCalledTimes(1)
    rerender(<RatingChoice label="How was today?" value={5} onChange={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Clear rating' })).toBeNull()
  })

  it('hands focus to the first rating when "Clear rating" goes away', () => {
    function Harness(): React.JSX.Element {
      const [value, setValue] = React.useState<1 | 2 | 3 | 4 | 5 | null>(4)
      return (
        <RatingChoice
          label="How was today?"
          value={value}
          onChange={setValue}
          onClear={() => setValue(null)}
        />
      )
    }
    render(<Harness />)
    const clear = screen.getByRole('button', { name: 'Clear rating' })
    clear.focus()
    fireEvent.click(clear)
    expect(screen.queryByRole('button', { name: 'Clear rating' })).toBeNull()
    expect(screen.getByRole('radio', { name: 'Rate today 1 of 5' })).toHaveFocus()
  })

  it('marks itself busy without dropping focus (aria-disabled, never disabled)', () => {
    render(
      <RatingChoice label="How was today?" value={2} onChange={vi.fn()} onClear={vi.fn()} busy />,
    )
    expect(group()).toHaveAttribute('aria-busy', 'true')
    for (const radio of within(group()).getAllByRole('radio')) expect(radio).toBeEnabled()
  })

  it('has no axe violations, unrated or rated', async () => {
    const { container, rerender } = renderChoice()
    expect(await axe(container)).toHaveNoViolations()
    rerender(<RatingChoice label="How was today?" value={1} onChange={vi.fn()} onClear={vi.fn()} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
