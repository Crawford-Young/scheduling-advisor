import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { RepeatOnDays } from './repeat-on-days'

// cybond-specs#19: phones have no Shift+drag, so the create form offers
// "Copy to other days": one toggle per weekday, the event's own day pressed and
// disabled (it is always created), every other day adds a one-off copy.

afterEach(cleanup)

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

describe('RepeatOnDays', () => {
  it('renders a named group of seven day toggles in Sunday-first order', () => {
    render(<RepeatOnDays ownDay={2} value={[]} onChange={vi.fn()} />)
    const group = screen.getByRole('group', { name: 'Copy to other days' })
    const buttons = Array.from(group.querySelectorAll('button'))
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(DAY_NAMES)
  })

  it("shows the event's own day pressed and disabled", () => {
    render(<RepeatOnDays ownDay={2} value={[]} onChange={vi.fn()} />)
    const own = screen.getByRole('button', { name: 'Tuesday' })
    expect(own).toHaveAttribute('aria-pressed', 'true')
    expect(own).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Monday' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('adds a day in Sunday-first order and removes it again', async () => {
    const onChange = vi.fn()
    const { rerender } = render(<RepeatOnDays ownDay={2} value={[4]} onChange={onChange} />)
    await userEvent.click(screen.getByRole('button', { name: 'Sunday' }))
    expect(onChange).toHaveBeenLastCalledWith([0, 4])

    rerender(<RepeatOnDays ownDay={2} value={[0, 4]} onChange={onChange} />)
    expect(screen.getByRole('button', { name: 'Thursday' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'Thursday' }))
    expect(onChange).toHaveBeenLastCalledWith([0])
  })

  it('never reports the own day, even when it is clicked', async () => {
    const onChange = vi.fn()
    render(<RepeatOnDays ownDay={2} value={[]} onChange={onChange} />)
    await userEvent.click(screen.getByRole('button', { name: 'Tuesday' }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('uses 44px toggles in a wrapping row (fits a 375px phone)', () => {
    render(<RepeatOnDays ownDay={0} value={[]} onChange={vi.fn()} />)
    const group = screen.getByRole('group', { name: 'Copy to other days' })
    expect(group.querySelector('[data-testid="repeat-on-days"]')).toHaveClass('flex-wrap')
    for (const button of group.querySelectorAll('button')) {
      expect(button).toHaveClass('size-11')
    }
  })

  it('says the copies are one-time, and where a weekly repeat is set', () => {
    render(<RepeatOnDays ownDay={0} value={[]} onChange={vi.fn()} />)
    expect(screen.getByRole('group', { name: 'Copy to other days' })).toHaveAccessibleDescription(
      'One-time copies, this week only. For every week, set Repeat to Weekly.',
    )
  })

  it('adds an error to the description when given its id', () => {
    render(
      <>
        <RepeatOnDays ownDay={0} value={[1]} onChange={vi.fn()} errorId="gap-error" />
        <p id="gap-error">Not on Monday.</p>
      </>,
    )
    expect(screen.getByRole('group', { name: 'Copy to other days' })).toHaveAccessibleDescription(
      'One-time copies, this week only. For every week, set Repeat to Weekly. Not on Monday.',
    )
  })

  it('has no axe violations', async () => {
    const { container } = render(
      <main>
        <RepeatOnDays ownDay={3} value={[1, 5]} onChange={vi.fn()} />
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
