import * as React from 'react'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { FullPageChatLayout } from './full-page-chat-layout'
import type { ConversationRow } from '@/server/queries/conversations'
import type { ConversationMessage } from '@/server/queries/conversations'
import type { AppEvent, CreatedEvent, EventProposal } from './tool-result-renderer'
import type { CarriedProposal } from '@/lib/chat/pending-proposals'
import type { ScheduleState } from './schedule-panel'
import type { ModelTier } from '@/lib/chat/model-tiers'
import { REPLY_POLL_INTERVAL_MS, REPLY_POLL_LIMIT } from '@/lib/chat/reply-pending'

const pushMock = vi.fn()
const refreshMock = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, refresh: refreshMock }),
}))

vi.mock('@/components/chat/chat-header', () => ({
  ChatHeader: ({
    title,
    onBack,
    model,
    onModelChange,
    onOpenConversations,
  }: {
    title: string | null
    onBack: () => void
    model: string
    onModelChange: (tier: string) => void
    onOpenConversations?: () => void
  }) => (
    <div data-testid="chat-header" data-model={model}>
      <button onClick={onBack}>back</button>
      <button onClick={() => onModelChange('opus')}>change-model</button>
      {onOpenConversations && <button onClick={onOpenConversations}>open-conversations</button>}
      {title}
    </div>
  ),
}))

vi.mock('@/components/chat/conversation-list', () => ({
  ConversationList: ({
    conversations,
    activeId,
    activeTitle,
    onNavigate,
  }: {
    conversations: readonly { id: string; title: string | null }[]
    activeId: string
    activeTitle: string
    onNavigate?: () => void
  }) => (
    <div
      data-testid="conversation-list"
      data-ids={conversations.map((c) => c.id).join(',')}
      data-active-id={activeId}
      data-active-title={activeTitle}
    >
      {onNavigate && <button onClick={onNavigate}>navigate</button>}
    </div>
  ),
}))

const setConversationModelMock = vi.fn()

vi.mock('@/server/actions/conversations', () => ({
  setConversationModel: (id: string, model: string) => setConversationModelMock(id, model),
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
let capturedCarriedProposals: readonly CarriedProposal[] | undefined
let capturedOnTitleGenerated: ((title: string) => void) | undefined
let capturedOnEnsureConversation: (() => Promise<{ id: string }>) | undefined
let capturedSignupDeal: { readonly label: string; readonly tokens: number } | null | undefined
let capturedWalk: { readonly eventId: string; readonly checkedIn: boolean } | undefined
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
    awaitingReply,
    showStarters,
    walk,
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
    carriedProposals?: readonly CarriedProposal[]
    inlineDayPreview?: boolean
    onTitleGenerated?: (title: string) => void
    onEnsureConversation?: () => Promise<{ id: string }>
    signupDeal?: { readonly label: string; readonly tokens: number } | null
    prefill?: string
    awaitingReply?: boolean
    showStarters?: boolean
    walk?: { readonly eventId: string; readonly checkedIn: boolean }
  }) => {
    capturedWalk = walk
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
        data-awaiting={String(awaitingReply ?? false)}
        data-starters={String(showStarters ?? false)}
      ></div>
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
    refreshMock.mockClear()
    setConversationModelMock.mockClear()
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
    const carried: CarriedProposal = {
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

    it('passes a carried habit to the ChatSurface', () => {
      const habit: CarriedProposal = {
        toolCallId: 'call-h',
        seriesId: '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
        proposal: {
          title: 'Reading',
          date: '2027-01-04',
          weeklyTarget: 1,
          sessions: [{ day: 'Mon', date: '2027-01-04', start: '21:00', end: '21:20', minutes: 20 }],
        },
      }
      window.sessionStorage.setItem(KEY_CONV_1, JSON.stringify([habit]))
      renderLayout()
      expect(capturedCarriedProposals).toEqual([habit])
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

  // #801: the conversation list, inline from xl and a left sheet below it.
  describe('conversation list', () => {
    const LISTED = [
      { id: 'conv-2', title: 'Newer chat' },
      { id: 'conv-1', title: 'Test chat' },
    ]

    function renderWithList(
      props: Partial<React.ComponentProps<typeof FullPageChatLayout>> = {},
    ): void {
      render(
        <FullPageChatLayout
          conversation={conversation}
          initialMessages={initialMessages}
          tokenBalance={42}
          conversations={LISTED}
          {...props}
        />,
      )
    }

    it('shows the list inline from xl, before the chat, with this chat current', () => {
      renderWithList()
      const list = screen.getByTestId('conversation-list')
      expect(list.parentElement).toHaveClass('hidden', 'xl:flex')
      expect(
        list.compareDocumentPosition(screen.getByTestId('chat-header')) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
      expect(list).toHaveAttribute('data-ids', 'conv-2,conv-1')
      expect(list).toHaveAttribute('data-active-id', 'conv-1')
      expect(list).toHaveAttribute('data-active-title', 'Test chat')
    })

    it('lists nothing but this chat when the page passes no list', () => {
      render(
        <FullPageChatLayout
          conversation={conversation}
          initialMessages={initialMessages}
          tokenBalance={42}
        />,
      )
      expect(screen.getByTestId('conversation-list')).toHaveAttribute('data-ids', '')
    })

    it('opens the list in a sheet from the header, and closes it on a navigation', () => {
      renderWithList()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'open-conversations' }))
      const sheet = screen.getByRole('dialog', { name: 'Conversations' })
      const sheetList = within(sheet).getByTestId('conversation-list')
      expect(sheetList).toHaveAttribute('data-active-id', 'conv-1')
      fireEvent.click(within(sheet).getByRole('button', { name: 'navigate' }))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('names this chat in the list as the header does', () => {
      renderWithList({ conversation: { ...conversation, title: null }, initialMessages: [] })
      const list = screen.getByTestId('conversation-list')
      expect(list).toHaveAttribute('data-active-title', 'New chat')
      act(() => capturedOnTitleGenerated?.('Plan my week'))
      expect(list).toHaveAttribute('data-active-title', 'Plan my week')
    })

    it('names an untitled chat with messages "Untitled", as the header does', () => {
      renderWithList({ conversation: { ...conversation, title: null } })
      expect(screen.getByTestId('conversation-list')).toHaveAttribute(
        'data-active-title',
        'Untitled',
      )
    })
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

    // cybond-specs#5: the chat says which session it is about and whether it is checked in.
    it('hands ChatSurface the session of a walk-through', () => {
      const walk = { eventId: 'event-1', checkedIn: true }
      render(
        <FullPageChatLayout
          conversation={conversation}
          initialMessages={[]}
          tokenBalance={5}
          walk={walk}
        />,
      )
      expect(capturedWalk).toEqual(walk)
      renderLayout()
      expect(capturedWalk).toBeUndefined()
    })

    it('passes no prefill by default', () => {
      renderLayout()
      expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-prefill', 'none')
    })

    // cybond-specs#5: a walk-through opens here only (the popup leaves it out),
    // and "Plan my week" has no place in it, waiting text or not.
    it.each([[undefined], ['Walk me through it.']])(
      'never asks for the general starter prompts (prefill %s)',
      (prefill) => {
        render(
          <FullPageChatLayout
            conversation={conversation}
            initialMessages={[]}
            tokenBalance={5}
            {...(prefill !== undefined && { prefill })}
          />,
        )
        expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-starters', 'false')
      },
    )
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

  // #237: a revalidating action or router.refresh re-renders the page mid-chat
  // with fresh props for the same conversation. The live chat (ChatSurface's
  // useChat state) must take them in place, never remount.
  it('keeps the live chat mounted through a server re-render of the same conversation', () => {
    const { rerender } = render(
      <FullPageChatLayout
        conversation={{ ...conversation, title: null }}
        initialMessages={[]}
        tokenBalance={42}
      />,
    )
    rerender(
      <FullPageChatLayout
        conversation={conversation}
        initialMessages={initialMessages}
        tokenBalance={0}
        replyPending
      />,
    )
    expect(chatSurfaceMounts).toBe(1)
    expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-balance', '0')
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

  describe('an opened chat with no message and no title yet', () => {
    function renderEmpty(): void {
      render(
        <FullPageChatLayout
          conversation={{ ...conversation, title: null }}
          initialMessages={[]}
          tokenBalance={42}
        />,
      )
    }

    // "New conversation" lands here: it reads as a new chat, not an untitled one.
    it('heads the page "New chat"', () => {
      renderEmpty()
      expect(screen.getByTestId('chat-header')).toHaveTextContent('New chat')
    })

    it('hands ChatSurface the existing row and no lazy create', () => {
      renderEmpty()
      expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-conversation-id', 'conv-1')
      expect(capturedOnEnsureConversation).toBeUndefined()
    })

    it('takes the generated title once the first exchange names it', () => {
      renderEmpty()
      act(() => capturedOnTitleGenerated?.('Plan my week'))
      expect(screen.getByTestId('chat-header')).toHaveTextContent('Plan my week')
    })
  })

  it("leaves an untitled chat that has messages to the header's own fallback", () => {
    render(
      <FullPageChatLayout
        conversation={{ ...conversation, title: null }}
        initialMessages={initialMessages}
        tokenBalance={42}
      />,
    )
    expect(screen.getByTestId('chat-header')).not.toHaveTextContent('New chat')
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

  // A card drawn again reports the save the first drawing already reported.
  it('adds a confirmed event once, however many drawings of its card report it (#1167)', () => {
    renderLayout()
    const made = { id: 'made', title: 'Dentist', start: 's', end: 'e' }
    // The proposal is what shows the schedule panel.
    act(() => {
      capturedOnEventProposed?.({
        toolCallId: 'call',
        title: 'Dentist',
        date: '2027-02-14',
        start: '10:00',
        end: '11:00',
      })
    })
    act(() => {
      capturedOnEventResolved?.('call', 'confirmed', made)
      capturedOnEventResolved?.('call', 'confirmed', made)
    })
    expect(capturedScheduleState?.events.map((event) => event.id)).toEqual(['made'])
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
      if (originalTz === undefined) delete process.env.TZ
      else process.env.TZ = originalTz
    }
  })

  describe('a reply still being generated after a reload (#48)', () => {
    function renderPending(replyPending: boolean): ReturnType<typeof render> {
      return render(
        <FullPageChatLayout
          conversation={conversation}
          initialMessages={initialMessages}
          tokenBalance={42}
          replyPending={replyPending}
        />,
      )
    }

    it('tells the surface it is awaiting the reply and refreshes on an interval', () => {
      vi.useFakeTimers()
      try {
        renderPending(true)
        expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-awaiting', 'true')
        expect(refreshMock).not.toHaveBeenCalled()
        act(() => vi.advanceTimersByTime(REPLY_POLL_INTERVAL_MS))
        expect(refreshMock).toHaveBeenCalledTimes(1)
        act(() => vi.advanceTimersByTime(REPLY_POLL_INTERVAL_MS))
        expect(refreshMock).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it('pauses the refreshes while the tab is hidden and resumes when it shows again', () => {
      vi.useFakeTimers()
      const visibility = vi.spyOn(document, 'visibilityState', 'get')
      try {
        renderPending(true)
        visibility.mockReturnValue('hidden')
        act(() => vi.advanceTimersByTime(REPLY_POLL_INTERVAL_MS * 3))
        expect(refreshMock).not.toHaveBeenCalled()
        visibility.mockReturnValue('visible')
        act(() => vi.advanceTimersByTime(REPLY_POLL_INTERVAL_MS))
        expect(refreshMock).toHaveBeenCalledTimes(1)
      } finally {
        visibility.mockRestore()
        vi.useRealTimers()
      }
    })

    it('stops refreshing once the reply has landed', () => {
      vi.useFakeTimers()
      try {
        const { rerender } = renderPending(true)
        act(() => vi.advanceTimersByTime(REPLY_POLL_INTERVAL_MS))
        rerender(
          <FullPageChatLayout
            conversation={conversation}
            initialMessages={initialMessages}
            tokenBalance={42}
            replyPending={false}
          />,
        )
        expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-awaiting', 'false')
        act(() => vi.advanceTimersByTime(REPLY_POLL_INTERVAL_MS * 3))
        expect(refreshMock).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    // A later re-read (any router.refresh) while this page streams its own
    // turn finds that turn pending too; the live stream is already showing it.
    it('waits only for the reply pending when the page loaded, never a later one', () => {
      vi.useFakeTimers()
      try {
        const { rerender } = renderPending(true)
        const renderWith = (replyPending: boolean): void =>
          rerender(
            <FullPageChatLayout
              conversation={conversation}
              initialMessages={initialMessages}
              tokenBalance={42}
              replyPending={replyPending}
            />,
          )
        renderWith(false)
        renderWith(true)
        expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-awaiting', 'false')
        act(() => vi.advanceTimersByTime(REPLY_POLL_INTERVAL_MS * 3))
        expect(refreshMock).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('gives up after a bounded number of refreshes', () => {
      vi.useFakeTimers()
      try {
        renderPending(true)
        act(() => vi.advanceTimersByTime(REPLY_POLL_INTERVAL_MS * (REPLY_POLL_LIMIT + 3)))
        expect(refreshMock).toHaveBeenCalledTimes(REPLY_POLL_LIMIT)
        expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-awaiting', 'false')
      } finally {
        vi.useRealTimers()
      }
    })

    it('neither polls nor awaits when no reply is pending', () => {
      vi.useFakeTimers()
      try {
        renderPending(false)
        act(() => vi.advanceTimersByTime(REPLY_POLL_INTERVAL_MS * 3))
        expect(refreshMock).not.toHaveBeenCalled()
        expect(screen.getByTestId('chat-surface')).toHaveAttribute('data-awaiting', 'false')
      } finally {
        vi.useRealTimers()
      }
    })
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
