import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import { FriendButton, type FriendshipView } from './friend-button'
import {
  sendFriendRequest,
  acceptFriendRequest,
  declineFriendRequest,
  cancelFriendRequest,
  removeFriend,
} from '@/server/actions/friends'

const refreshMock = vi.fn()

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))

vi.mock('@/server/actions/friends', () => ({
  sendFriendRequest: vi.fn(),
  acceptFriendRequest: vi.fn(),
  declineFriendRequest: vi.fn(),
  cancelFriendRequest: vi.fn(),
  removeFriend: vi.fn(),
}))

const PROFILE_USER_ID = 'user-2'
const FRIENDSHIP_ID = 'friendship-1'
const ERROR_MESSAGE = 'Something went wrong. Try again.'

describe('FriendButton with no answer, and on a new press', () => {
  const button = (view: FriendshipView): React.JSX.Element => (
    <FriendButton
      profileUserId={PROFILE_USER_ID}
      profileName="Sam"
      view={view}
      friendshipId={FRIENDSHIP_ID}
    />
  )
  beforeEach(() => {
    vi.mocked(sendFriendRequest).mockReset()
    vi.mocked(cancelFriendRequest).mockReset()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('focuses the control that replaced the pressed one, and announces nothing', async () => {
    const user = userEvent.setup()
    vi.mocked(sendFriendRequest).mockRejectedValue(new TypeError('Failed to fetch'))
    const { rerender } = render(button('none'))
    const add = screen.getByRole('button', { name: 'Add friend' })

    await user.click(add)
    await vi.waitFor(() => expect(add).not.toHaveAttribute('aria-disabled', 'true'))
    rerender(button('outgoing'))

    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: 'Cancel request' })).toHaveFocus(),
    )
    expect(screen.getByRole('status')).toHaveTextContent(/^$/)
  })

  it('clears what the last press said', async () => {
    const user = userEvent.setup()
    vi.mocked(sendFriendRequest).mockResolvedValue({ data: {} as never })
    // Settled at the end: React holds every transition while one never settles.
    let settle: () => void = () => undefined
    vi.mocked(cancelFriendRequest).mockReturnValue(
      new Promise((resolve) => (settle = () => resolve({ data: {} as never }))),
    )
    const { rerender } = render(button('none'))
    await user.click(screen.getByRole('button', { name: 'Add friend' }))
    await vi.waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Friend request sent.'),
    )
    rerender(button('outgoing'))

    await user.click(screen.getByRole('button', { name: 'Cancel request' }))

    expect(screen.getByRole('status')).toHaveTextContent(/^$/)
    await act(async () => settle())
  })
})

describe('FriendButton', () => {
  beforeEach(() => {
    refreshMock.mockClear()
    vi.mocked(sendFriendRequest).mockReset()
    vi.mocked(acceptFriendRequest).mockReset()
    vi.mocked(declineFriendRequest).mockReset()
    vi.mocked(cancelFriendRequest).mockReset()
    vi.mocked(removeFriend).mockReset()
  })

  describe('view: none', () => {
    it('renders an "Add friend" button', () => {
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="none"
          friendshipId={null}
        />,
      )
      expect(screen.getByRole('button', { name: 'Add friend' })).toBeInTheDocument()
    })

    it('sends a friend request and refreshes on success', async () => {
      const user = userEvent.setup()
      vi.mocked(sendFriendRequest).mockResolvedValue({ data: {} as never })
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="none"
          friendshipId={null}
        />,
      )

      await user.click(screen.getByRole('button', { name: 'Add friend' }))

      await vi.waitFor(() => {
        expect(sendFriendRequest).toHaveBeenCalledWith({ addresseeId: PROFILE_USER_ID })
        expect(refreshMock).toHaveBeenCalled()
      })
    })

    it('renders the error message when the action fails', async () => {
      const user = userEvent.setup()
      vi.mocked(sendFriendRequest).mockResolvedValue({ error: 'boom' })
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="none"
          friendshipId={null}
        />,
      )

      await user.click(screen.getByRole('button', { name: 'Add friend' }))

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent(ERROR_MESSAGE)
      expect(alert).toHaveClass('text-destructive-text')
      expect(refreshMock).not.toHaveBeenCalled()
    })

    it('clears a previous error on the next attempt', async () => {
      const user = userEvent.setup()
      vi.mocked(sendFriendRequest).mockResolvedValueOnce({ error: 'boom' })
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="none"
          friendshipId={null}
        />,
      )

      await user.click(screen.getByRole('button', { name: 'Add friend' }))
      expect(await screen.findByText(ERROR_MESSAGE)).toBeInTheDocument()

      vi.mocked(sendFriendRequest).mockResolvedValueOnce({ data: {} as never })
      await user.click(screen.getByRole('button', { name: 'Add friend' }))

      await vi.waitFor(() => {
        expect(screen.queryByText(ERROR_MESSAGE)).not.toBeInTheDocument()
      })
    })

    it('holds the button while the action is pending', async () => {
      const user = userEvent.setup()
      let resolveAction: (value: Awaited<ReturnType<typeof sendFriendRequest>>) => void = () => {}
      vi.mocked(sendFriendRequest).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveAction = resolve
          }),
      )
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="none"
          friendshipId={null}
        />,
      )
      const button = screen.getByRole('button', { name: 'Add friend' })

      await user.click(button)

      await vi.waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'))

      resolveAction({ data: {} as never })

      await vi.waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'))
    })
  })

  describe('view: outgoing', () => {
    it('renders a "Cancel request" outline button', () => {
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="outgoing"
          friendshipId={FRIENDSHIP_ID}
        />,
      )
      expect(screen.getByRole('button', { name: 'Cancel request' })).toBeInTheDocument()
    })

    it('cancels the request on click', async () => {
      const user = userEvent.setup()
      vi.mocked(cancelFriendRequest).mockResolvedValue({ data: { success: true } })
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="outgoing"
          friendshipId={FRIENDSHIP_ID}
        />,
      )

      await user.click(screen.getByRole('button', { name: 'Cancel request' }))

      await vi.waitFor(() => {
        expect(cancelFriendRequest).toHaveBeenCalledWith({ friendshipId: FRIENDSHIP_ID })
        expect(refreshMock).toHaveBeenCalled()
      })
    })

    it('does not call cancelFriendRequest when friendshipId is null', async () => {
      const user = userEvent.setup()
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="outgoing"
          friendshipId={null}
        />,
      )

      await user.click(screen.getByRole('button', { name: 'Cancel request' }))

      expect(cancelFriendRequest).not.toHaveBeenCalled()
    })
  })

  describe('view: incoming', () => {
    it('renders Accept and Decline buttons', () => {
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="incoming"
          friendshipId={FRIENDSHIP_ID}
        />,
      )
      expect(
        screen.getByRole('button', { name: "Accept Sam's friend request" }),
      ).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: "Decline Sam's friend request" }),
      ).toBeInTheDocument()
    })

    it('accepts the request on click', async () => {
      const user = userEvent.setup()
      vi.mocked(acceptFriendRequest).mockResolvedValue({ data: {} as never })
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="incoming"
          friendshipId={FRIENDSHIP_ID}
        />,
      )

      await user.click(screen.getByRole('button', { name: "Accept Sam's friend request" }))

      await vi.waitFor(() => {
        expect(acceptFriendRequest).toHaveBeenCalledWith({ friendshipId: FRIENDSHIP_ID })
        expect(refreshMock).toHaveBeenCalled()
      })
    })

    it('declines the request on click', async () => {
      const user = userEvent.setup()
      vi.mocked(declineFriendRequest).mockResolvedValue({ data: { success: true } })
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="incoming"
          friendshipId={FRIENDSHIP_ID}
        />,
      )

      await user.click(screen.getByRole('button', { name: "Decline Sam's friend request" }))

      await vi.waitFor(() => {
        expect(declineFriendRequest).toHaveBeenCalledWith({ friendshipId: FRIENDSHIP_ID })
        expect(refreshMock).toHaveBeenCalled()
      })
    })

    it('does not call acceptFriendRequest or declineFriendRequest when friendshipId is null', async () => {
      const user = userEvent.setup()
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="incoming"
          friendshipId={null}
        />,
      )

      await user.click(screen.getByRole('button', { name: "Accept Sam's friend request" }))
      await user.click(screen.getByRole('button', { name: "Decline Sam's friend request" }))

      expect(acceptFriendRequest).not.toHaveBeenCalled()
      expect(declineFriendRequest).not.toHaveBeenCalled()
    })
  })

  describe('view: friends', () => {
    it('renders a "Friends" trigger button', () => {
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="friends"
          friendshipId={FRIENDSHIP_ID}
        />,
      )
      expect(screen.getByRole('button', { name: 'Friends' })).toBeInTheDocument()
    })

    it('marks the trigger as a menu and shows a caret, so removal is discoverable', () => {
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="friends"
          friendshipId={FRIENDSHIP_ID}
        />,
      )
      const trigger = screen.getByRole('button', { name: 'Friends' })
      expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
      // The label alone states the relationship and reads as an inert status
      // pill; the caret is what tells a user actions live behind it.
      expect(trigger.querySelector('svg')).not.toBeNull()
    })

    it('removes the friendship when "Remove friend" is selected', async () => {
      const user = userEvent.setup()
      vi.mocked(removeFriend).mockResolvedValue({ data: { success: true } })
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="friends"
          friendshipId={FRIENDSHIP_ID}
        />,
      )

      await user.click(screen.getByRole('button', { name: 'Friends' }))
      await user.click(await screen.findByRole('menuitem', { name: 'Remove friend' }))
      await user.click(await screen.findByRole('button', { name: 'Remove friend' }))

      await vi.waitFor(() => {
        expect(removeFriend).toHaveBeenCalledWith({ friendshipId: FRIENDSHIP_ID })
        expect(refreshMock).toHaveBeenCalled()
      })
    })

    it('does not call removeFriend when friendshipId is null', async () => {
      const user = userEvent.setup()
      render(
        <FriendButton
          profileUserId={PROFILE_USER_ID}
          profileName="Sam"
          view="friends"
          friendshipId={null}
        />,
      )

      await user.click(screen.getByRole('button', { name: 'Friends' }))
      await user.click(await screen.findByRole('menuitem', { name: 'Remove friend' }))
      await user.click(await screen.findByRole('button', { name: 'Remove friend' }))

      expect(removeFriend).not.toHaveBeenCalled()
    })
  })

  // happy-dom does no layout: these pin the classes; the 375 px e2e
  // (profile-layout.spec.ts) measures the real boxes.
  describe('phone layout', () => {
    const VIEWS = [
      { view: 'none', labels: ['Add friend'] },
      { view: 'outgoing', labels: ['Cancel request'] },
      { view: 'incoming', labels: ["Accept Sam's friend request", "Decline Sam's friend request"] },
      { view: 'friends', labels: ['Friends'] },
    ] as const

    it.each(VIEWS)(
      '$view: every control is a 44px touch target on phones, 40px from sm',
      ({ view, labels }) => {
        render(
          <FriendButton
            profileUserId={PROFILE_USER_ID}
            profileName="Sam"
            view={view}
            friendshipId={FRIENDSHIP_ID}
          />,
        )
        for (const label of labels) {
          expect(screen.getByRole('button', { name: label })).toHaveClass('h-11', 'sm:h-10')
        }
      },
    )

    it.each(VIEWS)(
      '$view: the controls share the full width on phones, sized to content from sm',
      ({ view, labels }) => {
        render(
          <FriendButton
            profileUserId={PROFILE_USER_ID}
            profileName="Sam"
            view={view}
            friendshipId={FRIENDSHIP_ID}
          />,
        )
        const row = screen.getByRole('button', { name: labels[0] }).parentElement as HTMLElement
        expect(row).toHaveClass('w-full', 'sm:w-auto')
        for (const label of labels) {
          expect(screen.getByRole('button', { name: label })).toHaveClass('flex-1', 'sm:flex-none')
        }
      },
    )
  })
})

function button(view: FriendshipView): React.JSX.Element {
  return (
    <FriendButton
      profileUserId={PROFILE_USER_ID}
      profileName="Sam"
      view={view}
      friendshipId={FRIENDSHIP_ID}
    />
  )
}

describe('FriendButton keyboard and announcements', () => {
  beforeEach(() => {
    vi.mocked(sendFriendRequest)
      .mockReset()
      .mockResolvedValue({ data: {} as never })
    vi.mocked(cancelFriendRequest)
      .mockReset()
      .mockResolvedValue({ data: { success: true } })
    vi.mocked(acceptFriendRequest)
      .mockReset()
      .mockResolvedValue({ data: {} as never })
    vi.mocked(declineFriendRequest)
      .mockReset()
      .mockResolvedValue({ data: { success: true } })
    vi.mocked(removeFriend)
      .mockReset()
      .mockResolvedValue({ data: { success: true } })
  })

  it('has its live region on the page before there is anything to say', () => {
    render(button('none'))
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it.each([
    {
      from: 'none',
      press: 'Add friend',
      to: 'outgoing',
      next: 'Cancel request',
      says: 'Friend request sent.',
    },
    {
      from: 'outgoing',
      press: 'Cancel request',
      to: 'none',
      next: 'Add friend',
      says: 'Friend request canceled.',
    },
    {
      from: 'incoming',
      press: "Accept Sam's friend request",
      to: 'friends',
      next: 'Friends',
      says: 'Friend request accepted.',
    },
    {
      from: 'incoming',
      press: "Decline Sam's friend request",
      to: 'none',
      next: 'Add friend',
      says: 'Friend request declined.',
    },
  ] as const)(
    '$press: says so and focuses $next, which replaced it',
    async ({ from, press, to, next, says }) => {
      const user = userEvent.setup()
      const { rerender } = render(button(from))
      screen.getByRole('button', { name: press }).focus()

      await user.keyboard('{Enter}')
      await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(says))
      rerender(button(to))

      expect(screen.getByRole('button', { name: next })).toHaveFocus()
    },
  )

  it('leaves focus where the person has since moved it', async () => {
    const user = userEvent.setup()
    const page = (view: FriendshipView): React.JSX.Element => (
      <>
        {button(view)}
        <a href="/elsewhere">Elsewhere</a>
      </>
    )
    const { rerender } = render(page('none'))
    await user.click(screen.getByRole('button', { name: 'Add friend' }))
    await vi.waitFor(() => expect(refreshMock).toHaveBeenCalled())
    screen.getByRole('link', { name: 'Elsewhere' }).focus()

    rerender(page('outgoing'))

    expect(screen.getByRole('link', { name: 'Elsewhere' })).toHaveFocus()
  })

  it('focuses what replaced the button, and claims nothing, when the request was already gone', async () => {
    vi.mocked(acceptFriendRequest).mockResolvedValue({ error: 'Request not found' })
    const user = userEvent.setup()
    const { rerender } = render(button('incoming'))
    screen.getByRole('button', { name: /^Accept/ }).focus()

    await user.keyboard('{Enter}')
    await screen.findByRole('alert')
    rerender(button('none'))

    expect(screen.getByRole('button', { name: 'Add friend' })).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveTextContent('This changed since the page loaded.')
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('takes no focus when the view changes without a press', () => {
    const { rerender } = render(button('none'))
    rerender(button('incoming'))
    expect(document.body).toHaveFocus()
  })

  it('keeps focus on the pressed button while it is held, and after a refusal', async () => {
    const user = userEvent.setup()
    let settle: (value: Awaited<ReturnType<typeof sendFriendRequest>>) => void = () => {}
    vi.mocked(sendFriendRequest).mockImplementation(
      () => new Promise((resolve) => (settle = resolve)),
    )
    render(button('none'))
    const add = screen.getByRole('button', { name: 'Add friend' })
    add.focus()

    await user.keyboard('{Enter}')
    await vi.waitFor(() => expect(add).toHaveAttribute('aria-disabled', 'true'))
    await user.keyboard('{Enter}')

    expect(sendFriendRequest).toHaveBeenCalledTimes(1)
    expect(add).toHaveFocus()

    settle({ error: 'boom' })
    await screen.findByRole('alert')
    expect(add).toHaveFocus()
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('asks before removing, and Cancel hands focus back without removing', async () => {
    const user = userEvent.setup()
    render(button('friends'))
    const trigger = screen.getByRole('button', { name: 'Friends' })

    await user.click(trigger)
    await user.click(await screen.findByRole('menuitem', { name: 'Remove friend' }))
    expect(await screen.findByRole('alertdialog', { name: 'Remove this friend?' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await vi.waitFor(() => expect(trigger).toHaveFocus())
    expect(removeFriend).not.toHaveBeenCalled()
  })

  it('after removing, says so and focuses "Add friend"', async () => {
    const user = userEvent.setup()
    const { rerender } = render(button('friends'))

    await user.click(screen.getByRole('button', { name: 'Friends' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Remove friend' }))
    await user.click(await screen.findByRole('button', { name: 'Remove friend' }))
    await vi.waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Removed from your friends.'),
    )
    rerender(button('none'))

    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Add friend' })).toHaveFocus())
  })

  it('does not open the menu while a removal is running', async () => {
    const user = userEvent.setup()
    vi.mocked(removeFriend).mockImplementation(() => new Promise(() => {}))
    render(button('friends'))
    const trigger = screen.getByRole('button', { name: 'Friends' })

    await user.click(trigger)
    await user.click(await screen.findByRole('menuitem', { name: 'Remove friend' }))
    await user.click(await screen.findByRole('button', { name: 'Remove friend' }))
    await vi.waitFor(() => expect(trigger).toHaveAttribute('aria-disabled', 'true'))
    await vi.waitFor(() => expect(trigger).toHaveFocus())
    await user.keyboard('{Enter}')

    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
})
