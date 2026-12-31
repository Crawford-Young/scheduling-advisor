import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import { IncomingRequestsList, OutgoingRequestsList } from './request-lists'
import {
  acceptFriendRequest,
  declineFriendRequest,
  cancelFriendRequest,
} from '@/server/actions/friends'

const refreshMock = vi.fn()

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))

vi.mock('@/server/actions/friends', () => ({
  acceptFriendRequest: vi.fn(),
  declineFriendRequest: vi.fn(),
  cancelFriendRequest: vi.fn(),
}))

const ERROR_MESSAGE = 'Something went wrong. Try again.'
const NO_MATCHES = 'No matches.'

function makeRequest(overrides: Record<string, unknown> = {}) {
  return {
    friendshipId: 'friendship-1',
    userId: 'user-1',
    username: 'ada',
    name: 'Ada Lovelace',
    image: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }
}

describe('IncomingRequestsList', () => {
  beforeEach(() => {
    refreshMock.mockClear()
    vi.mocked(acceptFriendRequest).mockReset()
    vi.mocked(declineFriendRequest).mockReset()
  })

  it('renders the "No incoming requests." empty state when requests is empty and not filtered', () => {
    render(<IncomingRequestsList requests={[]} isFiltered={false} />)
    expect(screen.getByText('No incoming requests.')).toBeInTheDocument()
  })

  it('renders the "No matches." empty state when requests is empty and filtered', () => {
    render(<IncomingRequestsList requests={[]} isFiltered={true} />)
    expect(screen.getByText(NO_MATCHES)).toBeInTheDocument()
  })

  it('renders an incoming request row with the requester name', () => {
    render(<IncomingRequestsList requests={[makeRequest()]} isFiltered={false} />)
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument()
  })

  it('renders rows inside a divide-y container', () => {
    const { container } = render(
      <IncomingRequestsList requests={[makeRequest()]} isFiltered={false} />,
    )
    expect(container.querySelector('.divide-y')).not.toBeNull()
  })

  it('names the person on Accept and Decline', () => {
    render(<IncomingRequestsList requests={[makeRequest()]} isFiltered={false} />)
    expect(screen.getByRole('button', { name: /^Accept/ })).toHaveAccessibleName(
      /^Accept .+'s friend request$/,
    )
    expect(screen.getByRole('button', { name: /^Decline/ })).toHaveAccessibleName(
      /^Decline .+'s friend request$/,
    )
  })

  it('gives Accept and Decline 44px phone targets', () => {
    render(<IncomingRequestsList requests={[makeRequest()]} isFiltered={false} />)
    expect(screen.getByRole('button', { name: /^Accept/ })).toHaveClass('min-h-11')
    expect(screen.getByRole('button', { name: /^Decline/ })).toHaveClass('min-h-11')
  })

  it('accepts an incoming request and refreshes on success', async () => {
    const user = userEvent.setup()
    vi.mocked(acceptFriendRequest).mockResolvedValue({ data: {} as never })
    render(<IncomingRequestsList requests={[makeRequest()]} isFiltered={false} />)

    await user.click(screen.getByRole('button', { name: /^Accept/ }))

    await vi.waitFor(() => {
      expect(acceptFriendRequest).toHaveBeenCalledWith({ friendshipId: 'friendship-1' })
      expect(refreshMock).toHaveBeenCalled()
    })
  })

  it('declines an incoming request and refreshes on success', async () => {
    const user = userEvent.setup()
    vi.mocked(declineFriendRequest).mockResolvedValue({ data: { success: true } })
    render(<IncomingRequestsList requests={[makeRequest()]} isFiltered={false} />)

    await user.click(screen.getByRole('button', { name: /^Decline/ }))

    await vi.waitFor(() => {
      expect(declineFriendRequest).toHaveBeenCalledWith({ friendshipId: 'friendship-1' })
      expect(refreshMock).toHaveBeenCalled()
    })
  })

  it('shows an inline error when accepting fails, without refreshing', async () => {
    const user = userEvent.setup()
    vi.mocked(acceptFriendRequest).mockResolvedValue({ error: 'boom' })
    render(<IncomingRequestsList requests={[makeRequest()]} isFiltered={false} />)

    await user.click(screen.getByRole('button', { name: /^Accept/ }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(ERROR_MESSAGE)
    expect(alert).toHaveClass('text-destructive-text', 'max-w-28', 'text-right')
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('holds Accept and Decline, keeping focus, while the action is pending', async () => {
    const user = userEvent.setup()
    let resolveAction: (value: Awaited<ReturnType<typeof acceptFriendRequest>>) => void = () => {}
    vi.mocked(acceptFriendRequest).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAction = resolve
        }),
    )
    render(<IncomingRequestsList requests={[makeRequest()]} isFiltered={false} />)
    const acceptButton = screen.getByRole('button', { name: /^Accept/ })

    await user.click(acceptButton)

    await vi.waitFor(() => expect(acceptButton).toHaveAttribute('aria-disabled', 'true'))
    expect(screen.getByRole('button', { name: /^Decline/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(acceptButton).toHaveFocus()

    resolveAction({ data: {} as never })

    await vi.waitFor(() => expect(acceptButton).not.toHaveAttribute('aria-disabled'))
  })
})

describe('OutgoingRequestsList', () => {
  beforeEach(() => {
    refreshMock.mockClear()
    vi.mocked(cancelFriendRequest).mockReset()
  })

  it('renders the "No sent requests." empty state when requests is empty and not filtered', () => {
    render(<OutgoingRequestsList requests={[]} isFiltered={false} />)
    expect(screen.getByText('No sent requests.')).toBeInTheDocument()
  })

  it('renders the "No matches." empty state when requests is empty and filtered', () => {
    render(<OutgoingRequestsList requests={[]} isFiltered={true} />)
    expect(screen.getByText(NO_MATCHES)).toBeInTheDocument()
  })

  it('renders an outgoing request row with the addressee name', () => {
    render(
      <OutgoingRequestsList requests={[makeRequest({ name: 'Bob Marley' })]} isFiltered={false} />,
    )
    expect(screen.getByText('Bob Marley')).toBeInTheDocument()
  })

  it('renders rows inside a divide-y container', () => {
    const { container } = render(
      <OutgoingRequestsList requests={[makeRequest()]} isFiltered={false} />,
    )
    expect(container.querySelector('.divide-y')).not.toBeNull()
  })

  it('gives Cancel a 44px phone target', () => {
    render(<OutgoingRequestsList requests={[makeRequest()]} isFiltered={false} />)
    expect(screen.getByRole('button', { name: 'Cancel request' })).toHaveClass('min-h-11')
  })

  it('cancels an outgoing request and refreshes on success', async () => {
    const user = userEvent.setup()
    vi.mocked(cancelFriendRequest).mockResolvedValue({ data: { success: true } })
    render(<OutgoingRequestsList requests={[makeRequest()]} isFiltered={false} />)

    await user.click(screen.getByRole('button', { name: 'Cancel request' }))

    await vi.waitFor(() => {
      expect(cancelFriendRequest).toHaveBeenCalledWith({ friendshipId: 'friendship-1' })
      expect(refreshMock).toHaveBeenCalled()
    })
  })

  it('shows an inline error when cancelling fails, without refreshing', async () => {
    const user = userEvent.setup()
    vi.mocked(cancelFriendRequest).mockResolvedValue({ error: 'boom' })
    render(<OutgoingRequestsList requests={[makeRequest()]} isFiltered={false} />)

    await user.click(screen.getByRole('button', { name: 'Cancel request' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(ERROR_MESSAGE)
    expect(alert).toHaveClass('text-destructive-text', 'max-w-28', 'text-right')
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('holds "Cancel request", keeping focus, while the action is pending', async () => {
    const user = userEvent.setup()
    let resolveAction: (value: Awaited<ReturnType<typeof cancelFriendRequest>>) => void = () => {}
    vi.mocked(cancelFriendRequest).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAction = resolve
        }),
    )
    render(<OutgoingRequestsList requests={[makeRequest()]} isFiltered={false} />)
    const cancelButton = screen.getByRole('button', { name: 'Cancel request' })

    await user.click(cancelButton)

    await vi.waitFor(() => expect(cancelButton).toHaveAttribute('aria-disabled', 'true'))
    expect(cancelButton).toHaveFocus()

    resolveAction({ data: { success: true } })

    await vi.waitFor(() => expect(cancelButton).not.toHaveAttribute('aria-disabled'))
  })
})

const THREE = [
  makeRequest({ friendshipId: 'f-1', userId: 'u-1', username: 'ada', name: 'Ada' }),
  makeRequest({ friendshipId: 'f-2', userId: 'u-2', username: 'bo', name: 'Bo' }),
  makeRequest({ friendshipId: 'f-3', userId: 'u-3', username: 'cy', name: 'Cy' }),
]

describe('request rows that leave', () => {
  beforeEach(() => {
    vi.mocked(acceptFriendRequest)
      .mockReset()
      .mockResolvedValue({ data: {} as never })
    vi.mocked(declineFriendRequest)
      .mockReset()
      .mockResolvedValue({ data: { success: true } })
    vi.mocked(cancelFriendRequest)
      .mockReset()
      .mockResolvedValue({ data: { success: true } })
  })

  it.each([
    { press: 'Accept', says: 'You and Bo are now friends.' },
    { press: 'Decline', says: "Declined Bo's friend request." },
  ])('$press: says so and focuses Accept in the next row', async ({ press, says }) => {
    const user = userEvent.setup()
    const list = (requests: typeof THREE): React.JSX.Element => (
      <IncomingRequestsList requests={requests} isFiltered={false} />
    )
    const { rerender } = render(list(THREE))
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    screen.getAllByRole('button', { name: new RegExp(`^${press}`) })[1]!.focus()

    await user.keyboard('{Enter}')
    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(says))
    rerender(list([THREE[0]!, THREE[2]!]))

    expect(screen.getAllByRole('button', { name: /^Accept/ })[1]).toHaveFocus()
  })

  it.each([
    {
      List: IncomingRequestsList,
      press: 'Accept',
      next: 'Accept',
      refuse: () =>
        vi.mocked(acceptFriendRequest).mockResolvedValue({ error: 'Request not found' }),
    },
    {
      List: IncomingRequestsList,
      press: 'Decline',
      next: 'Accept',
      refuse: () =>
        vi.mocked(declineFriendRequest).mockResolvedValue({ error: 'Request not found' }),
    },
    {
      List: OutgoingRequestsList,
      press: 'Cancel request',
      next: 'Cancel request',
      refuse: () =>
        vi.mocked(cancelFriendRequest).mockResolvedValue({ error: 'Request not found' }),
    },
  ])(
    '$press on a request already gone: says it changed and focuses the next row',
    async ({ List, press, next, refuse }) => {
      refuse()
      const user = userEvent.setup()
      const list = (requests: typeof THREE): React.JSX.Element => (
        <List requests={requests} isFiltered={false} />
      )
      const { rerender } = render(list(THREE))
      screen.getAllByRole('button', { name: new RegExp(`^${press}`) })[1]!.focus()

      await user.keyboard('{Enter}')
      await screen.findByRole('alert')
      rerender(list([THREE[0]!, THREE[2]!]))

      expect(screen.getAllByRole('button', { name: new RegExp(`^${next}`) })[1]).toHaveFocus()
      expect(screen.getByRole('status')).toHaveTextContent('This changed since the page loaded.')
      expect(screen.getByRole('status')).not.toHaveTextContent('Bo')
    },
  )

  it('Cancel request: says so and focuses the row above when the last one leaves', async () => {
    const user = userEvent.setup()
    const list = (requests: typeof THREE): React.JSX.Element => (
      <OutgoingRequestsList requests={requests} isFiltered={false} />
    )
    const { rerender } = render(list(THREE))
    screen.getAllByRole('button', { name: 'Cancel request' })[2]!.focus()

    await user.keyboard('{Enter}')
    await vi.waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Canceled your request to Cy.'),
    )
    rerender(list([THREE[0]!, THREE[1]!]))

    expect(screen.getAllByRole('button', { name: 'Cancel request' })[1]).toHaveFocus()
  })

  it.each([
    { name: 'Incoming', List: IncomingRequestsList, press: 'Accept' },
    { name: 'Outgoing', List: OutgoingRequestsList, press: 'Cancel request' },
  ])('$name: hands off when the only row leaves', async ({ List, press }) => {
    const user = userEvent.setup()
    const onEmptied = vi.fn()
    const list = (requests: typeof THREE): React.JSX.Element => (
      <List requests={requests} isFiltered={false} onEmptied={onEmptied} />
    )
    const { rerender } = render(list([THREE[0]!]))
    const status = screen.getByRole('status')

    await user.click(screen.getByRole('button', { name: new RegExp(`^${press}`) }))
    await vi.waitFor(() => expect(status).not.toBeEmptyDOMElement())
    rerender(list([]))

    expect(onEmptied).toHaveBeenCalledOnce()
    expect(screen.getByRole('status')).toBe(status)
  })
})

describe('request rows with no answer, and on a new press', () => {
  const TWO = [
    makeRequest(),
    makeRequest({ friendshipId: 'friendship-2', userId: 'user-2', username: 'bo', name: 'Bo' }),
  ]
  const CASES = [
    { name: 'Accept', List: IncomingRequestsList, press: /^Accept/, send: acceptFriendRequest },
    { name: 'Decline', List: IncomingRequestsList, press: /^Decline/, send: declineFriendRequest },
    {
      name: 'Cancel request',
      List: OutgoingRequestsList,
      press: /^Cancel request/,
      send: cancelFriendRequest,
    },
  ]
  beforeEach(() => {
    for (const { send } of CASES) vi.mocked(send).mockReset()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
  })
  afterEach(() => vi.unstubAllGlobals())

  it.each(CASES)('$name: focuses the next row, saying nothing', async ({ List, press, send }) => {
    const user = userEvent.setup()
    vi.mocked(send).mockRejectedValue(new TypeError('Failed to fetch'))
    const { rerender } = render(<List requests={TWO} isFiltered={false} />)
    const pressed = screen.getAllByRole('button', { name: press })[0]!
    await user.click(pressed)
    await vi.waitFor(() => expect(pressed).not.toHaveAttribute('aria-disabled', 'true'))

    rerender(<List requests={[TWO[1]!]} isFiltered={false} />)

    expect(document.querySelector('[data-row-control]')).toHaveFocus()
    expect(screen.getByRole('status')).toHaveTextContent(/^$/)
  })

  it.each(CASES)('$name: clears what the last press said', async ({ List, press, send }) => {
    const user = userEvent.setup()
    let settle: () => void = () => undefined
    vi.mocked(send as typeof acceptFriendRequest)
      .mockResolvedValueOnce({ data: {} as never })
      .mockReturnValueOnce(
        new Promise((resolve) => (settle = () => resolve({ data: {} as never }))),
      )
    const { rerender } = render(<List requests={TWO} isFiltered={false} />)
    await user.click(screen.getAllByRole('button', { name: press })[0]!)
    await vi.waitFor(() => expect(screen.getByRole('status')).not.toHaveTextContent(/^$/))
    rerender(<List requests={[TWO[1]!]} isFiltered={false} />)

    await user.click(screen.getByRole('button', { name: press }))

    expect(screen.getByRole('status')).toHaveTextContent(/^$/)
    await act(async () => settle())
  })
})
