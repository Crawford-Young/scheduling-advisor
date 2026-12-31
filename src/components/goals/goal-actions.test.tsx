import Link from 'next/link'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE, UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { DeletedGoalNotice } from './deleted-goal'
import { GoalActions } from './goal-actions'

const refreshMock = vi.hoisted(() => vi.fn())
const pushMock = vi.hoisted(() => vi.fn())
const archiveMock = vi.hoisted(() => vi.fn())
const deleteMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

const catchUpMock = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/use-refresh-when-reachable', () => ({
  useRefreshWhenReachable: (refresh: () => void) => () => {
    catchUpMock()
    refresh()
  },
}))

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock, push: pushMock }),
}))
vi.mock('@/server/actions/goals', () => ({
  archiveGoal: (input: unknown) => archiveMock(input),
  deleteGoal: (input: unknown) => deleteMock(input),
}))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: (message: string) => toastErrorMock(message) },
}))

const GOAL_ID = '11111111-1111-4111-8111-111111111111'

beforeEach(() => {
  refreshMock.mockReset()
  pushMock.mockReset()
  archiveMock.mockReset()
  deleteMock.mockReset()
  toastErrorMock.mockReset()
})

async function confirm(trigger: string, title: string, action: string): Promise<HTMLElement> {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: trigger }))
  const dialog = await screen.findByRole('alertdialog', { name: title })
  expect(dialog).toHaveClass(...DIALOG_GUTTER_CLASS.split(' '))
  await user.click(within(dialog).getByRole('button', { name: action }))
  return dialog
}

describe('GoalActions', () => {
  it('links an active goal to its edit page', () => {
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived={false} />)
    expect(screen.getByRole('link', { name: 'Edit' })).toHaveAttribute(
      'href',
      `/goals/${GOAL_ID}/edit`,
    )
  })

  it('offers no edit link on an archived goal, which is restored first', () => {
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived />)
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument()
  })

  it('archives an active goal after confirming, then refreshes', async () => {
    archiveMock.mockResolvedValue({ data: { id: GOAL_ID, archived: true } })
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived={false} />)
    expect(screen.queryByRole('button', { name: 'Restore' })).not.toBeInTheDocument()
    await confirm('Archive', 'Archive “Run more”?', 'Archive')
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(archiveMock).toHaveBeenCalledWith({ id: GOAL_ID, archived: true })
  })

  it('restores an archived goal after confirming', async () => {
    archiveMock.mockResolvedValue({ data: { id: GOAL_ID, archived: false } })
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived />)
    expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument()
    await confirm('Restore', 'Restore “Run more”?', 'Restore')
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(archiveMock).toHaveBeenCalledWith({ id: GOAL_ID, archived: false })
  })

  it('shows the refusal when a restore is over the cap', async () => {
    archiveMock.mockResolvedValue({ error: 'You can have 30 active goals' })
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived />)
    await confirm('Restore', 'Restore “Run more”?', 'Restore')
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('You can have 30 active goals'))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('deletes after confirming, then returns to the goal list', async () => {
    deleteMock.mockResolvedValue({ data: { id: GOAL_ID } })
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived={false} />)
    const dialog = await confirm('Delete', 'Delete “Run more”?', 'Delete')
    expect(dialog).toHaveTextContent('Its measures and their entries stay')
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/goals'))
    expect(deleteMock).toHaveBeenCalledWith({ id: GOAL_ID })
  })

  it('returns to the goal list when the goal is already gone', async () => {
    deleteMock.mockResolvedValue({ error: 'Goal not found' })
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived={false} />)
    await confirm('Delete', 'Delete “Run more”?', 'Delete')
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/goals'))
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it.each([
    ['Archive', false],
    ['Restore', true],
  ])('refreshes when %s finds the goal gone', async (button, archived) => {
    archiveMock.mockResolvedValue({ error: 'Goal not found' })
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived={archived} />)
    await confirm(button, `${button} “Run more”?`, button)
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(toastErrorMock).not.toHaveBeenCalled()
    // Nothing was archived or restored, so nothing says it was.
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('stays on the page with a message when the delete fails', async () => {
    deleteMock.mockResolvedValue({ error: { formErrors: [], fieldErrors: {} } })
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived={false} />)
    await confirm('Delete', 'Delete “Run more”?', 'Delete')
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not delete the goal. Try again.'),
    )
    expect(pushMock).not.toHaveBeenCalled()
  })

  it.each([
    ['Archive', 'Archive “Run more”?', archiveMock],
    ['Delete', 'Delete “Run more”?', deleteMock],
  ])(
    'shows only the update notice when an older build tries to %s',
    async (button, title, mock) => {
      mock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
      render(<GoalActions goalId={GOAL_ID} title="Run more" archived={false} />)
      await confirm(button, title, button)
      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE))
      expect(toastErrorMock).toHaveBeenCalledOnce()
      await waitFor(() => expect(screen.getByRole('button', { name: button })).toBeEnabled())
      expect(refreshMock).not.toHaveBeenCalled()
      expect(pushMock).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['Archive', archiveMock, 1],
    ['Delete', deleteMock, 0],
  ])('keeps the page and says so when %s gets no answer', async (button, mock, catchUps) => {
    catchUpMock.mockReset()
    mock.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived={false} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: button }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: button }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(UNCONFIRMED_NOTICE))
    expect(toastErrorMock).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.getByRole('button', { name: button })).toBeEnabled())
    expect(catchUpMock).toHaveBeenCalledTimes(catchUps)
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('does nothing when the dialog is cancelled', async () => {
    const user = userEvent.setup()
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived={false} />)
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(deleteMock).not.toHaveBeenCalled()
    expect(archiveMock).not.toHaveBeenCalled()
  })

  it.each(['dark', 'light'])('has no axe violations (%s)', async (theme) => {
    document.documentElement.className = theme
    const { container } = render(<GoalActions goalId={GOAL_ID} title="Run more" archived={false} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('GoalActions: one long unbroken word', () => {
  const word = 'w'.repeat(80)

  it.each([
    [false, 'Archive', `Archive “${word}”?`],
    [true, 'Restore', `Restore “${word}”?`],
    [false, 'Delete', `Delete “${word}”?`],
  ])(
    'breaks it anywhere in the dialog title (archived %s, %s)',
    async (archived, trigger, name) => {
      const user = userEvent.setup()
      render(<GoalActions goalId={GOAL_ID} title={word} archived={archived} />)
      await user.click(screen.getByRole('button', { name: trigger }))
      expect(await screen.findByRole('heading', { name })).toHaveClass('wrap-anywhere')
    },
  )
})

describe('GoalActions focus and announcements', () => {
  it.each([
    ['Archive', false, archiveMock],
    ['Restore', true, archiveMock],
    ['Delete', false, deleteMock],
  ])(
    'keeps focus on %s while it saves and ignores a repeat press',
    async (name, archived, mock) => {
      let settle: (result: unknown) => void = () => undefined
      mock.mockReturnValue(new Promise((resolve) => (settle = resolve)))
      render(<GoalActions goalId={GOAL_ID} title="Run more" archived={archived} />)
      await confirm(name, `${name} “Run more”?`, name)
      const button = screen.getByRole('button', { name })
      await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'))
      await waitFor(() => expect(button).toHaveFocus())
      expect(button).toBeEnabled()

      await userEvent.setup().keyboard('{Enter}')

      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(mock).toHaveBeenCalledTimes(1)
      settle({ error: 'Goal not found' })
      await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'))
    },
  )

  it.each([
    ['Archive', false, 'Goal archived.'],
    ['Restore', true, 'Goal restored.'],
  ])('announces that %s worked', async (name, archived, message) => {
    archiveMock.mockResolvedValue({ data: { id: GOAL_ID } })
    render(<GoalActions goalId={GOAL_ID} title="Run more" archived={archived} />)
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    await confirm(name, `${name} “Run more”?`, name)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(message))
  })

  it('leaves a note for the goals page once a goal is deleted', async () => {
    deleteMock.mockResolvedValue({ data: { id: GOAL_ID } })
    const goalPage = render(<GoalActions goalId={GOAL_ID} title="Run more" archived={false} />)
    await confirm('Delete', 'Delete “Run more”?', 'Delete')
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/goals'))
    goalPage.unmount()

    render(
      <>
        <Link href="/goals/new" data-new-goal="">
          New goal
        </Link>
        <DeletedGoalNotice />
      </>,
    )

    expect(screen.getByRole('link', { name: 'New goal' })).toHaveFocus()
    await waitFor(() => expect(screen.getByText('Goal deleted.')).toHaveAttribute('role', 'status'))
  })
})
