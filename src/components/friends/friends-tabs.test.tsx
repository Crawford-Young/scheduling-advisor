import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { FILTER_MIN_TOTAL, FriendsTabs } from './friends-tabs'
import type { FriendRequestEntry, FriendUser } from '@/server/queries/friends'

// The real StaggerReveal animates via element.animate, whose cancellation on
// unmount rejects unhandled under happy-dom; a plain div keeps the layout contract.
vi.mock('@/lib/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ui')>()
  return {
    ...actual,
    StaggerReveal: ({
      children,
      className,
    }: {
      readonly children: React.ReactNode
      readonly className?: string
    }) => <div className={className}>{children}</div>,
  }
})

vi.mock('./friends-list', () => ({
  FriendsList: ({
    friends,
    isFiltered,
    onEmptied,
  }: {
    friends: readonly FriendUser[]
    isFiltered: boolean
    onEmptied?: () => void
  }) => (
    <div data-testid="friends-list" data-count={friends.length} data-filtered={isFiltered}>
      <button type="button" onClick={onEmptied}>
        Empty the list
      </button>
    </div>
  ),
}))

vi.mock('./add-friend-dialog', () => ({
  SEARCH_PLACEHOLDER: 'Search by name or @username',
  AddFriendDialog: ({
    relations,
    onOpenChange,
    onCloseAutoFocus,
  }: {
    relations: ReadonlyMap<string, string>
    onOpenChange: (open: boolean) => void
    onCloseAutoFocus: (event: Event) => void
  }) => (
    <div
      data-testid="add-friend-dialog"
      data-relations={[...relations.entries()].map(([id, view]) => `${id}:${view}`).join(',')}
    >
      <button
        type="button"
        onClick={() => {
          onOpenChange(false)
          onCloseAutoFocus(new Event('close', { cancelable: true }))
        }}
      >
        Close dialog
      </button>
    </div>
  ),
}))

vi.mock('./request-lists', () => ({
  IncomingRequestsList: ({
    requests,
    isFiltered,
  }: {
    requests: readonly FriendRequestEntry[]
    isFiltered: boolean
  }) => <div data-testid="incoming-list" data-count={requests.length} data-filtered={isFiltered} />,
  OutgoingRequestsList: ({
    requests,
    isFiltered,
  }: {
    requests: readonly FriendRequestEntry[]
    isFiltered: boolean
  }) => <div data-testid="outgoing-list" data-count={requests.length} data-filtered={isFiltered} />,
}))

function makeUser(overrides: Partial<FriendUser> = {}): FriendUser {
  return {
    friendshipId: 'f-1',
    userId: 'u-1',
    username: 'ada',
    name: 'Ada Lovelace',
    image: null,
    ...overrides,
  }
}

function makeRequest(overrides: Partial<FriendRequestEntry> = {}): FriendRequestEntry {
  return {
    ...makeUser(overrides),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }
}

// Enough non-matching friends to cross the threshold where the filter appears.
const FILLERS: readonly FriendUser[] = Array.from({ length: 5 }, (_, i) =>
  makeUser({
    friendshipId: `fill-${i}`,
    userId: `u-fill-${i}`,
    name: `Zed Filler ${i}`,
    username: `fill${i}`,
  }),
)

function manyUsers(n: number): readonly FriendUser[] {
  return Array.from({ length: n }, (_, i) =>
    makeUser({ friendshipId: `m-${i}`, userId: `u-m-${i}`, username: `m${i}`, name: `M ${i}` }),
  )
}

describe('FriendsTabs', () => {
  it('puts the title and Add friend on one row, with the tabs directly below', () => {
    render(<FriendsTabs friends={[]} incoming={[]} outgoing={[]} />)

    const heading = screen.getByRole('heading', { name: 'Friends' })
    const addButton = screen.getByRole('button', { name: 'Add friend' })
    expect(heading.parentElement).toContainElement(addButton)
    expect(heading.parentElement).not.toContainElement(screen.getByRole('tablist'))
  })

  it('hides the filter for a short list and shows it once the total reaches six', () => {
    const { rerender } = render(
      <FriendsTabs friends={FILLERS.slice(0, 3)} incoming={[makeRequest()]} outgoing={[]} />,
    )
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()

    rerender(<FriendsTabs friends={FILLERS} incoming={[makeRequest()]} outgoing={[]} />)
    expect(screen.getByRole('searchbox', { name: 'Search friends' })).toBeInTheDocument()
  })

  it('keeps the page rhythm (space-y-6) on its root', () => {
    const { container } = render(<FriendsTabs friends={[]} incoming={[]} outgoing={[]} />)
    const root = container.firstElementChild
    expect(root).toHaveClass('space-y-6')
    expect(root).toContainElement(screen.getByRole('heading', { name: 'Friends' }))
    expect(root).toContainElement(screen.getByRole('tablist'))
  })

  it('gives Add friend and every tab trigger a 44px phone target', () => {
    render(<FriendsTabs friends={[]} incoming={[]} outgoing={[]} />)
    expect(screen.getByRole('button', { name: 'Add friend' })).toHaveClass('min-h-11')
    expect(screen.getByRole('tablist')).toHaveClass('min-h-11', 'h-auto')
    for (const tab of screen.getAllByRole('tab')) expect(tab).toHaveClass('min-h-11')
  })

  it.each([
    [FILTER_MIN_TOTAL - 1, false],
    [FILTER_MIN_TOTAL, true],
  ])('with a total of %i the filter visibility is %s', (total, visible) => {
    render(<FriendsTabs friends={manyUsers(total)} incoming={[]} outgoing={[]} />)
    expect(!!screen.queryByRole('searchbox')).toBe(visible)
  })

  it('gives the filter input a 44px phone target', () => {
    render(<FriendsTabs friends={FILLERS} incoming={[makeRequest()]} outgoing={[]} />)
    expect(screen.getByRole('searchbox', { name: 'Search friends' })).toHaveClass('min-h-11')
  })

  it('does not resurrect a dismissed query when the total climbs back to the threshold', async () => {
    const user = userEvent.setup()
    const six = <FriendsTabs friends={FILLERS} incoming={[makeRequest()]} outgoing={[]} />
    const five = <FriendsTabs friends={FILLERS} incoming={[]} outgoing={[]} />
    const { rerender } = render(six)
    await user.type(screen.getByRole('searchbox', { name: 'Search friends' }), 'zzz-no-match')

    rerender(five)
    rerender(six)

    expect(screen.getByRole('searchbox', { name: 'Search friends' })).toHaveValue('')
    expect(screen.getByTestId('friends-list')).toHaveAttribute('data-count', '5')
    expect(screen.getByTestId('friends-list')).toHaveAttribute('data-filtered', 'false')
  })

  it('drops an active query when the total falls below the threshold', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <FriendsTabs friends={FILLERS} incoming={[makeRequest()]} outgoing={[]} />,
    )
    await user.type(screen.getByRole('searchbox', { name: 'Search friends' }), 'zzz-no-match')
    expect(screen.getByTestId('friends-list')).toHaveAttribute('data-count', '0')

    rerender(<FriendsTabs friends={FILLERS.slice(0, 2)} incoming={[]} outgoing={[makeRequest()]} />)

    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(screen.getByTestId('friends-list')).toHaveAttribute('data-count', '2')
    expect(screen.getByTestId('friends-list')).toHaveAttribute('data-filtered', 'false')
    await user.click(screen.getByRole('tab', { name: 'Sent 1' }))
    expect(await screen.findByTestId('outgoing-list')).toHaveAttribute('data-count', '1')
  })

  it('defaults to the Friends tab', () => {
    render(<FriendsTabs friends={[makeUser()]} incoming={[]} outgoing={[]} />)
    expect(screen.getByTestId('friends-list')).toBeInTheDocument()
    expect(screen.queryByTestId('incoming-list')).not.toBeInTheDocument()
  })

  it('shows total counts on every tab trigger', () => {
    render(
      <FriendsTabs
        friends={[makeUser({ friendshipId: 'f-1' }), makeUser({ friendshipId: 'f-2' })]}
        incoming={[makeRequest({ friendshipId: 'r-1' })]}
        outgoing={[]}
      />,
    )
    expect(screen.getByRole('tab', { name: 'Friends 2' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Requests 1' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Sent 0' })).toBeInTheDocument()
  })

  it('switches panels when a different tab is clicked', async () => {
    const user = userEvent.setup()
    render(
      <FriendsTabs
        friends={[makeUser()]}
        incoming={[makeRequest()]}
        outgoing={[makeRequest({ friendshipId: 'r-2' })]}
      />,
    )

    await user.click(screen.getByRole('tab', { name: 'Requests 1' }))
    expect(await screen.findByTestId('incoming-list')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Sent 1' }))
    expect(await screen.findByTestId('outgoing-list')).toBeInTheDocument()
  })

  it('keeps tab counts as totals even while a search query filters the visible list', async () => {
    const user = userEvent.setup()
    render(
      <FriendsTabs
        friends={[
          makeUser({ friendshipId: 'f-1', name: 'Ada Lovelace', username: 'ada' }),
          makeUser({ friendshipId: 'f-2', name: 'Bob Marley', username: 'bob' }),
          ...FILLERS,
        ]}
        incoming={[]}
        outgoing={[]}
      />,
    )

    await user.type(screen.getByRole('searchbox', { name: 'Search friends' }), 'ada')

    expect(screen.getByTestId('friends-list')).toHaveAttribute('data-count', '1')
    expect(screen.getByRole('tab', { name: 'Friends 7' })).toBeInTheDocument()
  })

  it('matches on username as well as name', async () => {
    const user = userEvent.setup()
    render(
      <FriendsTabs
        friends={[makeUser({ name: null, username: 'carol' }), ...FILLERS]}
        incoming={[]}
        outgoing={[]}
      />,
    )

    await user.type(screen.getByRole('searchbox', { name: 'Search friends' }), 'carol')

    expect(screen.getByTestId('friends-list')).toHaveAttribute('data-count', '1')
  })

  it('matches on name for a user with no username', async () => {
    const user = userEvent.setup()
    render(
      <FriendsTabs
        friends={[makeUser({ name: 'Dana Scully', username: null }), ...FILLERS]}
        incoming={[]}
        outgoing={[]}
      />,
    )

    await user.type(screen.getByRole('searchbox', { name: 'Search friends' }), 'dana')

    expect(screen.getByTestId('friends-list')).toHaveAttribute('data-count', '1')
  })

  it('filters the requests panels with the same query', async () => {
    const user = userEvent.setup()
    render(
      <FriendsTabs
        friends={FILLERS}
        incoming={[makeRequest({ friendshipId: 'r-1', name: 'Ada Lovelace', username: 'ada' })]}
        outgoing={[makeRequest({ friendshipId: 'r-2', name: 'Bob Marley', username: 'bob' })]}
      />,
    )

    await user.type(screen.getByRole('searchbox', { name: 'Search friends' }), 'bob')
    await user.click(screen.getByRole('tab', { name: 'Requests 1' }))
    expect(await screen.findByTestId('incoming-list')).toHaveAttribute('data-count', '0')

    await user.click(screen.getByRole('tab', { name: 'Sent 1' }))
    expect(await screen.findByTestId('outgoing-list')).toHaveAttribute('data-count', '1')
  })

  it('renders an Add friend button and mounts the dialog only after it is clicked', async () => {
    const user = userEvent.setup()
    render(<FriendsTabs friends={[]} incoming={[]} outgoing={[]} />)

    expect(screen.queryByTestId('add-friend-dialog')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Add friend' }))
    expect(screen.getByTestId('add-friend-dialog')).toBeInTheDocument()
  })

  it('unmounts the dialog on close so a reopen starts fresh', async () => {
    const user = userEvent.setup()
    render(<FriendsTabs friends={[]} incoming={[]} outgoing={[]} />)

    await user.click(screen.getByRole('button', { name: 'Add friend' }))
    await user.click(screen.getByRole('button', { name: 'Close dialog' }))

    expect(screen.queryByTestId('add-friend-dialog')).not.toBeInTheDocument()
  })

  it('passes the derived relation map to the dialog', async () => {
    const user = userEvent.setup()
    render(
      <FriendsTabs
        friends={[makeUser({ friendshipId: 'f-1', userId: 'u-friend' })]}
        incoming={[makeRequest({ friendshipId: 'r-1', userId: 'u-in' })]}
        outgoing={[makeRequest({ friendshipId: 'r-2', userId: 'u-out' })]}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Add friend' }))

    expect(screen.getByTestId('add-friend-dialog')).toHaveAttribute(
      'data-relations',
      'u-friend:friends,u-in:incoming,u-out:outgoing',
    )
  })

  it('treats an empty or whitespace-only query as unfiltered', async () => {
    const user = userEvent.setup()
    render(
      <FriendsTabs
        friends={[makeUser({ friendshipId: 'f-1' }), ...FILLERS]}
        incoming={[]}
        outgoing={[]}
      />,
    )

    await user.type(screen.getByRole('searchbox', { name: 'Search friends' }), '   ')

    expect(screen.getByTestId('friends-list')).toHaveAttribute('data-filtered', 'false')
    expect(screen.getByTestId('friends-list')).toHaveAttribute('data-count', '6')
  })
})

describe('FriendsTabs when a list empties', () => {
  it('hands focus to "Add friend"', async () => {
    const user = userEvent.setup()
    render(<FriendsTabs friends={[]} incoming={[]} outgoing={[]} />)

    await user.click(screen.getByRole('button', { name: 'Empty the list' }))

    expect(screen.getByRole('button', { name: 'Add friend' })).toHaveFocus()
  })
})

describe('FriendsTabs when the Add friend dialog closes', () => {
  it('returns focus to "Add friend"', async () => {
    const user = userEvent.setup()
    render(<FriendsTabs friends={[]} incoming={[]} outgoing={[]} />)
    await user.click(screen.getByRole('button', { name: 'Add friend' }))

    await user.click(screen.getByRole('button', { name: 'Close dialog' }))

    expect(screen.getByRole('button', { name: 'Add friend' })).toHaveFocus()
  })
})
