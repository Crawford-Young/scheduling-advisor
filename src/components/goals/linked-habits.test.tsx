import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_LINKS_PER_GOAL } from '@/lib/schemas/goals'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { LinkedHabits, type LinkedHabitsProps } from './linked-habits'

const refreshMock = vi.hoisted(() => vi.fn())
const linkMock = vi.hoisted(() => vi.fn())
const unlinkMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastErrorMock },
}))

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/server/actions/goal-links', () => ({
  linkSeries: (input: unknown) => linkMock(input),
  unlinkSeries: (input: unknown) => unlinkMock(input),
}))

const GOAL_ID = '11111111-1111-4111-8111-111111111111'
const RUN = '22222222-2222-4222-8222-222222222222'
const SWIM = '33333333-3333-4333-8333-333333333333'
const YOGA = '44444444-4444-4444-8444-444444444444'
const DISTANCE = '55555555-5555-4555-8555-555555555555'
const WEIGHT = '66666666-6666-4666-8666-666666666666'
const OTHER_MEASURE = '77777777-7777-4777-8777-777777777777'

function props(overrides: Partial<LinkedHabitsProps> = {}): LinkedHabitsProps {
  return {
    goalId: GOAL_ID,
    archived: false,
    links: [
      { seriesId: RUN, title: 'Run', promptMeasureId: DISTANCE, promptMeasureName: 'Distance' },
    ],
    measures: [
      { id: DISTANCE, name: 'Distance' },
      { id: WEIGHT, name: 'Weight' },
    ],
    linkable: [
      { id: RUN, title: 'Run' },
      { id: SWIM, title: 'Swim' },
      { id: YOGA, title: 'Yoga' },
    ],
    ...overrides,
  }
}

function section(): HTMLElement {
  return screen.getByRole('region', { name: 'Linked habits' })
}

beforeEach(() => {
  refreshMock.mockReset()
  linkMock.mockReset().mockResolvedValue({ data: {} })
  unlinkMock.mockReset().mockResolvedValue({ data: {} })
})

describe('LinkedHabits — the list', () => {
  it('lists each linked habit by title with the measure its check-in asks for', () => {
    render(<LinkedHabits {...props()} />)
    const items = within(section()).getAllByRole('listitem')
    expect(items).toHaveLength(1)
    expect(items[0]).toHaveTextContent('Run')
    expect(items[0]).toHaveTextContent('asks for: Distance')
  })

  it('says nothing about a prompt when the link has none', () => {
    render(
      <LinkedHabits
        {...props({
          links: [{ seriesId: RUN, title: 'Run', promptMeasureId: null, promptMeasureName: null }],
        })}
      />,
    )
    expect(section()).not.toHaveTextContent('asks for')
    expect(screen.getByRole('combobox', { name: 'Check-in measure for Run' })).toHaveValue('')
  })

  describe('a prompt measure no longer among the goal’s targets (#249)', () => {
    const STALE = {
      seriesId: SWIM,
      title: 'Swim',
      promptMeasureId: OTHER_MEASURE,
      promptMeasureName: 'Laps',
    }

    it('still names it, says it is off this goal, and selects it in the row', () => {
      render(<LinkedHabits {...props({ links: [STALE] })} />)
      const [item] = within(section()).getAllByRole('listitem')
      expect(item).toHaveTextContent('asks for: Laps (not a target of this goal)')
      const select = screen.getByRole('combobox', { name: 'Check-in measure for Swim' })
      expect(select).toHaveValue(OTHER_MEASURE)
      expect(
        within(select)
          .getAllByRole('option')
          .map((o) => o.textContent),
      ).toEqual(['None', 'Distance', 'Weight', 'Laps (not a target)'])
    })

    it('is cleared with "None", sending no prompt measure', async () => {
      const user = userEvent.setup()
      render(<LinkedHabits {...props({ links: [STALE] })} />)
      await user.selectOptions(
        screen.getByRole('combobox', { name: 'Check-in measure for Swim' }),
        'None',
      )
      expect(linkMock).toHaveBeenCalledWith({ goalId: GOAL_ID, seriesId: SWIM })
      await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    })

    it('is not offered in the link form', () => {
      render(<LinkedHabits {...props({ links: [STALE] })} />)
      const measure = screen.getByRole('combobox', { name: 'Check-in measure (optional)' })
      expect(within(measure).queryByRole('option', { name: /Laps/ })).toBeNull()
    })
  })

  it('says so when no habit is linked yet', () => {
    render(<LinkedHabits {...props({ links: [] })} />)
    expect(section()).toHaveTextContent('No habits linked yet.')
    expect(screen.getByText('No habits linked yet.').previousElementSibling?.tagName).toBe('svg')
    expect(within(section()).queryByRole('list')).toBeNull()
  })

  it('unlinks a habit with its own 44px button, then refreshes', async () => {
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    const button = screen.getByRole('button', { name: 'Unlink Run' })
    expect(button).toHaveClass('min-h-11')
    await user.click(button)
    expect(unlinkMock).toHaveBeenCalledWith({ goalId: GOAL_ID, seriesId: RUN })
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
  })

  it('hands focus to the section heading once a habit is unlinked', async () => {
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    await user.click(screen.getByRole('button', { name: 'Unlink Run' }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Linked habits' })).toHaveFocus(),
    )
  })

  it('shows only the reload notice for an unlink from an older build (cybond-specs#49)', async () => {
    unlinkMock.mockRejectedValueOnce(new UnrecognizedActionError('Server Action not found'))
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    await user.click(screen.getByRole('button', { name: 'Unlink Run' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('shows a thrown unlink or re-link as a failure, not a crash', async () => {
    unlinkMock.mockRejectedValueOnce(new Error('offline'))
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    await user.click(screen.getByRole('button', { name: 'Unlink Run' }))
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Could not unlink the habit. Try again.'),
    )
    linkMock.mockRejectedValueOnce(new Error('offline'))
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Check-in measure for Run' }),
      WEIGHT,
    )
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Could not link the habit. Try again.'),
    )
    expect(refreshMock).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Linked habits' })).not.toHaveFocus()
  })

  it('shows a refused unlink in the alert and does not refresh', async () => {
    unlinkMock.mockResolvedValue({ error: 'Link not found' })
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    await user.click(screen.getByRole('button', { name: 'Unlink Run' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Link not found'))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it("changes a link's check-in measure by re-linking with the new one", async () => {
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    const select = screen.getByRole('combobox', { name: 'Check-in measure for Run' })
    expect(select).toHaveValue(DISTANCE)
    await user.selectOptions(select, WEIGHT)
    expect(linkMock).toHaveBeenCalledWith({
      goalId: GOAL_ID,
      seriesId: RUN,
      promptMeasureId: WEIGHT,
    })
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
  })

  it('clears the check-in measure with "None", sending no prompt measure', async () => {
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Check-in measure for Run' }),
      'None',
    )
    expect(linkMock).toHaveBeenCalledWith({ goalId: GOAL_ID, seriesId: RUN })
  })
})

describe('LinkedHabits — linking', () => {
  it('offers only the habits not yet linked', () => {
    render(<LinkedHabits {...props()} />)
    const habit = screen.getByRole('combobox', { name: 'Habit' })
    const options = within(habit)
      .getAllByRole('option')
      .map((o) => o.textContent)
    expect(options).toEqual(['Choose a habit', 'Swim', 'Yoga'])
  })

  it("offers the goal's measures as the optional check-in measure", () => {
    render(<LinkedHabits {...props()} />)
    const measure = screen.getByRole('combobox', { name: 'Check-in measure (optional)' })
    expect(
      within(measure)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['None', 'Distance', 'Weight'])
  })

  it('links the chosen habit with its check-in measure, then refreshes and resets', async () => {
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    await user.selectOptions(screen.getByRole('combobox', { name: 'Habit' }), SWIM)
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Check-in measure (optional)' }),
      DISTANCE,
    )
    await user.click(screen.getByRole('button', { name: 'Link habit' }))
    expect(linkMock).toHaveBeenCalledWith({
      goalId: GOAL_ID,
      seriesId: SWIM,
      promptMeasureId: DISTANCE,
    })
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(screen.getByRole('combobox', { name: 'Habit' })).toHaveValue('')
    expect(screen.getByRole('combobox', { name: 'Check-in measure (optional)' })).toHaveValue('')
  })

  it('links with no check-in measure when None is kept', async () => {
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    await user.selectOptions(screen.getByRole('combobox', { name: 'Habit' }), YOGA)
    await user.click(screen.getByRole('button', { name: 'Link habit' }))
    expect(linkMock).toHaveBeenCalledWith({ goalId: GOAL_ID, seriesId: YOGA })
  })

  it('gives every link form control a 44px target', () => {
    render(<LinkedHabits {...props()} />)
    for (const name of ['Habit', 'Check-in measure (optional)', 'Check-in measure for Run']) {
      const select = screen.getByRole('combobox', { name })
      expect(select).toHaveClass('h-11')
      expect(select).not.toHaveClass('h-10')
    }
    expect(screen.getByRole('button', { name: 'Link habit' })).toHaveClass('min-h-11')
  })

  it('shows a thrown link as a failure and keeps the choice', async () => {
    linkMock.mockRejectedValueOnce(new Error('offline'))
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    await user.selectOptions(screen.getByRole('combobox', { name: 'Habit' }), SWIM)
    await user.click(screen.getByRole('button', { name: 'Link habit' }))
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Could not link the habit. Try again.'),
    )
    expect(screen.getByRole('combobox', { name: 'Habit' })).toHaveValue(SWIM)
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('asks for a habit before linking, without calling the server', async () => {
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    await user.click(screen.getByRole('button', { name: 'Link habit' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a habit to link.')
    expect(linkMock).not.toHaveBeenCalled()
  })

  it('shows a refused link in the alert, flattened Zod errors included', async () => {
    linkMock.mockResolvedValue({ error: { formErrors: [], fieldErrors: {} } })
    const user = userEvent.setup()
    render(<LinkedHabits {...props()} />)
    await user.selectOptions(screen.getByRole('combobox', { name: 'Habit' }), SWIM)
    await user.click(screen.getByRole('button', { name: 'Link habit' }))
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Could not link the habit. Try again.'),
    )
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('says when every habit is already linked, with no form', () => {
    render(<LinkedHabits {...props({ linkable: [{ id: RUN, title: 'Run' }] })} />)
    expect(section()).toHaveTextContent('Every habit you have is linked.')
    expect(screen.queryByRole('form', { name: 'Link a habit' })).toBeNull()
  })

  it('says only that none is linked once no habit is left', () => {
    render(<LinkedHabits {...props({ links: [], linkable: [] })} />)
    expect(section()).toHaveTextContent('No habits linked yet.')
    expect(section()).not.toHaveTextContent('Every habit you have is linked.')
    expect(screen.queryByRole('form', { name: 'Link a habit' })).toBeNull()
  })

  it(`hides the form at ${MAX_LINKS_PER_GOAL} links, with a message`, () => {
    const links = Array.from({ length: MAX_LINKS_PER_GOAL }, (_, i) => ({
      seriesId: `${i}`,
      title: `Habit ${i}`,
      promptMeasureId: null,
      promptMeasureName: null,
    }))
    render(<LinkedHabits {...props({ links })} />)
    expect(screen.queryByRole('form', { name: 'Link a habit' })).toBeNull()
    expect(section()).toHaveTextContent(
      `A goal can have ${MAX_LINKS_PER_GOAL} linked habits. Unlink one to add another.`,
    )
  })

  it('hides the form and the measure selects on an archived goal, keeping Unlink', () => {
    render(<LinkedHabits {...props({ archived: true })} />)
    expect(screen.queryByRole('form', { name: 'Link a habit' })).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(section()).toHaveTextContent('Restore this goal to link habits.')
    expect(section()).toHaveTextContent('asks for: Distance')
    expect(screen.getByRole('button', { name: 'Unlink Run' })).toBeInTheDocument()
  })

  it.each(['dark', 'light'])('has no axe violations (%s theme)', async (theme) => {
    document.documentElement.className = theme
    const { container } = render(
      <main>
        <LinkedHabits {...props()} />
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
