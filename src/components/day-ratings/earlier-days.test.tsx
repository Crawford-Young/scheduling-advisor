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
  it('is a labelled list of unrated days, most recent first, each a 44 px button', () => {
    renderList()
    const section = screen.getByRole('region', { name: 'Rate an earlier day' })
    expect(section).toHaveTextContent('the last 30 days')
    const items = within(within(section).getByRole('list')).getAllByRole('listitem')
    expect(items).toHaveLength(29)
    const first = within(items[0]!).getByRole('button', {
      name: 'Sunday, December 6, 2026: not rated',
    })
    expect(first).toHaveClass('min-h-11')
    expect(first).toHaveAttribute('aria-haspopup', 'dialog')
    expect(within(items[1]!).getByRole('button')).toHaveAccessibleName(
      'Friday, December 4, 2026: not rated',
    )
    expect(screen.queryByRole('button', { name: /December 5, 2026/ })).toBeNull()
  })

  it('opens the day with the activated button as the focus opener', async () => {
    const user = userEvent.setup()
    const onEditDay = vi.fn()
    renderList(onEditDay)
    const button = screen.getByRole('button', { name: /^Sunday, December 6, 2026/ })
    await user.click(button)
    expect(onEditDay).toHaveBeenCalledWith('2026-12-06', button)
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
