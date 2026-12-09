import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GoalSharing } from './goal-sharing'

const setGoalShareLevel = vi.fn()

vi.mock('@/server/actions/goals', () => ({
  setGoalShareLevel: (...args: unknown[]) => setGoalShareLevel(...args),
}))

const GOAL_ID = '11111111-1111-4111-8111-111111111111'
const CONTROL = 'Friends see'
const HELP =
  "Progress shows your friends this goal's title, status, progress % and target date, nothing else."

async function choose(user: ReturnType<typeof userEvent.setup>, option: string): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: CONTROL }))
  const listbox = await screen.findByRole('listbox')
  await user.click(within(listbox).getByText(option))
}

beforeEach(() => {
  setGoalShareLevel.mockReset().mockResolvedValue({ data: {} })
})

describe('GoalSharing', () => {
  it('reads Private by default, described by the one line naming the four shared fields', () => {
    render(<GoalSharing goalId={GOAL_ID} shareLevel="private" />)
    expect(screen.getByRole('heading', { name: 'Sharing' })).toBeInTheDocument()
    const control = screen.getByRole('combobox', { name: CONTROL })
    expect(control).toHaveTextContent('Private')
    expect(control).toHaveAccessibleDescription(HELP)
  })

  it('reads Progress for a goal shared as progress', () => {
    render(<GoalSharing goalId={GOAL_ID} shareLevel="progress" />)
    expect(screen.getByRole('combobox', { name: CONTROL })).toHaveTextContent('Progress')
  })

  it('reads Private for the values level, which v1 never shares', () => {
    render(<GoalSharing goalId={GOAL_ID} shareLevel="values" />)
    expect(screen.getByRole('combobox', { name: CONTROL })).toHaveTextContent('Private')
  })

  it('offers Private and Progress only', async () => {
    const user = userEvent.setup()
    render(<GoalSharing goalId={GOAL_ID} shareLevel="private" />)
    await user.click(screen.getByRole('combobox', { name: CONTROL }))
    const options = within(await screen.findByRole('listbox')).getAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual(['Private', 'Progress'])
  })

  it('saves the new level at once with the goal id only', async () => {
    const user = userEvent.setup()
    render(<GoalSharing goalId={GOAL_ID} shareLevel="private" />)
    await choose(user, 'Progress')
    expect(setGoalShareLevel).toHaveBeenCalledWith({ id: GOAL_ID, shareLevel: 'progress' })
    expect(screen.getByRole('combobox', { name: CONTROL })).toHaveTextContent('Progress')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('puts the old level back and alerts when the save returns an error', async () => {
    const user = userEvent.setup()
    setGoalShareLevel.mockResolvedValueOnce({ error: 'Goal not found' })
    render(<GoalSharing goalId={GOAL_ID} shareLevel="progress" />)
    await choose(user, 'Private')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save. Try again.')
    expect(screen.getByRole('combobox', { name: CONTROL })).toHaveTextContent('Progress')
  })

  it('puts the old level back and alerts when the save throws', async () => {
    const user = userEvent.setup()
    setGoalShareLevel.mockRejectedValueOnce(new Error('network'))
    render(<GoalSharing goalId={GOAL_ID} shareLevel="private" />)
    await choose(user, 'Progress')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save. Try again.')
    expect(screen.getByRole('combobox', { name: CONTROL })).toHaveTextContent('Private')
  })

  it('clears the alert once a later save succeeds', async () => {
    const user = userEvent.setup()
    setGoalShareLevel.mockResolvedValueOnce({ error: 'x' })
    render(<GoalSharing goalId={GOAL_ID} shareLevel="private" />)
    await choose(user, 'Progress')
    await screen.findByRole('alert')
    await choose(user, 'Progress')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('makes the trigger 44px tall', () => {
    render(<GoalSharing goalId={GOAL_ID} shareLevel="private" />)
    expect(screen.getByRole('combobox', { name: CONTROL }).className.split(/\s+/)).toContain('h-11')
  })

  it.each(['light', 'dark'])('passes axe in the %s theme', async (theme) => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    render(
      <main>
        <GoalSharing goalId={GOAL_ID} shareLevel="progress" />
      </main>,
    )
    expect(await axe(document.body)).toHaveNoViolations()
    document.documentElement.classList.remove('dark')
  })
})
