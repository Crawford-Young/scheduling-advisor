import * as React from 'react'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { FullPageChatLayout } from './full-page-chat-layout'
import type { ConversationRow } from '@/server/queries/conversations'
import type { ConversationMessage } from '@/server/queries/conversations'
import type { AppEvent, EventProposal, CreatedEvent } from './tool-result-renderer'
import type { ScheduleState } from './schedule-panel'
import type { ModelTier } from '@/lib/chat/model-tiers'

const pushMock = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}))

vi.mock('@/components/chat/chat-header', () => ({
  ChatHeader: ({
    title,
    onBack,
    model,
    onModelChange,
  }: {
    title: string | null
    onBack: () => void
    model: string
    onModelChange: (tier: string) => void
  }) => (
    <div data-testid="chat-header" data-model={model}>
      <button onClick={onBack}>back</button>
      <button onClick={() => onModelChange('opus')}>change-model</button>
      {title}
    </div>
  ),
}))

const setConversationModelMock = vi.fn()
const createConversationMock = vi.fn()

vi.mock('@/server/actions/conversations', () => ({
  setConversationModel: (id: string, model: string) => setConversationModelMock(id, model),
  createConversation: (type: string, model?: string) => createConversationMock(type, model),
}))

let capturedInitialBalance: number | undefined
let capturedInitialMessages: readonly ConversationMessage[] | undefined
let capturedOnScheduleUpdate: ((weekStart: string, events: readonly AppEvent[]) => void) | undefined
let capturedOnItemConfirmed:
  | ((action: string, entityType: 'habit' | 'goal' | 'event', date?: string, time?: string) => void)
  | undefined
let capturedOnEventProposed: ((proposal: EventProposal) => void) | undefined
let capturedOnEventResolved:
  | ((toolCallId: string, outcome: 'confirmed' | 'denied', created?: CreatedEvent) => void)
  | undefined
let capturedCarriedProposals: readonly EventProposal[] | undefined
let capturedOnTitleGenerated: ((title: string) => void) | undefined
let capturedOnEnsureConversation: (() => Promise<{ id: string }>) | undefined
let capturedSignupDeal: { readonly label: string; readonly tokens: number } | null | undefined
let chatSurfaceMounts = 0

vi.mock('@/components/chat/chat-surface', () => ({
  ChatSurface: ({
    conversation,
    initialMessages,
    initialTokenBalance,
    onScheduleUpdate,
    onItemConfirmed,
    onEventProposed,
    onEventResolved,
    carriedProposals,
    inlineDayPreview,
    onTitleGenerated,
    onEnsureConversation,
    signupDeal,
    prefill,
    emptyState,
  }: {
    conversation: { id: string; title: string | null } | null
    initialMessages: readonly ConversationMessage[]
    initialTokenBalance: number
    onScheduleUpdate?: (weekStart: string, events: readonly AppEvent[]) => void
    onItemConfirmed?: (
      action: string,
      entityType: 'habit' | 'goal' | 'event',
      date?: string,
      time?: string,
    ) => void
    onEventProposed?: (proposal: EventProposal) => void
    onEventResolved?: (
      toolCallId: string,
      outcome: 'confirmed' | 'denied',
      created?: CreatedEvent,
    ) => void
    carriedProposals?: readonly EventProposal[]
    inlineDayPreview?: boolean
    onTitleGenerated?: (title: string) => void
    onEnsureConversation?: () => Promise<{ id: string }>
    signupDeal?: { readonly label: string; readonly tokens: number } | null
    prefill?: string
    emptyState?: React.ReactNode
  }) => {
    capturedSignupDeal = signupDeal
    capturedOnTitleGenerated = onTitleGenerated
    capturedOnEnsureConversation = onEnsureConversation
    React.useEffect(() => {
      chatSurfaceMounts += 1
    }, [])
    capturedInitialBalance = initialTokenBalance
    capturedInitialMessages = initialMessages
    capturedOnScheduleUpdate = onScheduleUpdate
    capturedOnItemConfirmed = onItemConfirmed
    capturedOnEventProposed = onEventProposed
    capturedOnEventResolved = onEventResolved
    capturedCarriedProposals = carriedProposals
    return (
      <div
        data-testid="chat-surface"
        data-conversation-id={conversation?.id ?? 'null'}
        data-conversation-title={conversation?.title ?? 'null'}
        data-balance={initialTokenBalance}
        data-message-count={initialMessages.length}
        data-carried-count={carriedProposals?.length ?? 0}
        data-inline-preview={String(inlineDayPreview)}
        data-prefill={prefill ?? 'none'}
      >
        {emptyState}
      </div>
    )
  },
}))

let capturedScheduleState: ScheduleState | undefined
let capturedResyncToken: number | undefined

vi.mock('@/components/chat/schedule-panel', () => ({
  SchedulePanel: ({ state, resyncToken }: { state: ScheduleState; resyncToken?: number }) => {
    capturedScheduleState = state
    capturedResyncToken = resyncToken
    return (
      <div
        data-testid="schedule-panel"
        data-visible={state.visible}
        data-week-start={state.weekStart ?? 'viewer-current-week'}
        data-event-count={state.events.length}
        data-resync-token={resyncToken}
      />
    )
  },
}))

vi.mock('react-resizable-panels', () => ({
  Panel: ({
    children,
    id,
    minSize,
    defaultSize,
  }: {
    children: React.ReactNode
    id?: string
    minSize?: number
    defaultSize?: number
  }) => (
    <div data-testid="panel" data-id={id} data-min-size={minSize} data-default-size={defaultSize}>
      {children}
    </div>
  ),
  Group: ({
    children,
    defaultLayout,
  }: {
    children: React.ReactNode
    defaultLayout?: Record<string, number>
  }) => (
    <div data-testid="group" data-default-layout={JSON.stringify(defaultLayout)}>
      {children}
    </div>
  ),
  Separator: () => <div data-testid="resize-handle" />,
}))

const conversation: ConversationRow = {
  id: 'conv-1',
  type: 'general',
  model: 'sonnet',
  title: 'Test chat',
  createdAt: new Date(),
  updatedAt: new Date(),
  lastMessagePreview: '',
}

const initialMessages: ConversationMessage[] = [{ id: 'm1', role: 'user', content: 'Hi' }]

// Phone = below Tailwind's md (the schedule panel is `hidden md:flex` there).
const PHONE_QUERY = '(width < 48rem)'
let phoneWidth = false
const mediaListeners = new Set<() => void>()

function stubMatchMedia(): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === PHONE_QUERY ? phoneWidth : false,
    media: query,
    addEventListener: (_type: string, fn: () => void) => mediaListeners.add(fn),
    removeEventListener: (_type: string, fn: () => void) => mediaListeners.delete(fn),
  })) as unknown as typeof window.matchMedia
}

function resizeTo(phone: boolean): void {
  phoneWidth = phone
  act(() => mediaListeners.forEach((notify) => notify()))
}

describe('FullPageChatLayout', () => {
  beforeEach(() => {
    pushMock.mockClear()
    setConversationModelMock.mockClear()
    createConversationMock.mockReset()
    capturedOnEnsureConversation = undefined
    capturedInitialBalance = undefined
    capturedInitialMessages = undefined
    capturedOnScheduleUpdate = undefined
    capturedOnItemConfirmed = undefined
    capturedOnEventProposed = undefined
    capturedOnEventResolved = undefined
    capturedCarriedProposals = undefined
    capturedOnTitleGenerated = undefined
    chatSurfaceMounts = 0
    capturedScheduleState = undefined
    capturedResyncToken = undefined
    window.sessionStorage.clear()
    phoneWidth = false
    mediaListeners.clear()
    stubMatchMedia()
  })

  afterEach(() => vi.restoreAllMocks())

  function renderLayout(): void {
    render(
      <FullPageChatLayout
        conversation={conversation}
        initialMessages={initialMessages}
        tokenBalance={42}
      />,
    )
  }

  function localYmd(d: Date): string {
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }

  // Cy putting something on the week is what brings the schedule column in.
  function revealSchedule(): void {
    act(() => {
      capturedOnItemConfirmed?.('Morning Run', 'habit', '2026-06-02', '07:00')
    })
  }

  it('bounds both panels via minSize so a drag can never collapse either away', () => {
    renderLayout()
    revealSchedule()
    const [chatPanel, schedulePanel] = screen.getAllByTestId('panel')
    // minSize on both bounds the drag both ways: schedule's 25% floor caps chat
    // at 75%, chat's 40% floor caps schedule at 60% — no maxSize needed (maxSize
    // on both froze the drag entirely).
    // Percentage STRINGS, not bare numbers: v4 parses a bare number as pixels, so
    // '40' would be a 40px floor (chat drags basically closed).
    expect(chatPanel).toHaveAttribute('data-id', 'chat-panel')
    expect(chatPanel).toHaveAttribute('data-min-size', '40%')
    expect(schedulePanel).toHaveAttribute('data-id', 'schedule-panel')
    expect(schedulePanel).toHaveAttribute('data-min-size', '25%')
  })

  it('seeds a defaultLayout so the panels do not flash as slivers on load', () => {
    renderLayout()
    const group = screen.getByTestId('group')
    expect(group).toHaveAttribute(
      'data-default-layout',
      JSON.stringify({ 'chat-panel': 60, 'schedule-panel': 40 }),
    )
  })

  const proposal: EventProposal = {
    toolCallId: 'call-1',
    title: 'Dentist',
    date: '2026-06-03',
    start: '14:00',
    end: '15:00',
  }

  describe('carried proposal hydration', () => {
    const KEY_CONV_1 = 'chat-pending-proposals:conv-1'
    const carried: EventProposal = {
      toolCallId: 'call-1',
      title: 'Dentist',
      date: '2026-06-03',
      start: '14:00',
      end: '15:00',
    }

    it('hydrates carried proposals from sessionStorage and passes them to the left-panel ChatSurface', () => {
      window.sessionStorage.setItem(KEY_CONV_1, JSON.stringify([carried]))
      renderLayout()
      expect(capturedCarriedProposals).toEqual([carried])
      expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-carried-count', '1')
    })

    it('clears the sessionStorage key once hydrated (one-shot handoff)', () => {
      window.sessionStorage.setItem(KEY_CONV_1, JSON.stringify([carried]))
      renderLayout()
      expect(window.sessionStorage.getItem(KEY_CONV_1)).toBeNull()
    })

    it('passes no carried proposals when the key is absent', () => {
      renderLayout()
      expect(capturedCarriedProposals).toEqual([])
      expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-carried-count', '0')
    })

    it('ignores a key stored under a different conversation id', () => {
      window.sessionStorage.setItem('chat-pending-proposals:other', JSON.stringify([carried]))
      renderLayout()
      expect(capturedCarriedProposals).toEqual([])
      expect(window.sessionStorage.getItem('chat-pending-proposals:other')).not.toBeNull()
    })

    it('hydrates only once — a later conversation id change does not re-read the handoff', () => {
      window.sessionStorage.setItem(KEY_CONV_1, JSON.stringify([carried]))
      const { rerender } = render(
        <FullPageChatLayout
          conversation={conversation}
          initialMessages={initialMessages}
          tokenBalance={42}
        />,
      )
      expect(capturedCarriedProposals).toEqual([carried])

      // A second conversation's handoff must be left untouched once hydrated — the
      // ref guard short-circuits the re-run the deps change would otherwise trigger.
      const KEY_CONV_2 = 'chat-pending-proposals:conv-2'
      window.sessionStorage.setItem(KEY_CONV_2, JSON.stringify([carried]))
      rerender(
        <FullPageChatLayout
          conversation={{ ...conversation, id: 'conv-2' }}
          initialMessages={initialMessages}
          tokenBalance={42}
        />,
      )
      expect(capturedCarriedProposals).toEqual([carried])
      expect(window.sessionStorage.getItem(KEY_CONV_2)).not.toBeNull()
    })
  })

  it('renders chat header with title', () => {
    render(
      <FullPageChatLayout
        conversation={conversation}
        initialMessages={initialMessages}
        tokenBalance={42}
      />,
    )
    expect(screen.getByTestId('chat-header')).toHaveTextContent('Test chat')
  })

  describe('composition', () => {
    it('passes the conversation id and title to ChatSurface as data', () => {
      render(
        <FullPageChatLayout
          conversation={conversation}
          initialMessages={initialMessages}
          tokenBalance={42}
        />,
      )
      const surface = screen.getByTestId('chat-surface')
      expect(surface).toHaveAttribute('data-conversation-id', 'conv-1')
      expect(surface).toHaveAttribute('data-conversation-title', 'Test chat')
    })

    it('seeds ChatSurface with the initial balance and messages', () => {
      render(
        <FullPageChatLayout
          conversation={conversation}
          initialMessages={initialMessages}
          tokenBalance={42}
        />,
      )
      expect(capturedInitialBalance).toBe(42)
      expect(capturedInitialMessages).toBe(initialMessages)
    })

    it('hands ChatSurface the active signup deal for the top-up note', () => {
      const deal = { label: 'Launch week', tokens: 50 }
      render(
        <FullPageChatLayout
          conversation={conversation}
          initialMessages={initialMessages}
          tokenBalance={0}
          signupDeal={deal}
        />,
      )
      expect(capturedSignupDeal).toEqual(deal)
    })

    // cybond-specs#29: the server-built day reflection seeds the composer; the
    // user sends it themselves.
    it('hands ChatSurface a prefill for the composer', () => {
      render(
        <FullPageChatLayout
          conversation={conversation}
          initialMessages={[]}
          tokenBalance={5}
          prefill="Here is how my day went"
        />,
      )
      expect(screen.getByTestId('chat-surface')).toHaveAttribute(
        'data-prefill',
        'Here is how my day went',
      )
    })

    it('passes no prefill by default', () => {
      renderLayout()
      expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-prefill', 'none')
    })
  })

  // No empty "Schedule preview" column: the chat has the full width until Cy
  // shows a week or proposes a time (desktop too, not only phones).
  it('renders no schedule column or resize handle until Cy has something to show', () => {
    renderLayout()
    expect(screen.queryByTestId('schedule-panel')).not.toBeInTheDocument()
    expect(screen.queryByTestId('resize-handle')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('panel')).toHaveLength(1)
    expect(screen.getByTestId('panel')).toHaveAttribute('data-id', 'chat-panel')
  })

  it('brings the schedule column in beside the live chat without remounting it', () => {
    renderLayout()
    revealSchedule()
    expect(screen.getByTestId('schedule-panel')).toHaveAttribute('data-visible', 'true')
    expect(screen.getByTestId('resize-handle')).toBeInTheDocument()
    const [chatPanel] = screen.getAllByTestId('panel')
    expect(chatPanel).toHaveAttribute('data-id', 'chat-panel')
    expect(chatSurfaceMounts).toBe(1)
  })

  describe('model tier', () => {
    it('seeds the header with the conversation model', () => {
      render(
        <FullPageChatLayout
          conversation={{ ...conversation, model: 'opus' }}
          initialMessages={initialMessages}
          tokenBalance={42}
        />,
      )
      expect(screen.getByTestId('chat-header')).toHaveAttribute('data-model', 'opus')
    })

    it('optimistically sets the model and persists it on change', () => {
      render(
        <FullPageChatLayout
          conversation={conversation}
          initialMessages={initialMessages}
          tokenBalance={42}
        />,
      )
      expect(screen.getByTestId('chat-header')).toHaveAttribute('data-model', 'sonnet')

      fireEvent.click(screen.getByRole('button', { name: 'change-model' }))

      expect(screen.getByTestId('chat-header')).toHaveAttribute('data-model', 'opus')
      expect(setConversationModelMock).toHaveBeenCalledWith('conv-1', 'opus')
    })

    it('normalizes a legacy haiku conversation model to sonnet', () => {
      render(
        <FullPageChatLayout
          conversation={{ ...conversation, model: 'haiku' as ModelTier }}
          initialMessages={initialMessages}
          tokenBalance={42}
        />,
      )
      expect(screen.getByTestId('chat-header')).toHaveAttribute('data-model', 'sonnet')
    })
  })

  describe('a fresh chat (no conversation row yet)', () => {
    function renderFresh(): void {
      render(<FullPageChatLayout conversation={null} initialMessages={[]} tokenBalance={42} />)
    }

    it('hands ChatSurface no conversation, so nothing is created on render', () => {
      renderFresh()
      expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-conversation-id', 'null')
      expect(createConversationMock).not.toHaveBeenCalled()
    })

    // The general /chat page (URL only) reads as a new chat, never as an untitled conversation.
    it('heads the page "New chat"', () => {
      renderFresh()
      expect(screen.getByTestId('chat-header')).toHaveTextContent('New chat')
    })

    it('hands ChatSurface the empty-state extra (the recent conversations)', () => {
      render(
        <FullPageChatLayout
          conversation={null}
          initialMessages={[]}
          tokenBalance={42}
          emptyState={<p data-testid="empty-extra">Recent</p>}
        />,
      )
      expect(
        within(screen.getByTestId('chat-surface')).getByTestId('empty-extra'),
      ).toHaveTextContent('Recent')
    })

    it('creates the conversation lazily with the chosen tier and re-seeds the surface', async () => {
      createConversationMock.mockResolvedValue({ id: 'new-1' })
      renderFresh()
      fireEvent.click(screen.getByRole('button', { name: 'change-model' }))
      expect(setConversationModelMock).not.toHaveBeenCalled()

      let created: { id: string } | undefined
      await act(async () => {
        created = await capturedOnEnsureConversation!()
      })

      expect(created).toEqual({ id: 'new-1' })
      expect(createConversationMock).toHaveBeenCalledWith('general', 'opus')
      expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-conversation-id', 'new-1')
    })

    it('persists a later tier change against the created conversation', async () => {
      createConversationMock.mockResolvedValue({ id: 'new-1' })
      renderFresh()
      await act(async () => {
        await capturedOnEnsureConversation!()
      })
      fireEvent.click(screen.getByRole('button', { name: 'change-model' }))
      expect(setConversationModelMock).toHaveBeenCalledWith('new-1', 'opus')
    })

    it('reads no carried-proposal handoff', () => {
      renderFresh()
      expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-carried-count', '0')
    })

    it('still routes the header back button to Reflections', () => {
      renderFresh()
      fireEvent.click(screen.getByRole('button', { name: 'back' }))
      expect(pushMock).toHaveBeenCalledWith('/reflections')
    })
  })

  // The URL stays /chat after the first send, so a link to /chat is a
  // same-page navigation that keeps every client component mounted: without a
  // reset the user would still see the chat they just started.
  describe('a link to /chat on the general /chat page (URL only) starts another new chat', () => {
    /** A nav link as Next's <Link> renders it: it prevents the browser's own navigation. */
    function NavLink({
      href,
      target,
      children,
    }: {
      readonly href: string
      readonly target?: string
      readonly children?: React.ReactNode
    }): React.JSX.Element {
      return (
        <a href={href} target={target} onClick={(e) => e.preventDefault()}>
          {children ?? `nav ${href}`}
        </a>
      )
    }

    function renderStartedChat(
      links: React.ReactNode,
      row: ConversationRow | null = null,
    ): Promise<void> {
      createConversationMock.mockResolvedValue({ id: 'new-1' })
      render(
        <>
          {links}
          <FullPageChatLayout conversation={row} initialMessages={[]} tokenBalance={42} />
        </>,
      )
      if (row) return Promise.resolve()
      return act(async () => {
        await capturedOnEnsureConversation!()
        capturedOnTitleGenerated!('Plan my Tuesday')
      })
    }

    const surface = (): HTMLElement => screen.getByTestId('chat-surface')

    function expectStillStarted(): void {
      expect(surface()).toHaveAttribute('data-conversation-id', 'new-1')
      expect(chatSurfaceMounts).toBe(1)
    }

    it('remounts a fresh "New chat" when a link to /chat is clicked', async () => {
      await renderStartedChat(<NavLink href="/chat" />)
      expect(screen.getByTestId('chat-header')).toHaveTextContent('Plan my Tuesday')
      fireEvent.click(screen.getByRole('link', { name: 'nav /chat' }))
      expect(chatSurfaceMounts).toBe(2)
      expect(surface()).toHaveAttribute('data-conversation-id', 'null')
      expect(screen.getByTestId('chat-header')).toHaveTextContent('New chat')
    })

    it('drops the chosen tier and any schedule shown with the old chat', async () => {
      await renderStartedChat(<NavLink href="/chat" />)
      fireEvent.click(screen.getByRole('button', { name: 'change-model' }))
      revealSchedule()
      fireEvent.click(screen.getByRole('link', { name: 'nav /chat' }))
      expect(screen.getByTestId('chat-header')).toHaveAttribute('data-model', 'sonnet')
      expect(screen.queryByTestId('schedule-panel')).not.toBeInTheDocument()
    })

    it('resets from a click inside the link too (its icon or label)', async () => {
      await renderStartedChat(
        <NavLink href="/chat">
          <span>Cy</span>
        </NavLink>,
      )
      fireEvent.click(screen.getByText('Cy'))
      expect(surface()).toHaveAttribute('data-conversation-id', 'null')
    })

    it.each(['/chat/abc', '/calendar', 'https://example.com/chat'])(
      'keeps the chat for a link to %s',
      async (href) => {
        await renderStartedChat(<NavLink href={href} />)
        fireEvent.click(screen.getByRole('link', { name: `nav ${href}` }))
        expectStillStarted()
      },
    )

    it.each(['ctrlKey', 'metaKey', 'shiftKey', 'altKey'] as const)(
      'keeps the chat when the link opens elsewhere (%s)',
      async (modifier) => {
        await renderStartedChat(<NavLink href="/chat" />)
        fireEvent.click(screen.getByRole('link', { name: 'nav /chat' }), { [modifier]: true })
        expectStillStarted()
      },
    )

    it('keeps the chat for a middle click or a new-tab link', async () => {
      await renderStartedChat(<NavLink href="/chat" target="_blank" />)
      const link = screen.getByRole('link', { name: 'nav /chat' })
      fireEvent.click(link)
      fireEvent.click(link, { button: 1 })
      expectStillStarted()
    })

    it('keeps the chat for clicks that are not on a link', async () => {
      await renderStartedChat(<button type="button">elsewhere</button>)
      fireEvent.click(screen.getByRole('button', { name: 'elsewhere' }))
      fireEvent.click(document)
      expectStillStarted()
    })

    it('never resets an existing conversation (its own /chat/<id> page)', async () => {
      await renderStartedChat(<NavLink href="/chat" />, conversation)
      fireEvent.click(screen.getByRole('link', { name: 'nav /chat' }))
      expect(surface()).toHaveAttribute('data-conversation-id', 'conv-1')
      expect(chatSurfaceMounts).toBe(1)
    })
  })

  it('back button navigates to /reflections', () => {
    render(
      <FullPageChatLayout
        conversation={conversation}
        initialMessages={initialMessages}
        tokenBalance={42}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    expect(pushMock).toHaveBeenCalledWith('/reflections')
  })

  it('onScheduleUpdate from ChatSurface makes schedule panel visible', () => {
    renderLayout()
    const tokenBefore = capturedResyncToken
    act(() => {
      capturedOnScheduleUpdate?.('2026-06-02', [
        {
          id: 'e1',
          title: 'Run',
          start: '2026-06-02T07:00:00',
          end: '2026-06-02T08:00:00',
          type: 'habit',
        },
      ])
    })
    expect(screen.getByTestId('schedule-panel')).toHaveAttribute('data-visible', 'true')
    expect(screen.getByTestId('schedule-panel')).toHaveAttribute('data-event-count', '1')
    expect(capturedResyncToken).not.toBe(tokenBefore)
  })

  it('maps each AppEvent type to its calendar color', () => {
    renderLayout()
    act(() => {
      capturedOnScheduleUpdate?.('2026-06-02', [
        { id: 't', title: 'Task', start: 's', end: 'e', type: 'task' },
        { id: 'g', title: 'Goal', start: 's', end: 'e', type: 'goal' },
        { id: 'h', title: 'Habit', start: 's', end: 'e', type: 'habit' },
        { id: 'c', title: 'Cal', start: 's', end: 'e', type: 'calendar' },
      ])
    })
    const colors = (capturedScheduleState?.events ?? []).map((ev) => ev.color)
    expect(colors).toEqual(['blue', 'amber', 'green', 'default'])
  })

  it('onItemConfirmed from ChatSurface adds an event and reveals the panel', () => {
    renderLayout()
    const tokenBefore = capturedResyncToken
    act(() => {
      capturedOnItemConfirmed?.('Morning Run', 'habit', '2026-06-02', '07:00')
    })
    expect(screen.getByTestId('schedule-panel')).toHaveAttribute('data-event-count', '1')
    expect(screen.getByTestId('schedule-panel')).toHaveAttribute('data-visible', 'true')
    expect(capturedResyncToken).not.toBe(tokenBefore)
  })

  // A UTC date substring is the wrong day near midnight away from UTC; with no
  // week from a tool or proposal, the calendar picks the viewer's own week.
  it('reveals the panel on the viewer-local current week when no week was set', () => {
    renderLayout()
    act(() => {
      capturedOnItemConfirmed?.('Morning Run', 'habit', '2026-06-02', '07:00')
    })
    expect(screen.getByTestId('schedule-panel')).toHaveAttribute(
      'data-week-start',
      'viewer-current-week',
    )
  })

  it('onItemConfirmed with no date/time uses defaults', () => {
    render(
      <FullPageChatLayout
        conversation={conversation}
        initialMessages={initialMessages}
        tokenBalance={42}
      />,
    )
    act(() => {
      capturedOnItemConfirmed?.('Team standup', 'event')
    })
    expect(screen.getByTestId('schedule-panel')).toHaveAttribute('data-event-count', '1')
  })

  it("onItemConfirmed with no date uses today in the viewer's zone, not the UTC date", () => {
    const originalTz = process.env.TZ
    process.env.TZ = 'America/New_York'
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      // 21:30 on 3 December in New York is already 4 December in UTC.
      vi.setSystemTime(new Date('2026-12-04T02:30:00Z'))
      renderLayout()
      act(() => {
        capturedOnItemConfirmed?.('Team standup', 'event')
      })
      // The ghost's start is a local wall-clock string: midnight on the LOCAL date.
      expect(capturedScheduleState?.events[0]?.start).toBe('2026-12-03T00:00:00')
    } finally {
      vi.useRealTimers()
      process.env.TZ = originalTz
    }
  })

  describe('generated title', () => {
    it('shows the generated title in the header instead of "Untitled"', () => {
      render(
        <FullPageChatLayout
          conversation={{ ...conversation, title: null }}
          initialMessages={initialMessages}
          tokenBalance={42}
        />,
      )
      expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-conversation-title', 'null')

      act(() => capturedOnTitleGenerated?.('Plan my week'))

      expect(screen.getByTestId('chat-header')).toHaveTextContent('Plan my week')
      // The surface sees the title too, so it does not title the conversation again.
      expect(screen.getByTestId('chat-surface')).toHaveAttribute(
        'data-conversation-title',
        'Plan my week',
      )
    })
  })

  describe('inline day preview on phones (schedule panel hidden below md)', () => {
    function inlinePreview(): string | null {
      return screen.getByTestId('chat-surface').getAttribute('data-inline-preview')
    }

    it('shows the inline day preview on proposal cards at phone width', () => {
      phoneWidth = true
      renderLayout()
      expect(inlinePreview()).toBe('true')
    })

    it('leaves it to the schedule panel from md up', () => {
      renderLayout()
      expect(inlinePreview()).toBe('false')
    })

    it('follows the viewport across the md breakpoint', () => {
      renderLayout()
      resizeTo(true)
      expect(inlinePreview()).toBe('true')
      resizeTo(false)
      expect(inlinePreview()).toBe('false')
    })

    it('gives the chat the full width on phones: no schedule column, no resize handle', () => {
      // The library Panel puts className on an INNER div, so `hidden md:flex`
      // only blanked the schedule content and left its 40% column empty.
      phoneWidth = true
      renderLayout()
      expect(screen.queryByTestId('schedule-panel')).not.toBeInTheDocument()
      expect(screen.queryByTestId('resize-handle')).not.toBeInTheDocument()
      expect(screen.getAllByTestId('panel')).toHaveLength(1)
      expect(screen.getByTestId('panel')).toHaveAttribute('data-id', 'chat-panel')
    })

    it('keeps the live chat mounted when the viewport crosses md', () => {
      renderLayout()
      revealSchedule()
      expect(screen.getByTestId('schedule-panel')).toBeInTheDocument()
      resizeTo(true)
      expect(screen.queryByTestId('schedule-panel')).not.toBeInTheDocument()
      resizeTo(false)
      expect(screen.getByTestId('schedule-panel')).toBeInTheDocument()
      // Streaming messages and live proposal cards live in ChatSurface state.
      expect(chatSurfaceMounts).toBe(1)
    })

    it('hydrates a phone client over the server render without a mismatch', async () => {
      phoneWidth = true
      const ui = (
        <FullPageChatLayout
          conversation={conversation}
          initialMessages={initialMessages}
          tokenBalance={42}
        />
      )
      const html = renderToString(ui)
      // The server cannot know the width, so it renders the desktop shape.
      expect(html).toContain('data-inline-preview="false"')
      const container = document.createElement('div')
      container.innerHTML = html
      document.body.appendChild(container)
      const onRecoverableError = vi.fn()
      let root!: ReturnType<typeof hydrateRoot>
      await act(async () => {
        root = hydrateRoot(container, ui, { onRecoverableError })
      })
      expect(onRecoverableError).not.toHaveBeenCalled()
      expect(
        container
          .querySelector('[data-testid="chat-surface"]')
          ?.getAttribute('data-inline-preview'),
      ).toBe('true')
      act(() => root.unmount())
      container.remove()
    })
  })

  describe('event proposal ghost flow', () => {
    it('shows a violet ghost on the proposal week and bumps the resync token', () => {
      renderLayout()
      const tokenBefore = capturedResyncToken
      act(() => {
        capturedOnEventProposed?.(proposal)
      })

      const panel = screen.getByTestId('schedule-panel')
      expect(panel).toHaveAttribute('data-visible', 'true')
      expect(panel).toHaveAttribute('data-event-count', '1')

      // weekStart snaps to the Sunday of the proposal's date (local math).
      const sunday = new Date(2026, 5, 3)
      sunday.setDate(sunday.getDate() - sunday.getDay())
      expect(panel).toHaveAttribute('data-week-start', localYmd(sunday))

      const ghost = capturedScheduleState?.events[0]
      expect(ghost?.id).toBe('call-1')
      expect(ghost?.title).toBe('Dentist')
      expect(ghost?.color).toBe('violet')
      // Times are local-wall-clock ISO — matching the confirm path's client build.
      expect(ghost?.start).toBe(new Date(2026, 5, 3, 14, 0).toISOString())
      expect(ghost?.end).toBe(new Date(2026, 5, 3, 15, 0).toISOString())

      // The mocked-lib trap: assert the TOKEN bumped, not just the events prop.
      expect(capturedResyncToken).not.toBe(tokenBefore)
    })

    it('dedupes a repeated proposal notification with the same toolCallId to one ghost', () => {
      renderLayout()
      // Simulates the tool-result mount effect re-firing on each stream delta:
      // the same toolCallId is notified twice while the card is pending.
      act(() => {
        capturedOnEventProposed?.(proposal)
      })
      act(() => {
        capturedOnEventProposed?.(proposal)
      })

      expect(screen.getByTestId('schedule-panel')).toHaveAttribute('data-event-count', '1')
      const matching = (capturedScheduleState?.events ?? []).filter((e) => e.id === 'call-1')
      expect(matching).toHaveLength(1)
    })

    it('replaces the ghost with the created event on confirm and bumps the token', () => {
      renderLayout()
      act(() => {
        capturedOnEventProposed?.(proposal)
      })
      const tokenAfterPropose = capturedResyncToken

      const created: CreatedEvent = {
        id: 'row-9',
        title: 'Dentist',
        start: '2026-06-03T18:00:00.000Z',
        end: '2026-06-03T19:00:00.000Z',
      }
      act(() => {
        capturedOnEventResolved?.('call-1', 'confirmed', created)
      })

      expect(screen.getByTestId('schedule-panel')).toHaveAttribute('data-event-count', '1')
      const events = capturedScheduleState?.events ?? []
      expect(events.some((e) => e.id === 'call-1')).toBe(false)
      const real = events.find((e) => e.id === 'row-9')
      expect(real?.color).toBe('default')
      expect(real?.start).toBe('2026-06-03T18:00:00.000Z')
      expect(real?.end).toBe('2026-06-03T19:00:00.000Z')
      expect(capturedResyncToken).not.toBe(tokenAfterPropose)
    })

    it('keeps other scheduled events when a ghost is confirmed', () => {
      renderLayout()
      act(() => {
        capturedOnScheduleUpdate?.('2026-06-02', [
          {
            id: 'e1',
            title: 'Run',
            start: '2026-06-02T07:00:00',
            end: '2026-06-02T08:00:00',
            type: 'habit',
          },
        ])
      })
      act(() => {
        capturedOnEventProposed?.(proposal)
      })
      act(() => {
        capturedOnEventResolved?.('call-1', 'confirmed', {
          id: 'row-9',
          title: 'Dentist',
          start: '2026-06-03T18:00:00.000Z',
          end: '2026-06-03T19:00:00.000Z',
        })
      })

      const ids = (capturedScheduleState?.events ?? []).map((e) => e.id)
      expect(ids).toContain('e1')
      expect(ids).toContain('row-9')
      expect(ids).not.toContain('call-1')
    })

    it('drops the ghost on deny and bumps the token', () => {
      renderLayout()
      act(() => {
        capturedOnEventProposed?.(proposal)
      })
      const tokenAfterPropose = capturedResyncToken

      act(() => {
        capturedOnEventResolved?.('call-1', 'denied')
      })

      expect(screen.getByTestId('schedule-panel')).toHaveAttribute('data-event-count', '0')
      expect(capturedResyncToken).not.toBe(tokenAfterPropose)
    })

    // A confirmed recurring proposal resolves with no created row (the card never
    // hands on a series id), so no single-event chip may appear.
    it('drops the ghost and adds no chip when confirmed without a created row (series)', () => {
      renderLayout()
      act(() => {
        capturedOnEventProposed?.(proposal)
      })
      act(() => {
        capturedOnEventResolved?.('call-1', 'confirmed')
      })
      expect(screen.getByTestId('schedule-panel')).toHaveAttribute('data-event-count', '0')
    })
  })
})
