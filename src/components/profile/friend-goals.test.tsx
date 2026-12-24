import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import { FriendGoals, type FriendGoalItem } from './friend-goals'

const RUN: FriendGoalItem = {
  title: 'Run every week',
  status: 'On track',
  progressPercent: 60,
  targetDate: null,
}
const RACE: FriendGoalItem = {
  title: 'Finish the half marathon',
  status: 'Achieved',
  progressPercent: 100,
  targetDate: '2027-04-11',
}

describe('FriendGoals', () => {
  it('renders nothing at all without goals, so the page never says whether any exist', () => {
    const { container } = render(<FriendGoals goals={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('heads the section "Goals" and lists each goal in the order given', () => {
    render(<FriendGoals goals={[RUN, RACE]} />)
    const section = screen.getByRole('region', { name: 'Goals' })
    const items = within(section).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('Run every week')
    expect(items[1]).toHaveTextContent('Finish the half marathon')
  })

  it('shows the status word, the progress and its bar for each goal', () => {
    render(<FriendGoals goals={[RUN]} />)
    const item = screen.getByRole('listitem')
    expect(within(item).getByText('On track')).toBeInTheDocument()
    expect(within(item).getByText('60% there')).toBeInTheDocument()
    expect(
      within(item).getByRole('progressbar', { name: 'Run every week progress' }),
    ).toHaveAttribute('aria-valuenow', '60')
  })

  it('shows the status word with no percent and no bar for a goal of limits only (#238)', () => {
    render(<FriendGoals goals={[{ ...RUN, progressPercent: null }]} />)
    const item = screen.getByRole('listitem')
    expect(within(item).getByText('On track')).toBeInTheDocument()
    expect(item).not.toHaveTextContent('%')
    expect(within(item).queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('shows a milestone’s target date, and none for an ongoing goal', () => {
    render(<FriendGoals goals={[RUN, RACE]} />)
    const [run, race] = screen.getAllByRole('listitem')
    expect(race).toHaveTextContent('Target date: Apr 11, 2027')
    expect(run).not.toHaveTextContent('Target date')
  })

  it('shows a title made only of free text as written', () => {
    render(<FriendGoals goals={[{ ...RUN, title: 'Lose 5 kg by June' }]} />)
    expect(screen.getByText('Lose 5 kg by June')).toBeInTheDocument()
  })

  it.each(['light', 'dark'])('passes axe in the %s theme', async (theme) => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    render(
      <main>
        <h1>Ada</h1>
        <FriendGoals goals={[RUN, RACE, { ...RUN, title: 'Spend less', progressPercent: null }]} />
      </main>,
    )
    expect(await axe(document.body)).toHaveNoViolations()
    document.documentElement.classList.remove('dark')
  })
})

describe('FriendGoals: one long unbroken word', () => {
  it('may break the title anywhere', () => {
    const word = 'w'.repeat(120)
    render(<FriendGoals goals={[{ ...RUN, title: word }]} />)
    expect(screen.getByText(word)).toHaveClass('wrap-anywhere')
  })
})
