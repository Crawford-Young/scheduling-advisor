import * as React from 'react'
import { closeCard, keepOpenCard, openCards } from '@/lib/chat/open-cards'
import { renderToString } from 'react-dom/server'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import { ChatPopup } from './chat-popup'
import { HIT_AREA_44_CLASS } from '@/lib/hit-area'
import { isChatOpen } from '@/lib/chat/chat-open'
import { readPendingProposals, type PendingHabit } from '@/lib/chat/pending-proposals'
import { REPLY_POLL_INTERVAL_MS, REPLY_POLL_LIMIT } from '@/lib/chat/reply-pending'
import { announceConversationDeleted } from '@/lib/chat/conversation-deleted'
import { isSignedOutActionError, SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'

interface MockConversation {
  readonly id: string
  readonly title: string | null
}

interface MockProposal {
  readonly toolCallId: string
  readonly title: string
  readonly date: string
  readonly start: string
  readonly end: string
}

interface MockChatSurfaceProps {
  readonly conversation: MockConversation | null
  readonly initialMessages: readonly { readonly id: string }[]
  readonly initialTokenBalance: number
  readonly prefill?: string
  readonly onEnsureConversation?: () => Promise<{ id: string }>
  readonly inlineDayPreview?: boolean
  readonly onTitleGenerated?: (title: string) => void
  readonly signupDeal?: { readonly label: string; readonly tokens: number } | null
  readonly awaitingReply?: boolean
  readonly showStarters?: boolean
}

const PROPOSAL_A: MockProposal = {
  toolCallId: 'call-a',
  title: 'Dentist',
  date: '2026-06-03',
  start: '14:00',
  end: '15:00',
}
const PROPOSAL_B: MockProposal = {
  toolCallId: 'call-b',
  title: 'Standup',
  date: '2026-06-04',
  start: '09:00',
  end: '09:15',
}

const HABIT: PendingHabit = {
  toolCallId: 'call-h',
  seriesId: '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
  proposal: {
    title: 'Evening reading',
    date: '2026-01-05',
    weeklyTarget: 1,
    sessions: [{ day: 'Mon', date: '2026-01-05', start: '21:00', end: '21:20', minutes: 20 }],
  },
}

let chatSurfaceMountCount = 0

vi.mock('@/components/chat/chat-surface', () => ({
  ChatSurface: ({
    conversation,
    initialMessages,
    initialTokenBalance,
    prefill,
    onEnsureConversation,
    inlineDayPreview,
    onTitleGenerated,
    signupDeal,
    awaitingReply,
    showStarters,
  }: MockChatSurfaceProps) => {
    // Like the real surface, the balance is seeded from the first render only.
    const [seededBalance] = React.useState(initialTokenBalance)
    // A layout effect: a passive one can run after a test has already read the count.
    React.useLayoutEffect(() => {
      chatSurfaceMountCount += 1
    }, [])
    return (
      <div data-testid="chat-surface">
        <span data-testid="cs-conversation-id">{conversation?.id ?? 'none'}</span>
        <span data-testid="cs-conversation-title">{conversation?.title ?? 'none'}</span>
        <span data-testid="cs-message-count">{initialMessages.length}</span>
        <span data-testid="cs-token-balance">{initialTokenBalance}</span>
        <span data-testid="cs-prefill">{prefill ?? 'none'}</span>
        <span data-testid="cs-inline-preview">{String(inlineDayPreview)}</span>
        <span data-testid="cs-signup-deal">{signupDeal ? signupDeal.label : 'none'}</span>
        <span data-testid="cs-starters">{String(showStarters)}</span>
        <span data-testid="cs-awaiting-reply">{String(awaitingReply)}</span>
        <button onClick={() => void onEnsureConversation?.()}>ensure</button>
        <button onClick={() => keepOpenCard(conversation!.id, PROPOSAL_A)}>propose-a</button>
        <button onClick={() => keepOpenCard(conversation!.id, PROPOSAL_B)}>propose-b</button>
        <button onClick={() => closeCard(conversation!.id, 'call-a')}>resolve-a</button>
        <button onClick={() => keepOpenCard(conversation!.id, HABIT)}>propose-habit</button>
        <button onClick={() => closeCard(conversation!.id, 'call-h')}>decide-habit</button>
        <button onClick={() => onTitleGenerated?.('Plan my week')}>generate-title</button>
        {/* Mirrors the real surface: the composer only exists with tokens left. */}
        {prefill === 'decoy' && <textarea aria-label="Not the composer" />}
        {seededBalance > 0 && (
          <textarea aria-label="Message Cy" defaultValue={prefill === 'decoy' ? '' : prefill} />
        )}
      </div>
    )
  },
}))

// ChatFab and ChatPanel are used FOR REAL here (not mocked) -- the tests
// below assert actual library-rendered structure (aside/testid/role passthrough,
// close-button copy, backdrop absence, position class), which a mock would hide.
vi.mock('@/lib/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ui')>()
  return {
    ...actual,
    Button: ({ children, onClick, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
      <button onClick={onClick} {...rest}>
        {children}
      </button>
    ),
  }
})

vi.mock('@/components/chat/model-tier-select', () => ({
  ModelTierSelect: () => <div data-testid="popup-model-select" />,
}))

// The popup's model picker and New chat live in its options menu (one 44px
// trigger), surfaced here as plain buttons so the tests drive their callbacks.
vi.mock('@/components/chat/chat-options-menu', () => ({
  ChatOptionsMenu: ({
    model,
    onModelChange,
    onNewChat,
  }: {
    model: string
    onModelChange: (tier: string) => void
    onNewChat?: () => void
  }) => (
    <div data-testid="popup-options-menu">
      <span data-testid="popup-model-value">{model}</span>
      <button data-testid="popup-model-opus" onClick={() => onModelChange('opus')}>
        pick opus
      </button>
      {onNewChat && <button onClick={onNewChat}>New chat</button>}
    </div>
  ),
}))

let mockPathname = '/dashboard'
const pushMock = vi.fn()

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  usePathname: () => mockPathname,
  useRouter: () => ({ push: pushMock }),
}))

const getLatestConversationMock = vi.fn()
const getConversationMessagesActionMock = vi.fn()
const getReplyPendingActionMock = vi.fn()
const createConversationMock = vi.fn()
const setConversationModelMock = vi.fn()

vi.mock('@/server/actions/conversations', () => ({
  getLatestConversation: () => getLatestConversationMock(),
  getConversationMessagesAction: (id: string) => getConversationMessagesActionMock(id),
  getReplyPendingAction: (id: string) => getReplyPendingActionMock(id),
  createConversation: (type: string, model?: string) => createConversationMock(type, model),
  setConversationModel: (id: string, model: string) => setConversationModelMock(id, model),
}))

const getTokenBalanceActionMock = vi.fn()

// #485: the proxy answers a signed-out server action 401, thrown as this error.
const SIGNED_OUT = new Error(SIGNED_OUT_ACTION_MESSAGE)
const noticeSignedOutMock = vi.hoisted(() => vi.fn<(error: unknown) => boolean>())
vi.mock('@/lib/signed-out-notice', () => ({ noticeSignedOut: noticeSignedOutMock }))

vi.mock('@/server/actions/tokens', () => ({
  getTokenBalanceAction: () => getTokenBalanceActionMock(),
}))

function openFab(): void {
  fireEvent.click(screen.getByRole('button', { name: 'Open Cy' }))
}

/** The chat is on screen and its effects have run: the last of them takes focus. */
async function composerFocused(): Promise<void> {
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message Cy' })).toHaveFocus())
}

afterEach(() => {
  for (const id of ['conv-1', 'conv-new']) {
    openCards(id).forEach(({ toolCallId }) => closeCard(id, toolCallId))
  }
})

describe('ChatPopup', () => {
  beforeEach(() => {
    mockPathname = '/dashboard'
    pushMock.mockClear()
    chatSurfaceMountCount = 0
    getLatestConversationMock.mockReset().mockResolvedValue(null)
    getConversationMessagesActionMock.mockReset().mockResolvedValue([])
    getReplyPendingActionMock.mockReset().mockResolvedValue(false)
    createConversationMock.mockReset().mockResolvedValue({ id: 'new-conv' })
    setConversationModelMock.mockReset().mockResolvedValue(undefined)
    getTokenBalanceActionMock.mockReset().mockResolvedValue(50)
    noticeSignedOutMock.mockReset()
    noticeSignedOutMock.mockImplementation((error) => isSignedOutActionError(error))
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  describe('a conversation deleted elsewhere on the page', () => {
    const SHOWN = { id: 'conv-1', title: 'Trip plan', model: 'sonnet', replyPending: false }

    beforeEach(() => {
      getLatestConversationMock.mockResolvedValue(SHOWN)
      getConversationMessagesActionMock.mockResolvedValue([{ id: 'm1' }, { id: 'm2' }])
    })

    async function openShowingIt(): Promise<void> {
      openFab()
      await composerFocused()
    }

    function deleteElsewhere(id: string): void {
      act(() => announceConversationDeleted(id))
    }

    function expectNewChat(): void {
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('none')
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('0')
      expect(screen.getByTestId('chat-popup-title')).toHaveTextContent('Untitled')
    }

    it('goes to the empty new chat when the shown conversation is deleted', async () => {
      render(<ChatPopup />)
      await openShowingIt()
      deleteElsewhere('conv-1')
      expectNewChat()
      expect(screen.getByTestId('cs-prefill')).toHaveTextContent('none')
      expect(chatSurfaceMountCount).toBe(2)
    })

    it('keeps the typed draft for the new chat', async () => {
      render(<ChatPopup />)
      await openShowingIt()
      fireEvent.change(screen.getByRole('textbox', { name: 'Message Cy' }), {
        target: { value: 'move the made-up picnic' },
      })
      deleteElsewhere('conv-1')
      expectNewChat()
      expect(screen.getByTestId('cs-prefill')).toHaveTextContent('move the made-up picnic')
    })

    it('leaves focus where the delete was made', async () => {
      render(
        <>
          <button>elsewhere</button>
          <ChatPopup />
        </>,
      )
      await openShowingIt()
      const elsewhere = screen.getByRole('button', { name: 'elsewhere' })
      elsewhere.focus()
      deleteElsewhere('conv-1')
      expectNewChat()
      expect(elsewhere).toHaveFocus()
      // Only that remount is left alone: a New chat takes focus as before.
      fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
      expect(screen.getByRole('textbox', { name: 'Message Cy' })).toHaveFocus()
    })

    it('keeps the person typing when the delete lands mid-sentence', async () => {
      render(<ChatPopup />)
      await openShowingIt()
      const composer = screen.getByRole('textbox', { name: 'Message Cy' })
      composer.focus()
      fireEvent.change(composer, { target: { value: 'half a sen' } })
      // The DOM of these tests puts the caret at the end by itself; a browser does not.
      const setCaret = vi.spyOn(HTMLTextAreaElement.prototype, 'setSelectionRange')
      deleteElsewhere('conv-1')
      expectNewChat()
      const next = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message Cy' })
      expect(next).not.toBe(composer)
      expect(next).toHaveFocus()
      const end = 'half a sen'.length
      expect(setCaret).toHaveBeenCalledExactlyOnceWith(end, end)
      expect(setCaret.mock.contexts).toEqual([next])
      setCaret.mockRestore()
    })

    it('keeps a prefill, and takes focus, when the delete lands while the popup loads', async () => {
      render(<ChatPopup />)
      await openShowingIt()
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      getLatestConversationMock.mockReturnValue(new Promise(() => undefined))
      act(() => {
        window.dispatchEvent(
          new CustomEvent('open-chat', { detail: { prefill: 'Move the made-up picnic' } }),
        )
      })
      expect(screen.queryByTestId('chat-surface')).not.toBeInTheDocument()
      deleteElsewhere('conv-1')
      expectNewChat()
      expect(screen.getByTestId('cs-prefill')).toHaveTextContent('Move the made-up picnic')
      expect(screen.getByRole('textbox', { name: 'Message Cy' })).toHaveFocus()
    })

    it('leaves a popup on another conversation untouched', async () => {
      render(<ChatPopup />)
      await openShowingIt()
      deleteElsewhere('conv-9')
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('conv-1')
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('2')
      expect(chatSurfaceMountCount).toBe(1)
    })

    it('forgets it while closed, and takes focus when opened again', async () => {
      render(<ChatPopup />)
      await openShowingIt()
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      deleteElsewhere('conv-1')
      // A reopen whose read fails shows what the popup still holds.
      getLatestConversationMock.mockRejectedValue(SIGNED_OUT)
      openFab()
      await composerFocused()
      expectNewChat()
    })

    it('does not show it when a load that read it before the delete lands after', async () => {
      let land: (messages: readonly { id: string }[]) => void = () => {}
      getConversationMessagesActionMock.mockReturnValue(
        new Promise((resolve) => {
          land = resolve
        }),
      )
      render(<ChatPopup />)
      openFab()
      await waitFor(() => expect(getConversationMessagesActionMock).toHaveBeenCalled())
      deleteElsewhere('conv-1')
      await act(async () => land([{ id: 'm1' }]))
      expectNewChat()
    })
  })

  describe('route guard', () => {
    it('renders nothing on /chat/:id routes', () => {
      mockPathname = '/chat/abc'
      const { container } = render(<ChatPopup />)
      expect(container).toBeEmptyDOMElement()
    })

    it('renders normally on other routes', () => {
      mockPathname = '/calendar'
      render(<ChatPopup />)
      expect(screen.getByRole('button', { name: 'Open Cy' })).toBeInTheDocument()
    })
  })

  describe('closed state', () => {
    it('renders only the ChatFab', () => {
      render(<ChatPopup />)
      expect(screen.getByRole('button', { name: 'Open Cy' })).toBeInTheDocument()
      expect(screen.queryByTestId('chat-surface')).not.toBeInTheDocument()
    })

    it('lifts the default fab above a sticky action bar (component-library#251)', () => {
      render(<ChatPopup />)
      // The fixed fab sits bottom-6; its bottom margin is the bar's published height.
      expect(screen.getByRole('button', { name: 'Open Cy' })).toHaveClass(
        'mb-(--sticky-action-bar-height)',
      )
    })

    it('leaves a dragged fab without the sticky-bar margin (useFabPosition lifts it)', () => {
      window.localStorage.setItem('chat-fab-position', JSON.stringify({ corner: 'bottom-right' }))
      render(<ChatPopup />)
      const fab = screen.getByRole('button', { name: 'Open Cy' })
      // The stored corner is applied: the fab is placed by the wrapper's style.
      expect(fab).toHaveClass('static')
      expect(fab).not.toHaveClass('mb-(--sticky-action-bar-height)')
    })

    it('opens the panel when the fab is clicked', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(screen.queryByRole('button', { name: 'Open Cy' })).not.toBeInTheDocument()
    })

    it('publishes whether the panel is open, so a layout modal can wait for it', async () => {
      const { unmount } = render(<ChatPopup />)
      expect(isChatOpen()).toBe(false)
      act(() => {
        window.dispatchEvent(new CustomEvent('open-chat'))
      })
      await screen.findByTestId('chat-surface')
      expect(isChatOpen()).toBe(true)
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      expect(isChatOpen()).toBe(false)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(isChatOpen()).toBe(true)
      unmount()
      expect(isChatOpen()).toBe(false)
    })
  })

  describe('Cy avatar (cybond-specs#12)', () => {
    it('shows Cy on the fab, in an emerald-ringed surface circle, instead of a chat bubble', () => {
      render(<ChatPopup />)
      const fab = screen.getByRole('button', { name: 'Open Cy' })
      const avatar = fab.querySelector('img') as HTMLImageElement
      expect(decodeURIComponent(avatar.getAttribute('src') ?? '')).toContain('/cy-avatar.png')
      expect(fab.querySelector('svg')).toBeNull()
      expect(fab.className.split(/\s+/)).toEqual(
        expect.arrayContaining([
          'border-2',
          'border-accent',
          'bg-surface',
          'hover:bg-surface-raised',
        ]),
      )
      expect(fab.className.split(/\s+/)).not.toContain('bg-accent')
    })

    it('lets every press on the avatar reach the fab button, so drag detection sees it', () => {
      render(<ChatPopup />)
      const fab = screen.getByRole('button', { name: 'Open Cy' })
      expect((fab.querySelector('img') as HTMLImageElement).className).toContain(
        'pointer-events-none',
      )
    })

    it('shows a small Cy beside the conversation title in the panel header', async () => {
      render(<ChatPopup />)
      openFab()
      const title = await screen.findByTestId('chat-popup-title')
      const avatar = title.previousElementSibling as HTMLElement
      expect(avatar).toHaveAttribute('aria-hidden', 'true')
      expect(avatar.className.split(/\s+/)).toContain('size-6')
      expect(decodeURIComponent(avatar.querySelector('img')?.getAttribute('src') ?? '')).toContain(
        '/cy-avatar.png',
      )
    })
  })

  describe('dialog landmark', () => {
    it('is absent when the panel is closed', () => {
      render(<ChatPopup />)
      expect(screen.queryByRole('dialog', { name: 'Cy assistant' })).not.toBeInTheDocument()
    })

    it('exposes the open panel as a dialog landmark', async () => {
      render(<ChatPopup />)
      openFab()
      const dialog = await screen.findByRole('dialog', { name: 'Cy assistant' })
      expect(dialog).toHaveAttribute('data-testid', 'chat-popup-panel')
    })
  })

  describe('open panel layout', () => {
    it('renders a fixed, sized panel with header controls and a title of at most two lines', async () => {
      render(<ChatPopup />)
      openFab()
      const panel = await screen.findByTestId('chat-popup-panel')
      // Its own view-transition group, so no route skeleton paints over it.
      expect(panel).toHaveClass('vt-cy-chat-panel')
      // From md: 380x560 where it fits, otherwise the 24px open-edge gutter on
      // both sides and 56px from the top (topbar + gap) above the 24px bottom
      // gutter, so it never runs off-screen. Below md it spans the viewport
      // less a 16px gutter each side (343px at 375).
      expect(panel).toHaveClass('w-[min(380px,calc(100vw-3rem))]')
      expect(panel).toHaveClass('max-md:w-[calc(100vw-2rem)]')
      expect(panel).toHaveClass('h-[min(560px,calc(100dvh-5rem))]')
      expect(panel).not.toHaveClass('w-[380px]')
      expect(panel).not.toHaveClass('h-[560px]')

      // A long title wraps between words, then stops at two lines.
      const title = screen.getByTestId('chat-popup-title')
      expect(title).toHaveClass('min-w-0', 'break-words', 'line-clamp-2')
      expect(title).not.toHaveClass('truncate')

      expect(screen.getByRole('button', { name: 'New chat' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Expand to full chat' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Close panel' })).toBeInTheDocument()

      await screen.findByTestId('chat-surface')
    })

    // The panel stands on the raised fills; the library gives its header row and
    // its Close button no class of their own, so the panel's class reaches them.
    it('raises the panel to the surface fill and its header bar one step above', async () => {
      render(<ChatPopup />)
      openFab()
      const panel = await screen.findByTestId('chat-popup-panel')
      expect(panel).toHaveClass(
        'bg-surface',
        '[&>div:first-child]:bg-surface-raised',
        // The panel does not clip, so the bar follows its rounded corners.
        '[&>div:first-child]:rounded-t-[inherit]',
        // Room between the 32px buttons' 44px tap areas with a mouse from md.
        'md:not-pointer-coarse:[&>div:first-child>div:last-child]:gap-2.5',
        // Close's library hover is the bar's own fill, and its box is 36px.
        '[&>div:first-child>div:last-child>button:last-child]:hover:bg-accent',
        '[&>div:first-child>div:last-child>button:last-child]:after:size-11',
      )
      expect(panel).not.toHaveClass('bg-background')
      const header = panel.firstElementChild as HTMLElement
      expect(header).toContainElement(screen.getByTestId('chat-popup-title'))
      expect(header.lastElementChild).toContainElement(
        screen.getByRole('button', { name: 'Close panel' }),
      )
      expect(header.lastElementChild?.lastElementChild).toBe(
        screen.getByRole('button', { name: 'Close panel' }),
      )
      await screen.findByTestId('chat-surface')
    })

    it('hides the header avatar below sm, where the title needs the room', async () => {
      render(<ChatPopup />)
      openFab()
      const panel = await screen.findByTestId('chat-popup-panel')
      expect(panel.querySelector('[aria-hidden="true"]:has(img)')).toHaveClass('max-sm:hidden')
      await screen.findByTestId('chat-surface')
    })

    it.each(['New chat', 'Expand to full chat'])(
      'names the icon-only %s button in a tooltip on hover',
      async (name) => {
        const user = userEvent.setup()
        render(<ChatPopup />)
        openFab()
        await screen.findByTestId('chat-surface')
        await user.hover(screen.getByRole('button', { name }))
        expect(await screen.findByRole('tooltip')).toHaveTextContent(name)
      },
    )

    it('asks for the starter prompts, which only the popup shows', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(screen.getByTestId('cs-starters')).toHaveTextContent('true')
    })

    it('shows the full title in a tooltip on hover, since a long one is clamped', async () => {
      const longTitle = 'Planning the week around the marathon and the move across town'
      getLatestConversationMock.mockResolvedValue({ id: 'c1', title: longTitle, model: 'sonnet' })
      const user = userEvent.setup()
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      await user.hover(screen.getByTestId('chat-popup-title'))
      expect(await screen.findByRole('tooltip')).toHaveTextContent(longTitle)
    })

    // The panel is at most 380px wide at every viewport, so the model picker
    // sits in the options menu and the title keeps the row. From md, New chat
    // is its own header button (owner call, cybond-specs#16); a phone keeps it
    // in the menu (see the phone-width cases).
    it('puts the model picker in the options menu, leaving the title the row', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      const menu = screen.getByTestId('popup-options-menu')
      expect(menu).toContainElement(screen.getByTestId('popup-model-value'))
      expect(screen.queryByTestId('popup-model-select')).not.toBeInTheDocument()
    })

    it('gives New chat its own header button from md, and leaves it out of the menu', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      const newChat = screen.getByRole('button', { name: 'New chat' })
      expect(screen.getByTestId('popup-options-menu')).not.toContainElement(newChat)
      expect(screen.getAllByRole('button', { name: 'New chat' })).toHaveLength(1)
      // Named by the tooltip, never doubled by a native title; the icon is decorative.
      expect(newChat).not.toHaveAttribute('title')
      expect(newChat.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
      // It comes before the options menu, so the header reads New chat, options, Expand, Close.
      const order = newChat.compareDocumentPosition(screen.getByTestId('popup-options-menu'))
      expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('draws New chat as a 32px button with a 44px tap, and a 44px box on a touch screen', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(screen.getByRole('button', { name: 'New chat' })).toHaveClass(
        'h-8',
        'w-8',
        'pointer-coarse:size-11',
        ...HIT_AREA_44_CLASS.split(' '),
      )
    })

    it('starts a fresh conversation from the New chat button', async () => {
      getLatestConversationMock.mockResolvedValue({ id: 'c1', title: 'Trip planning' })
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(screen.getByTestId('chat-popup-title')).toHaveTextContent('Trip planning')
      fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
      expect(screen.getByTestId('chat-popup-title')).toHaveTextContent('Untitled')
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('none')
    })

    it('draws Expand as a 32px button with a 44px tap from md up, and 44px below md', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(screen.getByRole('button', { name: 'Expand to full chat' })).toHaveClass(
        'h-8',
        'w-8',
        'max-md:size-11',
        ...HIT_AREA_44_CLASS.split(' '),
      )
    })

    it('gives Expand the 44px touch-screen box that New chat has (#180)', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(screen.getByRole('button', { name: 'Expand to full chat' })).toHaveClass(
        'pointer-coarse:size-11',
      )
    })

    it('renders non-modal, with no backdrop, so the rest of the page stays interactive', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      expect(document.querySelector('.backdrop-blur-sm')).toBeNull()
    })
  })

  describe('first-open load', () => {
    it('loads an existing latest conversation, its messages, and the token balance', async () => {
      getLatestConversationMock.mockResolvedValue({ id: 'conv-1', title: 'Trip planning' })
      getConversationMessagesActionMock.mockResolvedValue([
        { id: 'm1', role: 'user', content: 'hi' },
        { id: 'm2', role: 'assistant', content: 'hello' },
      ])
      getTokenBalanceActionMock.mockResolvedValue(42)

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      expect(getConversationMessagesActionMock).toHaveBeenCalledWith('conv-1')
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('conv-1')
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('2')
      expect(screen.getByTestId('cs-token-balance')).toHaveTextContent('42')
      expect(screen.getByTestId('chat-popup-title')).toHaveTextContent('Trip planning')
    })

    it('shows the signed-out notice, and an empty panel, when the load finds the session ended', async () => {
      getLatestConversationMock.mockRejectedValue(SIGNED_OUT)

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      expect(noticeSignedOutMock).toHaveBeenCalledExactlyOnceWith(SIGNED_OUT)
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('none')
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('0')
    })

    it('leaves any other load failure unhandled, for the browser error reporter, as before', async () => {
      const failure = new Error('db down')
      getLatestConversationMock.mockRejectedValue(failure)
      // The runner's own listeners fail a run on any unhandled rejection; this
      // one is expected, so they step aside while it is caught here.
      const runnerListeners = process.listeners('unhandledRejection')
      const unhandled = vi.fn()
      process.removeAllListeners('unhandledRejection')
      process.on('unhandledRejection', unhandled)
      try {
        render(<ChatPopup />)
        openFab()
        await screen.findByTestId('chat-surface')
        await vi.waitFor(() => expect(unhandled).toHaveBeenCalledOnce())
      } finally {
        process.off('unhandledRejection', unhandled)
        for (const listener of runnerListeners) process.on('unhandledRejection', listener)
      }
      expect(unhandled.mock.calls[0]?.[0]).toBe(failure)
      expect(noticeSignedOutMock).toHaveBeenCalledExactlyOnceWith(failure)
    })

    it('renders a null-conversation state with a lazy onEnsureConversation when none exists', async () => {
      getLatestConversationMock.mockResolvedValue(null)

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      expect(getConversationMessagesActionMock).not.toHaveBeenCalled()
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('none')
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('0')
      expect(screen.getByTestId('cs-prefill')).toHaveTextContent('none')
    })

    it('enables the inline day preview on its ChatSurface', async () => {
      getLatestConversationMock.mockResolvedValue(null)

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      expect(screen.getByTestId('cs-inline-preview')).toHaveTextContent('true')
    })

    it('hands its ChatSurface the active signup deal for the top-up note', async () => {
      getLatestConversationMock.mockResolvedValue(null)

      render(<ChatPopup signupDeal={{ label: 'Launch week', tokens: 50 }} />)
      openFab()
      await screen.findByTestId('chat-surface')

      expect(screen.getByTestId('cs-signup-deal')).toHaveTextContent('Launch week')
    })

    it('hands its ChatSurface no deal by default', async () => {
      getLatestConversationMock.mockResolvedValue(null)

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      expect(screen.getByTestId('cs-signup-deal')).toHaveTextContent('none')
    })

    it('re-seeds the conversation after onEnsureConversation lazily creates one, so auto-title can fire', async () => {
      getLatestConversationMock.mockResolvedValue(null)
      createConversationMock.mockResolvedValue({ id: 'lazy-1' })

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      fireEvent.click(screen.getByRole('button', { name: 'ensure' }))

      await waitFor(() => {
        expect(createConversationMock).toHaveBeenCalledWith('general', 'sonnet')
      })
      await waitFor(() => {
        expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('lazy-1')
      })
    })
  })

  describe('generated title', () => {
    it('shows the generated title in the header instead of "Untitled"', async () => {
      getLatestConversationMock.mockResolvedValue(null)
      createConversationMock.mockResolvedValue({ id: 'lazy-1' })

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(screen.getByTestId('chat-popup-title')).toHaveTextContent('Untitled')

      fireEvent.click(screen.getByRole('button', { name: 'ensure' }))
      await waitFor(() => {
        expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('lazy-1')
      })
      fireEvent.click(screen.getByRole('button', { name: 'generate-title' }))

      expect(screen.getByTestId('chat-popup-title')).toHaveTextContent('Plan my week')
      // The surface sees the title too, so it does not title the conversation again.
      expect(screen.getByTestId('cs-conversation-title')).toHaveTextContent('Plan my week')
    })

    it('ignores a title reported before any conversation exists', async () => {
      getLatestConversationMock.mockResolvedValue(null)

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      fireEvent.click(screen.getByRole('button', { name: 'generate-title' }))

      expect(screen.getByTestId('chat-popup-title')).toHaveTextContent('Untitled')
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('none')
    })
  })

  describe('reopen', () => {
    it('reloads latest conversation on reopen', async () => {
      getLatestConversationMock.mockResolvedValueOnce({ id: 'conv-1', title: 'Trip planning' })
      getConversationMessagesActionMock.mockResolvedValueOnce([
        { id: 'm1', role: 'user', content: 'hi' },
      ])
      getTokenBalanceActionMock.mockResolvedValueOnce(42)

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('conv-1')
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('1')

      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))

      getLatestConversationMock.mockResolvedValueOnce({ id: 'conv-2', title: 'Updated title' })
      getConversationMessagesActionMock.mockResolvedValueOnce([
        { id: 'm1', role: 'user', content: 'hi' },
        { id: 'm2', role: 'assistant', content: 'hello' },
        { id: 'm3', role: 'user', content: 'more' },
      ])
      getTokenBalanceActionMock.mockResolvedValueOnce(30)

      openFab()
      await waitFor(() => {
        expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('conv-2')
      })
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('3')
      expect(screen.getByTestId('chat-popup-title')).toHaveTextContent('Updated title')
      expect(getLatestConversationMock).toHaveBeenCalledTimes(2)
      expect(getConversationMessagesActionMock).toHaveBeenCalledTimes(2)
    })

    it('does not reload when open-chat fires while the panel is already open', async () => {
      getLatestConversationMock.mockResolvedValue({ id: 'conv-1', title: 'Trip planning' })

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(getLatestConversationMock).toHaveBeenCalledTimes(1)

      act(() => {
        window.dispatchEvent(new CustomEvent('open-chat', { detail: { prefill: 'while open' } }))
      })

      await waitFor(() => {
        expect(screen.getByTestId('cs-prefill')).toHaveTextContent('while open')
      })
      expect(getLatestConversationMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('new chat', () => {
    it('resets to the null-conversation state and remounts ChatSurface', async () => {
      getLatestConversationMock.mockResolvedValue({ id: 'conv-1', title: 'Trip planning' })
      getConversationMessagesActionMock.mockResolvedValue([
        { id: 'm1', role: 'user', content: 'hi' },
      ])

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('conv-1')

      const mountsBefore = chatSurfaceMountCount
      fireEvent.click(screen.getByRole('button', { name: 'New chat' }))

      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('none')
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('0')
      expect(chatSurfaceMountCount).toBeGreaterThan(mountsBefore)
    })
  })

  // #899, #872: a reload while Cy is still replying. The turn runs on at the
  // server (cybond-specs#48); the popup opens on that conversation, so it
  // waits for the reply as /chat does: no second turn starts meanwhile, and
  // the stored history replaces the messages once the turn is over.
  describe('a reply still being generated after a reload (#899, #872)', () => {
    const QUESTION = { id: 'm1', role: 'user', content: 'Plan my week' }
    const REPLY = { id: 'm2', role: 'assistant', content: 'Here is your plan.' }

    function pendingLatest(): void {
      getLatestConversationMock.mockResolvedValue({
        id: 'conv-1',
        title: 'Trip planning',
        model: 'sonnet',
        replyPending: true,
      })
      getConversationMessagesActionMock.mockResolvedValue([QUESTION])
      getTokenBalanceActionMock.mockResolvedValue(42)
      getReplyPendingActionMock.mockResolvedValue(true)
    }

    async function openPending(): Promise<void> {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      // The poll starts in an effect React may run after the surface shows (a
      // loaded run): wait until its interval is set, so no advance precedes it.
      // vi.waitFor keeps real timers, so it never counts as one of them.
      if (awaiting() === 'true') await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
    }

    function awaiting(): string | null {
      return screen.getByTestId('cs-awaiting-reply').textContent
    }

    async function pollTimes(count: number): Promise<void> {
      await act(async () => {
        vi.advanceTimersByTime(REPLY_POLL_INTERVAL_MS * count)
      })
    }

    beforeEach(() => {
      // Only the poll's interval is faked: RTL's waitFor keeps real timeouts.
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('hands its ChatSurface the pending reply, so no second turn can start', async () => {
      pendingLatest()
      await openPending()
      expect(awaiting()).toBe('true')
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('1')
    })

    it('pauses the re-reads while the tab is hidden and resumes when it shows again', async () => {
      const visibility = vi.spyOn(document, 'visibilityState', 'get')
      try {
        pendingLatest()
        await openPending()
        visibility.mockReturnValue('hidden')
        await pollTimes(3)
        expect(getReplyPendingActionMock).not.toHaveBeenCalled()
        visibility.mockReturnValue('visible')
        await pollTimes(1)
        expect(getReplyPendingActionMock).toHaveBeenCalledTimes(1)
        // A hidden tick does not use up the poll limit.
        visibility.mockReturnValue('hidden')
        await pollTimes(REPLY_POLL_LIMIT)
        expect(awaiting()).toBe('true')
      } finally {
        visibility.mockRestore()
      }
    })

    it('waits for nothing when no reply is pending, and never polls', async () => {
      getLatestConversationMock.mockResolvedValue({
        id: 'conv-1',
        title: 'Trip planning',
        model: 'sonnet',
        replyPending: false,
      })
      await openPending()
      expect(awaiting()).toBe('false')
      await pollTimes(3)
      expect(getReplyPendingActionMock).not.toHaveBeenCalled()
    })

    it('re-reads the conversation every interval while the reply is pending', async () => {
      pendingLatest()
      await openPending()
      await pollTimes(1)
      expect(getReplyPendingActionMock).toHaveBeenCalledTimes(1)
      expect(getReplyPendingActionMock).toHaveBeenCalledWith('conv-1')
      await pollTimes(2)
      expect(getReplyPendingActionMock).toHaveBeenCalledTimes(3)
      expect(awaiting()).toBe('true')
      // The history is only re-read once the turn is over.
      expect(getConversationMessagesActionMock).toHaveBeenCalledTimes(1)
    })

    it('takes the stored reply and the charged balance once it lands, then stops', async () => {
      pendingLatest()
      await openPending()
      getReplyPendingActionMock.mockResolvedValue(false)
      getConversationMessagesActionMock.mockResolvedValue([QUESTION, REPLY])
      getTokenBalanceActionMock.mockResolvedValue(30)
      await pollTimes(1)
      await waitFor(() => expect(awaiting()).toBe('false'))
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('2')
      expect(screen.getByTestId('cs-token-balance')).toHaveTextContent('30')
      // Re-read after the lock read, so the reply that freed it is in them.
      expect(getConversationMessagesActionMock).toHaveBeenLastCalledWith('conv-1')
      expect(getReplyPendingActionMock.mock.invocationCallOrder.at(-1)).toBeLessThan(
        getConversationMessagesActionMock.mock.invocationCallOrder.at(-1)!,
      )
      await pollTimes(3)
      expect(getReplyPendingActionMock).toHaveBeenCalledTimes(1)
    })

    // A refused, failed or cut turn stores no reply: the history still ends on
    // the question, and ChatSurface offers Retry on it, as on /chat.
    it('stops waiting when the turn ended with no reply', async () => {
      pendingLatest()
      await openPending()
      getReplyPendingActionMock.mockResolvedValue(false)
      await pollTimes(1)
      await waitFor(() => expect(awaiting()).toBe('false'))
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('1')
    })

    it('gives up after the poll limit, as /chat does, and shows what is stored', async () => {
      pendingLatest()
      await openPending()
      await pollTimes(REPLY_POLL_LIMIT - 1)
      expect(awaiting()).toBe('true')
      getConversationMessagesActionMock.mockResolvedValue([QUESTION, REPLY])
      await pollTimes(1)
      await waitFor(() => expect(awaiting()).toBe('false'))
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('2')
      await pollTimes(3)
      expect(getReplyPendingActionMock).toHaveBeenCalledTimes(REPLY_POLL_LIMIT)
    })

    it('keeps waiting through a read that fails, and takes the reply on the next', async () => {
      pendingLatest()
      await openPending()
      getReplyPendingActionMock.mockRejectedValueOnce(new Error('network'))
      await pollTimes(1)
      expect(awaiting()).toBe('true')
      getReplyPendingActionMock.mockResolvedValue(false)
      getConversationMessagesActionMock.mockResolvedValue([QUESTION, REPLY])
      await pollTimes(1)
      await waitFor(() => expect(awaiting()).toBe('false'))
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('2')
    })

    it('hands a re-read refused signed out to the signed-out notice', async () => {
      pendingLatest()
      await openPending()
      getReplyPendingActionMock.mockRejectedValueOnce(SIGNED_OUT)
      await pollTimes(1)
      await vi.waitFor(() =>
        expect(noticeSignedOutMock).toHaveBeenCalledExactlyOnceWith(SIGNED_OUT),
      )
    })

    it('stops waiting at the limit even when the last read fails', async () => {
      pendingLatest()
      await openPending()
      await pollTimes(REPLY_POLL_LIMIT - 1)
      getReplyPendingActionMock.mockRejectedValueOnce(new Error('network'))
      await pollTimes(1)
      await waitFor(() => expect(awaiting()).toBe('false'))
    })

    it('stops polling when the panel closes, and asks again on reopen', async () => {
      pendingLatest()
      await openPending()
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      await pollTimes(3)
      expect(getReplyPendingActionMock).not.toHaveBeenCalled()
      openFab()
      await screen.findByTestId('chat-surface')
      expect(awaiting()).toBe('true')
      expect(getLatestConversationMock).toHaveBeenCalledTimes(2)
    })

    it('stops polling on a /chat route, where the popup renders nothing', async () => {
      pendingLatest()
      const { rerender } = render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      mockPathname = '/chat/conv-1'
      rerender(<ChatPopup />)
      expect(vi.getTimerCount()).toBe(0)
      await pollTimes(3)
      expect(getReplyPendingActionMock).not.toHaveBeenCalled()
    })

    it('ignores a read that lands after the panel closed', async () => {
      pendingLatest()
      await openPending()
      let answer: (pending: boolean) => void = () => {}
      getReplyPendingActionMock.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          answer = resolve
        }),
      )
      await pollTimes(1)
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      await act(async () => {
        answer(false)
      })
      expect(getConversationMessagesActionMock).toHaveBeenCalledTimes(1)
    })

    it('a New chat stops waiting for the old conversation', async () => {
      pendingLatest()
      await openPending()
      fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
      expect(awaiting()).toBe('false')
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('none')
      await pollTimes(3)
      expect(getReplyPendingActionMock).not.toHaveBeenCalled()
    })

    it('keeps the old history out of a New chat started while it loads', async () => {
      pendingLatest()
      await openPending()
      getReplyPendingActionMock.mockResolvedValueOnce(false)
      let deliver: (messages: readonly unknown[]) => void = () => {}
      getConversationMessagesActionMock.mockReturnValueOnce(
        new Promise((resolve) => {
          deliver = resolve
        }),
      )
      await pollTimes(1)
      fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
      await act(async () => {
        deliver([QUESTION, REPLY])
      })
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('none')
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('0')
      expect(awaiting()).toBe('false')
    })
  })

  describe('a New chat started while the latest conversation loads (#179)', () => {
    it('is not overwritten by the late response', async () => {
      let deliverLatest: (latest: unknown) => void = () => {}
      getLatestConversationMock.mockReturnValueOnce(
        new Promise((resolve) => {
          deliverLatest = resolve
        }),
      )
      render(<ChatPopup />)
      openFab()
      fireEvent.click(await screen.findByRole('button', { name: 'New chat' }))
      await act(async () => {
        deliverLatest({ id: 'old', title: 'Old chat', model: 'opus', replyPending: true })
      })
      await screen.findByTestId('chat-surface')
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('none')
      expect(screen.getByTestId('chat-popup-title')).toHaveTextContent('Untitled')
      expect(screen.getByTestId('popup-model-value')).toHaveTextContent('sonnet')
      expect(screen.getByTestId('cs-awaiting-reply')).toHaveTextContent('false')
      expect(getConversationMessagesActionMock).not.toHaveBeenCalledWith('old')
    })

    it('still shows the composer, since the balance that arrives late is applied', async () => {
      let deliverBalance: (balance: number) => void = () => {}
      getTokenBalanceActionMock.mockReturnValueOnce(
        new Promise((resolve) => {
          deliverBalance = resolve
        }),
      )
      render(<ChatPopup />)
      openFab()
      fireEvent.click(await screen.findByRole('button', { name: 'New chat' }))
      await screen.findByTestId('chat-surface')
      await act(async () => {
        deliverBalance(50)
      })
      expect(screen.getByRole('textbox', { name: 'Message Cy' })).toBeInTheDocument()
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message Cy' })).toHaveFocus())
    })

    // The next getLatestConversation call stays pending until the returned function delivers it.
    function deferLatest(): (latest: unknown) => void {
      let deliver: (latest: unknown) => void = () => {}
      getLatestConversationMock.mockReturnValueOnce(
        new Promise((resolve) => {
          deliver = resolve
        }),
      )
      return (latest) => deliver(latest)
    }

    function composer(): HTMLElement {
      return screen.getByRole('textbox', { name: 'Message Cy' })
    }

    it('keeps a draft typed in a New chat made during a reopen load', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByRole('textbox', { name: 'Message Cy' })
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      const deliver = deferLatest()
      openFab()
      fireEvent.click(await screen.findByRole('button', { name: 'New chat' }))
      fireEvent.change(await screen.findByRole('textbox', { name: 'Message Cy' }), {
        target: { value: 'hello' },
      })
      const mounts = chatSurfaceMountCount
      await act(async () => {
        deliver(null)
      })
      expect(chatSurfaceMountCount).toBe(mounts)
      expect(composer()).toHaveValue('hello')
    })

    it('keeps the draft and the newer balance when a load from before a reopen lands last', async () => {
      getTokenBalanceActionMock.mockResolvedValueOnce(10).mockResolvedValueOnce(30)
      const deliverOld = deferLatest()
      render(<ChatPopup />)
      openFab()
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      openFab()
      fireEvent.change(await screen.findByRole('textbox', { name: 'Message Cy' }), {
        target: { value: 'hi' },
      })
      expect(screen.getByTestId('cs-token-balance')).toHaveTextContent('30')
      // This surface is drawn when the load answers, outside act, so on a busy machine
      // its composer can be found before the passive effect that counts its mount.
      await waitFor(() => expect(chatSurfaceMountCount).toBe(1))
      const mounts = chatSurfaceMountCount
      await act(async () => {
        deliverOld(null)
      })
      expect(chatSurfaceMountCount).toBe(mounts)
      expect(composer()).toHaveValue('hi')
      expect(screen.getByTestId('cs-token-balance')).toHaveTextContent('30')
    })

    it('does not remount a New chat that already sent its first turn', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByRole('textbox', { name: 'Message Cy' })
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      const deliver = deferLatest()
      openFab()
      fireEvent.click(await screen.findByRole('button', { name: 'New chat' }))
      fireEvent.click(await screen.findByRole('button', { name: 'ensure' }))
      await waitFor(() =>
        expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('new-conv'),
      )
      const mounts = chatSurfaceMountCount
      await act(async () => {
        deliver(null)
      })
      expect(chatSurfaceMountCount).toBe(mounts)
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('new-conv')
    })

    it('keeps the loading state up when a load from before a reopen lands before the newer one', async () => {
      const deliverOld = deferLatest()
      render(<ChatPopup />)
      openFab()
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      const deliverNew = deferLatest()
      openFab()
      await act(async () => {
        deliverOld(null)
      })
      expect(screen.getByText('Loading chat')).toBeInTheDocument()
      expect(screen.queryByTestId('chat-surface')).not.toBeInTheDocument()
      await act(async () => {
        deliverNew(null)
      })
      expect(await screen.findByTestId('chat-surface')).toBeInTheDocument()
    })
  })

  describe('a New chat started while the latest messages load (#179)', () => {
    it('keeps the late messages out of it', async () => {
      getLatestConversationMock.mockResolvedValue({
        id: 'old',
        title: 'Old chat',
        model: 'opus',
        replyPending: false,
      })
      let deliverMessages: (messages: readonly unknown[]) => void = () => {}
      getConversationMessagesActionMock.mockReturnValueOnce(
        new Promise((resolve) => {
          deliverMessages = resolve
        }),
      )
      render(<ChatPopup />)
      openFab()
      await waitFor(() => expect(getConversationMessagesActionMock).toHaveBeenCalledWith('old'))
      fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
      await act(async () => {
        deliverMessages([{ id: 'm1' }])
      })
      expect(screen.getByTestId('cs-conversation-id')).toHaveTextContent('none')
      expect(screen.getByTestId('cs-message-count')).toHaveTextContent('0')
    })
  })

  describe('expand', () => {
    it('pushes to the existing conversation route and closes the panel', async () => {
      getLatestConversationMock.mockResolvedValue({ id: 'conv-1', title: 'Trip planning' })

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      fireEvent.click(screen.getByRole('button', { name: 'Expand to full chat' }))

      await waitFor(() => {
        expect(pushMock).toHaveBeenCalledWith('/chat/conv-1')
      })
      expect(createConversationMock).not.toHaveBeenCalled()
      expect(screen.queryByTestId('chat-surface')).not.toBeInTheDocument()
    })

    it('creates a conversation first when none exists, then pushes and closes', async () => {
      getLatestConversationMock.mockResolvedValue(null)
      createConversationMock.mockResolvedValue({ id: 'created-1' })

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      fireEvent.click(screen.getByRole('button', { name: 'Expand to full chat' }))

      await waitFor(() => {
        expect(createConversationMock).toHaveBeenCalledWith('general', 'sonnet')
        expect(pushMock).toHaveBeenCalledWith('/chat/created-1')
      })
      expect(screen.queryByTestId('chat-surface')).not.toBeInTheDocument()
    })
  })

  describe('expand handoff of pending proposals', () => {
    const KEY_CONV_1 = 'chat-pending-proposals:conv-1'

    async function openWithConversation(): Promise<void> {
      getLatestConversationMock.mockResolvedValue({ id: 'conv-1', title: 'Trip planning' })
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
    }

    it('writes the pending proposal to sessionStorage under the conversation id on expand', async () => {
      await openWithConversation()

      fireEvent.click(screen.getByRole('button', { name: 'propose-a' }))
      fireEvent.click(screen.getByRole('button', { name: 'Expand to full chat' }))

      await waitFor(() => {
        expect(pushMock).toHaveBeenCalledWith('/chat/conv-1')
      })
      expect(JSON.parse(window.sessionStorage.getItem(KEY_CONV_1) as string)).toEqual([PROPOSAL_A])
    })

    it('carries every still-pending proposal', async () => {
      await openWithConversation()

      fireEvent.click(screen.getByRole('button', { name: 'propose-a' }))
      fireEvent.click(screen.getByRole('button', { name: 'propose-b' }))
      fireEvent.click(screen.getByRole('button', { name: 'Expand to full chat' }))

      await waitFor(() => {
        expect(pushMock).toHaveBeenCalled()
      })
      expect(JSON.parse(window.sessionStorage.getItem(KEY_CONV_1) as string)).toEqual([
        PROPOSAL_A,
        PROPOSAL_B,
      ])
    })

    it('does not carry a proposal resolved before expand', async () => {
      await openWithConversation()

      fireEvent.click(screen.getByRole('button', { name: 'propose-a' }))
      fireEvent.click(screen.getByRole('button', { name: 'propose-b' }))
      fireEvent.click(screen.getByRole('button', { name: 'resolve-a' }))
      fireEvent.click(screen.getByRole('button', { name: 'Expand to full chat' }))

      await waitFor(() => {
        expect(pushMock).toHaveBeenCalled()
      })
      expect(JSON.parse(window.sessionStorage.getItem(KEY_CONV_1) as string)).toEqual([PROPOSAL_B])
    })

    it('writes nothing when no proposal is pending', async () => {
      await openWithConversation()

      fireEvent.click(screen.getByRole('button', { name: 'Expand to full chat' }))

      await waitFor(() => {
        expect(pushMock).toHaveBeenCalled()
      })
      expect(window.sessionStorage.getItem(KEY_CONV_1)).toBeNull()
    })

    it('carries an undecided habit with its series id, beside an event', async () => {
      await openWithConversation()
      fireEvent.click(screen.getByRole('button', { name: 'propose-a' }))
      fireEvent.click(screen.getByRole('button', { name: 'propose-habit' }))
      fireEvent.click(screen.getByRole('button', { name: 'Expand to full chat' }))
      await waitFor(() => expect(pushMock).toHaveBeenCalled())
      expect(readPendingProposals('conv-1')).toEqual([PROPOSAL_A, HABIT])
    })

    it('does not carry a habit decided before expand', async () => {
      await openWithConversation()
      fireEvent.click(screen.getByRole('button', { name: 'propose-habit' }))
      fireEvent.click(screen.getByRole('button', { name: 'decide-habit' }))
      fireEvent.click(screen.getByRole('button', { name: 'Expand to full chat' }))
      await waitFor(() => expect(pushMock).toHaveBeenCalled())
      expect(readPendingProposals('conv-1')).toEqual([])
    })
  })

  describe('close', () => {
    it('closes the panel and shows the fab again', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      expect(screen.queryByTestId('chat-surface')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Open Cy' })).toBeInTheDocument()
    })
  })

  describe('focus', () => {
    function composer(): HTMLElement {
      return screen.getByRole('textbox', { name: 'Message Cy' })
    }

    function fab(): HTMLElement {
      return screen.getByRole('button', { name: 'Open Cy' })
    }

    it('moves focus into the composer once the panel has loaded', async () => {
      render(<ChatPopup />)
      fab().focus()
      openFab()
      await screen.findByTestId('chat-surface')
      await waitFor(() => expect(composer()).toHaveFocus())
    })

    it('opens and closes when no HTML element had focus', async () => {
      const active = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(null)
      render(<ChatPopup />)
      act(() => {
        window.dispatchEvent(new CustomEvent('open-chat'))
      })
      active.mockRestore()
      await screen.findByTestId('chat-surface')
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      await waitFor(() => expect(fab()).toHaveFocus())
    })

    it('moves focus into the composer when opened by an open-chat event', async () => {
      render(<ChatPopup />)
      act(() => {
        window.dispatchEvent(new CustomEvent('open-chat'))
      })
      await screen.findByTestId('chat-surface')
      await waitFor(() => expect(composer()).toHaveFocus())
    })

    it('focuses the composer by its label, not the first textarea in the panel (#141)', async () => {
      render(<ChatPopup />)
      act(() => {
        window.dispatchEvent(new CustomEvent('open-chat', { detail: { prefill: 'decoy' } }))
      })
      await screen.findByTestId('chat-surface')
      expect(screen.getByRole('textbox', { name: 'Not the composer' })).toBeInTheDocument()
      await waitFor(() => expect(composer()).toHaveFocus())
    })

    it('focuses Close, which opens no tooltip, when there is no composer (no tokens left)', async () => {
      getTokenBalanceActionMock.mockResolvedValue(0)
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(screen.queryByRole('textbox', { name: 'Message Cy' })).not.toBeInTheDocument()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Close panel' })).toHaveFocus())
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    })

    it('leaves focus on New chat when there is no composer, so a second press closes nothing', async () => {
      getTokenBalanceActionMock.mockResolvedValue(0)
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      const newChat = screen.getByRole('button', { name: 'New chat' })
      newChat.focus()
      fireEvent.click(newChat)
      expect(newChat).toHaveFocus()
    })

    it('returns focus to the fab when the panel is closed with its close button', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      expect(fab()).toHaveFocus()
    })

    it('returns focus to the fab when the panel is closed with Escape', async () => {
      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      await waitFor(() => expect(composer()).toHaveFocus())
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByTestId('chat-surface')).not.toBeInTheDocument()
      expect(fab()).toHaveFocus()
    })

    it('does not take focus on mount while the panel has never been opened', () => {
      const outside = document.createElement('input')
      document.body.appendChild(outside)
      outside.focus()
      render(<ChatPopup />)
      expect(outside).toHaveFocus()
      outside.remove()
    })
  })

  describe('open-chat event', () => {
    it('opens the panel and passes detail.prefill through to ChatSurface', async () => {
      render(<ChatPopup />)
      act(() => {
        window.dispatchEvent(
          new CustomEvent('open-chat', { detail: { prefill: 'Reschedule my afternoon' } }),
        )
      })
      await screen.findByTestId('chat-surface')
      expect(screen.getByTestId('cs-prefill')).toHaveTextContent('Reschedule my afternoon')
    })

    it('opens the panel when the event has no detail (null-safe)', async () => {
      render(<ChatPopup />)
      act(() => {
        window.dispatchEvent(new CustomEvent('open-chat'))
      })
      await screen.findByTestId('chat-surface')
      expect(screen.getByTestId('cs-prefill')).toHaveTextContent('none')
    })

    it('adds the listener on mount and removes it on unmount', () => {
      const addSpy = vi.spyOn(window, 'addEventListener')
      const removeSpy = vi.spyOn(window, 'removeEventListener')

      const { unmount } = render(<ChatPopup />)
      expect(addSpy).toHaveBeenCalledWith('open-chat', expect.any(Function))
      const handler = addSpy.mock.calls.find(([type]) => type === 'open-chat')?.[1]

      unmount()
      expect(removeSpy).toHaveBeenCalledWith('open-chat', handler)

      addSpy.mockRestore()
      removeSpy.mockRestore()
    })
  })

  describe('model tier', () => {
    it('seeds the model selector from the latest conversation model', async () => {
      getLatestConversationMock.mockResolvedValue({
        id: 'conv-1',
        title: 'Trip planning',
        model: 'opus',
      })

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      expect(screen.getByTestId('popup-model-value')).toHaveTextContent('opus')
    })

    it('defaults the model selector to sonnet when no conversation exists', async () => {
      getLatestConversationMock.mockResolvedValue(null)

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      expect(screen.getByTestId('popup-model-value')).toHaveTextContent('sonnet')
    })

    it('persists the model via setConversationModel when a conversation exists', async () => {
      getLatestConversationMock.mockResolvedValue({
        id: 'conv-1',
        title: 'Trip planning',
        model: 'sonnet',
      })

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      fireEvent.click(screen.getByTestId('popup-model-opus'))

      expect(screen.getByTestId('popup-model-value')).toHaveTextContent('opus')
      await waitFor(() => {
        expect(setConversationModelMock).toHaveBeenCalledWith('conv-1', 'opus')
      })
    })

    it('updates local state only pre-create, then bills the first send at that tier', async () => {
      getLatestConversationMock.mockResolvedValue(null)
      createConversationMock.mockResolvedValue({ id: 'lazy-1' })

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      fireEvent.click(screen.getByTestId('popup-model-opus'))
      expect(screen.getByTestId('popup-model-value')).toHaveTextContent('opus')
      expect(setConversationModelMock).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: 'ensure' }))

      await waitFor(() => {
        expect(createConversationMock).toHaveBeenCalledWith('general', 'opus')
      })
    })

    it('passes the selected tier when expand lazily creates a conversation', async () => {
      getLatestConversationMock.mockResolvedValue(null)
      createConversationMock.mockResolvedValue({ id: 'created-1' })

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      fireEvent.click(screen.getByTestId('popup-model-opus'))
      fireEvent.click(screen.getByRole('button', { name: 'Expand to full chat' }))

      await waitFor(() => {
        expect(createConversationMock).toHaveBeenCalledWith('general', 'opus')
      })
    })

    it('normalizes a legacy haiku conversation model to sonnet', async () => {
      getLatestConversationMock.mockResolvedValue({
        id: 'conv-1',
        title: 'Legacy chat',
        model: 'haiku',
      })

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')

      expect(screen.getByTestId('popup-model-value')).toHaveTextContent('sonnet')
    })

    it('re-seeds the model from a fresh load on reopen', async () => {
      getLatestConversationMock.mockResolvedValueOnce({
        id: 'conv-1',
        title: 'Trip planning',
        model: 'sonnet',
      })

      render(<ChatPopup />)
      openFab()
      await screen.findByTestId('chat-surface')
      expect(screen.getByTestId('popup-model-value')).toHaveTextContent('sonnet')

      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))

      getLatestConversationMock.mockResolvedValueOnce({
        id: 'conv-2',
        title: 'Updated title',
        model: 'opus',
      })

      openFab()
      await waitFor(() => {
        expect(screen.getByTestId('popup-model-value')).toHaveTextContent('opus')
      })
    })
  })

  describe('fab drag position', () => {
    const FAB_DEFAULT_X = 944
    const FAB_DEFAULT_Y = 688
    const SUB_THRESHOLD_X = 946
    const PAST_THRESHOLD_X = 500
    const PAST_THRESHOLD_Y = 400

    function fabWrapper(): HTMLElement {
      return screen.getByTestId('chat-fab-wrapper')
    }

    it('opens the panel when a sub-threshold pointer release is followed by the browser click', async () => {
      render(<ChatPopup />)
      fireEvent.pointerDown(fabWrapper(), {
        clientX: FAB_DEFAULT_X,
        clientY: FAB_DEFAULT_Y,
        pointerId: 1,
      })
      fireEvent.pointerMove(fabWrapper(), {
        clientX: SUB_THRESHOLD_X,
        clientY: FAB_DEFAULT_Y,
        pointerId: 1,
      })
      fireEvent.pointerUp(fabWrapper(), {
        clientX: SUB_THRESHOLD_X,
        clientY: FAB_DEFAULT_Y,
        pointerId: 1,
      })
      // Real browsers always fire a trailing `click` after pointerup; jsdom/happy-dom do not
      // synthesize it automatically, so the test dispatches it explicitly.
      fireEvent.click(screen.getByRole('button', { name: 'Open Cy' }))

      await screen.findByTestId('chat-surface')
    })

    it('does not open the panel when the trailing click follows a past-threshold drag', () => {
      render(<ChatPopup />)
      fireEvent.pointerDown(fabWrapper(), {
        clientX: FAB_DEFAULT_X,
        clientY: FAB_DEFAULT_Y,
        pointerId: 1,
      })
      fireEvent.pointerMove(fabWrapper(), {
        clientX: PAST_THRESHOLD_X,
        clientY: PAST_THRESHOLD_Y,
        pointerId: 1,
      })
      fireEvent.pointerUp(fabWrapper(), {
        clientX: PAST_THRESHOLD_X,
        clientY: PAST_THRESHOLD_Y,
        pointerId: 1,
      })
      fireEvent.click(screen.getByRole('button', { name: 'Open Cy' }))

      expect(screen.queryByTestId('chat-surface')).not.toBeInTheDocument()
    })

    it('keeps the default (no inline style) fab wrapper placement when no position is stored', () => {
      render(<ChatPopup />)
      expect(fabWrapper().style.left).toBe('')
      expect(fabWrapper().style.top).toBe('')
    })

    it('gives the fab a fixed position class when no position is stored', () => {
      render(<ChatPopup />)
      const fab = screen.getByRole('button', { name: 'Open Cy' })
      expect(fab).toHaveClass('fixed')
      expect(fab).not.toHaveClass('static')
    })

    it('gives the fab a static position class when a fab position is persisted', () => {
      window.localStorage.setItem('chat-fab-position', JSON.stringify({ edge: 'left', offset: 0 }))
      render(<ChatPopup />)
      const fab = screen.getByRole('button', { name: 'Open Cy' })
      expect(fab).toHaveClass('static')
      expect(fab).not.toHaveClass('fixed')
    })

    it('positions the fab wrapper from a persisted localStorage position', () => {
      window.localStorage.setItem('chat-fab-position', JSON.stringify({ corner: 'top-left' }))
      render(<ChatPopup />)
      // Left boundary = bar gap (no sidebar in the test DOM); top clears the topbar.
      expect(fabWrapper()).toHaveStyle({ position: 'fixed', left: '8px', top: '56px' })
    })

    it('keeps the default class-based right-6 bottom-6 panel placement when no position is stored', async () => {
      render(<ChatPopup />)
      openFab()
      const panel = await screen.findByTestId('chat-popup-panel')
      expect(panel).toHaveClass('right-6')
      expect(panel).toHaveClass('bottom-6')
      expect(panel.style.left).toBe('')
      expect(panel.style.top).toBe('')
    })

    it('anchors the open panel from a persisted fab position', async () => {
      window.localStorage.setItem('chat-fab-position', JSON.stringify({ corner: 'top-left' }))
      render(<ChatPopup />)
      openFab()
      const panel = await screen.findByTestId('chat-popup-panel')
      // Top-left anchored panel sits just clear of the topbar, never under it.
      expect(panel).toHaveStyle({ position: 'fixed', left: '8px', top: '56px' })
    })
  })

  describe('loading state', () => {
    it('shows a chat-shaped skeleton while fetching and hides it once loaded', async () => {
      let resolveLatest: (value: null) => void = () => {}
      getLatestConversationMock.mockReturnValue(
        new Promise<null>((resolve) => {
          resolveLatest = resolve
        }),
      )

      render(<ChatPopup />)
      openFab()

      expect(screen.getByText('Loading chat')).toBeInTheDocument()
      expect(screen.queryByTestId('chat-surface')).not.toBeInTheDocument()

      await act(async () => {
        resolveLatest(null)
      })

      await waitFor(() => {
        expect(screen.queryByText('Loading chat')).not.toBeInTheDocument()
      })
      expect(screen.getByTestId('chat-surface')).toBeInTheDocument()
    })
  })

  describe('phone width (the Cy tab replaces the fab)', () => {
    const PHONE_QUERY = '(width < 48rem)'
    const originalMatchMedia = window.matchMedia

    function stubPhone(matches: boolean): void {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query === PHONE_QUERY ? matches : false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia
    }

    afterEach(() => {
      window.matchMedia = originalMatchMedia
    })

    it('hides the fab wrapper below md so only the tab bar opens chat', () => {
      render(<ChatPopup />)
      expect(screen.getByTestId('chat-fab-wrapper')).toHaveClass('max-md:hidden')
    })

    it('gives the fab its own view-transition group, so no route skeleton paints over it', () => {
      render(<ChatPopup />)
      expect(screen.getByRole('button', { name: 'Open Cy' })).toHaveClass('vt-cy-chat-fab')
    })

    it('keeps New chat in the options menu, with no header button of its own', async () => {
      stubPhone(true)
      render(<ChatPopup />)
      act(() => {
        window.dispatchEvent(new CustomEvent('open-chat'))
      })
      await screen.findByTestId('chat-surface')
      const newChat = screen.getByRole('button', { name: 'New chat' })
      expect(screen.getAllByRole('button', { name: 'New chat' })).toHaveLength(1)
      expect(screen.getByTestId('popup-options-menu')).toContainElement(newChat)
    })

    it('server-renders the desktop shape (fab present) whatever the width', () => {
      stubPhone(true)
      expect(renderToString(<ChatPopup />)).toContain('Open Cy')
    })

    it('lifts the open panel above the tab bar clearance (bar and safe-area inset)', async () => {
      stubPhone(true)
      window.localStorage.setItem('chat-fab-position', JSON.stringify({ corner: 'top-left' }))
      render(<ChatPopup />)
      act(() => {
        window.dispatchEvent(new CustomEvent('open-chat'))
      })
      const panel = await screen.findByTestId('chat-popup-panel')
      expect(panel.className).toContain('max-md:bottom-[calc(var(--tab-bar-clearance)+0.5rem)]')
      // The stored desktop corner must not override the phone placement inline.
      expect(panel.style.top).toBe('')
      expect(panel.style.left).toBe('')
    })

    it('returns focus to the element that opened it when the fab is hidden', async () => {
      stubPhone(true)
      render(
        <>
          <button>tab opener</button>
          <ChatPopup />
        </>,
      )
      const opener = screen.getByRole('button', { name: 'tab opener' })
      opener.focus()
      act(() => {
        window.dispatchEvent(new CustomEvent('open-chat'))
      })
      await screen.findByTestId('chat-surface')
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message Cy' })).toHaveFocus())
      fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
      expect(opener).toHaveFocus()
    })

    it('does not pull focus back into the composer when the width crosses md while open', async () => {
      const listeners: Array<() => void> = []
      let phone = true
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query === PHONE_QUERY ? phone : false
        },
        media: query,
        addEventListener: (_: string, fn: () => void) => listeners.push(fn),
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia
      render(<ChatPopup />)
      act(() => {
        window.dispatchEvent(new CustomEvent('open-chat'))
      })
      await screen.findByTestId('chat-surface')
      const close = screen.getByRole('button', { name: 'Close panel' })
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message Cy' })).toHaveFocus())
      close.focus()
      phone = false
      act(() => listeners.forEach((notify) => notify()))
      expect(close).toHaveFocus()
    })
  })
})
