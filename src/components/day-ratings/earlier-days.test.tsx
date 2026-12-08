import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { buildYearHeatmap } from '@/lib/day-rating-views'
import { EarlierDays } from './earlier-days'

const TODAY = '2026-12-07'

function renderList(
  onEditDay: (date: string, opener: HTMLElement) => void = vi.fn(),
): ReturnType<typeof render> {
  return render(
    <EarlierDays
      heatmap={buildYearHeatmap(TODAY, [{ date: '2026-12-05', rating: 3 }])}
      onEditDay={onEditDay}
    />,
  )
}

describe('EarlierDays', () => {
  it('is a labelled list of every day, rated or missed, newest first, each a 44 px button', () => {
    renderList()
    const section = screen.getByRole('region', { name: 'Rate or change an earlier day' })
    expect(section).toHaveTextContent('Yesterday and the 29 days before it, newest first.')
    const items = within(within(section).getByRole('list')).getAllByRole('listitem')
    // 30 days back, less today and yesterday (unrated: its own card asks).
    expect(items).toHaveLength(29)
    const first = within(items[0]!).getByRole('button', {
      name: 'Saturday, December 5, 2026: 3 of 5, Okay',
    })
    expect(first).toHaveClass('min-h-11')
    expect(first).toHaveAttribute('aria-haspopup', 'dialog')
    expect(within(items[1]!).getByRole('button')).toHaveAccessibleName(
      'Friday, December 4, 2026: missed',
    )
    expect(screen.queryByRole('button', { name: /December 6, 2026/ })).toBeNull()
  })

  it('lists yesterday as a normal row once it is rated', () => {
    render(
      <EarlierDays
        heatmap={buildYearHeatmap(TODAY, [{ date: '2026-12-06', rating: 5 }])}
        onEditDay={vi.fn()}
      />,
    )
    expect(screen.getAllByRole('button')[0]).toHaveAccessibleName(
      'Sunday, December 6, 2026: 5 of 5, Great',
    )
  })

  it('gives the heading a programmatic focus stop and each row its date', () => {
    renderList()
    expect(screen.getByRole('heading', { name: 'Rate or change an earlier day' })).toHaveAttribute(
      'tabindex',
      '-1',
    )
    expect(screen.getAllByRole('button')[0]).toHaveAttribute('data-earlier-row', '2026-12-05')
  })

  it('opens the day with the activated button as the focus opener', async () => {
    const user = userEvent.setup()
    const onEditDay = vi.fn()
    renderList(onEditDay)
    const button = screen.getByRole('button', { name: /^Friday, December 4, 2026/ })
    await user.click(button)
    expect(onEditDay).toHaveBeenCalledWith('2026-12-04', button)
    button.focus()
    await user.keyboard('{Enter}')
    expect(onEditDay).toHaveBeenCalledTimes(2)
  })

  it('renders nothing when no day is left to rate', () => {
    const { container } = render(
      <EarlierDays heatmap={buildYearHeatmap(TODAY, [], TODAY)} onEditDay={vi.fn()} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('has no axe violations', async () => {
    const { container } = renderList()
    expect(await axe(container)).toHaveNoViolations()
  })
})
