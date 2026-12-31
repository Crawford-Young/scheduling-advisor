import { render, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { FriendsList } from './friends-list'
import { removeFriend } from '@/server/actions/friends'

const refreshMock = vi.fn()

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))

vi.mock('@/server/actions/friends', () => ({
  removeFriend: vi.fn(),
}))

const ERROR_MESSAGE = 'Something went wrong. Try again.'
const NO_MATCHES = 'No matches.'

function makeFriend(overrides: Record<string, unknown> = {}) {
  return {
    friendshipId: 'friendship-1',
    userId: 'user-1',
    username: 'ada',
    name: 'Ada Lovelace',
    image: null,
    ...overrides,
  }
}

describe('FriendsList', () => {
  beforeEach(() => {
    refreshMock.mockClear()
    vi.mocked(removeFriend).mockReset()
  })

  it('renders the "No friends yet." empty state when friends is empty and not filtered', () => {
    render(<FriendsList friends={[]} isFiltered={false} />)
    expect(screen.getByText('No friends yet.')).toBeInTheDocument()
    expect(screen.getByText('Find people via search.')).toBeInTheDocument()
  })

  it('renders the "No matches." empty state when friends is empty and filtered', () => {
    render(<FriendsList friends={[]} isFiltered={true} />)
    expect(screen.getByText(NO_MATCHES)).toBeInTheDocument()
  })

  it('renders a friend row with the friend name', () => {
    render(<FriendsList friends={[makeFriend()]} isFiltered={false} />)
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument()
  })

  it('renders rows inside a divide-y container', () => {
    const { container } = render(<FriendsList friends={[makeFriend()]} isFiltered={false} />)
    expect(container.querySelector('.divide-y')).not.toBeNull()
  })

  it('renders a ⋯ options trigger labelled for the friend, with no always-visible Remove button', () => {
    render(<FriendsList friends={[makeFriend()]} isFiltered={false} />)
    expect(screen.getByRole('button', { name: 'Options for Ada Lovelace' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove friend' })).not.toBeInTheDocument()
  })

  it('gives the ⋯ trigger a 44px phone target', () => {
    render(<FriendsList friends={[makeFriend()]} isFiltered={false} />)
    const trigger = screen.getByRole('button', { name: 'Options for Ada Lovelace' })
    expect(trigger).toHaveClass('size-11')
    expect(trigger).not.toHaveClass('h-10')
  })

  it('removes a friend via the ⋯ menu and refreshes on success', async () => {
    const user = userEvent.setup()
    vi.mocked(removeFriend).mockResolvedValue({ data: { success: true } })
    render(<FriendsList friends={[makeFriend()]} isFiltered={false} />)

    // happy-dom + Radix dismissable-layer trap: a same-tick click() fired in
    // the same synchronous burst that mounts the dropdown's portal gets
    // consumed as an outside interaction and the menu closes instead of
    // opening. Two separately-awaited userEvent.click calls (as here, and as
    // friend-button.test.tsx already does) give the async boundary needed.
    await user.click(screen.getByRole('button', { name: 'Options for Ada Lovelace' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Remove friend' }))
    await user.click(await screen.findByRole('button', { name: 'Remove friend' }))

    await vi.waitFor(() => {
      expect(removeFriend).toHaveBeenCalledWith({ friendshipId: 'friendship-1' })
      expect(refreshMock).toHaveBeenCalled()
    })
  })

  it('shows an inline error when removing fails, without refreshing', async () => {
    const user = userEvent.setup()
    vi.mocked(removeFriend).mockResolvedValue({ error: 'boom' })
    render(<FriendsList friends={[makeFriend()]} isFiltered={false} />)

    await user.click(screen.getByRole('button', { name: 'Options for Ada Lovelace' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Remove friend' }))
    await user.click(await screen.findByRole('button', { name: 'Remove friend' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(ERROR_MESSAGE)
    expect(alert).toHaveClass('text-destructive-text', 'max-w-28', 'text-right')
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('has no axe violations with a row showing its error', async () => {
    const user = userEvent.setup()
    vi.mocked(removeFriend).mockResolvedValue({ error: 'boom' })
    render(
      <main>
        <FriendsList friends={[makeFriend()]} isFiltered={false} />
      </main>,
    )
    await user.click(screen.getByRole('button', { name: 'Options for Ada Lovelace' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Remove friend' }))
    await user.click(await screen.findByRole('button', { name: 'Remove friend' }))
    await screen.findByRole('alert')

    expect(await axe(document.body)).toHaveNoViolations()
  })

  it('holds the ⋯ trigger, keeping focus, while the action is pending', async () => {
    const user = userEvent.setup()
    let resolveAction: (value: Awaited<ReturnType<typeof removeFriend>>) => void = () => {}
    vi.mocked(removeFriend).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAction = resolve
        }),
    )
    render(<FriendsList friends={[makeFriend()]} isFiltered={false} />)
    const trigger = screen.getByRole('button', { name: 'Options for Ada Lovelace' })

    await user.click(trigger)
    await user.click(await screen.findByRole('menuitem', { name: 'Remove friend' }))
    await user.click(await screen.findByRole('button', { name: 'Remove friend' }))

    await vi.waitFor(() => expect(trigger).toHaveAttribute('aria-disabled', 'true'))
    await vi.waitFor(() => expect(trigger).toHaveFocus())
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    resolveAction({ data: { success: true } })

    await vi.waitFor(() => expect(trigger).not.toHaveAttribute('aria-disabled'))
  })
})

describe('FriendsList options tooltip', () => {
  it('says "Options" on keyboard focus and still opens the menu', async () => {
    const user = userEvent.setup()
    render(<FriendsList friends={[makeFriend()]} isFiltered={false} />)
    const trigger = screen.getByRole('button', { name: 'Options for Ada Lovelace' })

    act(() => trigger.focus())
    expect(screen.getByRole('tooltip').textContent).toBe('Options')
    await user.keyboard('{Enter}')

    expect(await screen.findByRole('menu')).toBeInTheDocument()
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
  })
})

const THREE = [
  makeFriend({ friendshipId: 'f-1', userId: 'u-1', username: 'ada', name: 'Ada' }),
  makeFriend({ friendshipId: 'f-2', userId: 'u-2', username: 'bo', name: 'Bo' }),
  makeFriend({ friendshipId: 'f-3', userId: 'u-3', username: 'cy', name: 'Cy' }),
]

async function askToRemove(user: ReturnType<typeof userEvent.setup>, name: string): Promise<void> {
  await user.click(screen.getByRole('button', { name: `Options for ${name}` }))
  await user.click(await screen.findByRole('menuitem', { name: 'Remove friend' }))
  await screen.findByRole('alertdialog', { name: `Remove ${name} from your friends?` })
}

describe('FriendsList removal', () => {
  beforeEach(() => {
    vi.mocked(removeFriend)
      .mockReset()
      .mockResolvedValue({ data: { success: true } })
  })

  const list = (friends: typeof THREE, onEmptied?: () => void): React.JSX.Element => (
    <FriendsList friends={friends} isFiltered={false} onEmptied={onEmptied} />
  )

  it('asks first, and Cancel hands focus back without removing', async () => {
    const user = userEvent.setup()
    render(list(THREE))

    await askToRemove(user, 'Bo')
    expect(removeFriend).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: 'Options for Bo' })).toHaveFocus(),
    )
    expect(removeFriend).not.toHaveBeenCalled()
  })

  it.each([
    { gone: 'Bo', index: 1, left: [THREE[0]!, THREE[2]!], next: 'Cy' },
    { gone: 'Cy', index: 2, left: [THREE[0]!, THREE[1]!], next: 'Bo' },
  ])('removing $gone says so and focuses $next', async ({ gone, left, next }) => {
    const user = userEvent.setup()
    const { rerender } = render(list(THREE))
    expect(screen.getByRole('status')).toBeEmptyDOMElement()

    await askToRemove(user, gone)
    await user.click(screen.getByRole('button', { name: 'Remove friend' }))
    await vi.waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(`Removed ${gone} from your friends.`),
    )
    rerender(list(left))

    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: `Options for ${next}` })).toHaveFocus(),
    )
  })

  it('says it changed, and focuses the next friend, when the friendship is already gone', async () => {
    vi.mocked(removeFriend).mockResolvedValue({ error: 'Friendship not found' })
    const user = userEvent.setup()
    const { rerender } = render(list(THREE))

    await askToRemove(user, 'Bo')
    await user.click(screen.getByRole('button', { name: 'Remove friend' }))
    await vi.waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('This changed since the page loaded.'),
    )
    rerender(list([THREE[0]!, THREE[2]!]))

    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: 'Options for Cy' })).toHaveFocus(),
    )
    expect(screen.getByRole('status')).not.toHaveTextContent('Removed')
  })

  it('leaves focus where the person has since moved it', async () => {
    const user = userEvent.setup()
    const { rerender } = render(list(THREE))

    await askToRemove(user, 'Bo')
    await user.click(screen.getByRole('button', { name: 'Remove friend' }))
    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Removed Bo'))
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    act(() => screen.getByRole('button', { name: 'Options for Ada' }).focus())
    rerender(list([THREE[0]!, THREE[2]!]))

    expect(screen.getByRole('button', { name: 'Options for Ada' })).toHaveFocus()
  })

  it('hands off when the only friend is removed', async () => {
    const user = userEvent.setup()
    const onEmptied = vi.fn()
    const { rerender } = render(list([THREE[0]!], onEmptied))

    await askToRemove(user, 'Ada')
    await user.click(screen.getByRole('button', { name: 'Remove friend' }))
    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Removed Ada'))
    rerender(list([], onEmptied))

    await vi.waitFor(() => expect(onEmptied).toHaveBeenCalled())
  })

  it('focuses the next row when an unanswered removal took the row, saying nothing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
    const user = userEvent.setup()
    vi.mocked(removeFriend).mockRejectedValue(new TypeError('Failed to fetch'))
    const { rerender } = render(list(THREE))
    await askToRemove(user, 'Bo')
    await user.click(screen.getByRole('button', { name: 'Remove friend' }))
    const trigger = screen.getByRole('button', { name: 'Options for Bo', hidden: true })
    await vi.waitFor(() => expect(trigger).not.toHaveAttribute('aria-disabled', 'true'))
    await vi.waitFor(() => expect(trigger).toHaveFocus())

    rerender(list([THREE[0]!, THREE[2]!]))

    expect(screen.getByRole('button', { name: 'Options for Cy' })).toHaveFocus()
    expect(screen.getByRole('status')).toHaveTextContent(/^$/)
    vi.unstubAllGlobals()
  })

  it('clears what the last removal said on the next one', async () => {
    const user = userEvent.setup()
    let settle: () => void = () => undefined
    vi.mocked(removeFriend)
      .mockResolvedValueOnce({ data: {} as never })
      .mockReturnValueOnce(
        new Promise((resolve) => (settle = () => resolve({ data: {} as never }))),
      )
    const { rerender } = render(list(THREE))
    await askToRemove(user, 'Bo')
    await user.click(screen.getByRole('button', { name: 'Remove friend' }))
    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Removed Bo'))
    rerender(list([THREE[0]!, THREE[2]!]))

    await askToRemove(user, 'Ada')
    await user.click(screen.getByRole('button', { name: 'Remove friend' }))

    expect(screen.getByRole('status', { hidden: true })).toHaveTextContent(/^$/)
    await act(async () => settle())
  })
})
