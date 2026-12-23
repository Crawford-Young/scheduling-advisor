import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatSurface as RealChatSurface } from '@/components/chat/chat-surface'

// A card carried from the popup to /chat is decided there. The REAL popup, /chat
// layout and cards run together; only the surface is a stand-in, drawing the
// cards the real one draws.

const { createSeriesMock, createEventMock, nav } = vi.hoisted(() => ({
  createSeriesMock: vi.fn(),
  createEventMock: vi.fn(),
  // `live`: the reply's tool parts are on screen. They are never stored, so after
  // the first Expand only a carried card can draw.
  nav: { path: '/dashboard', live: true, latest: 'conv-1' },
}))

vi.mock('@/components/cards/schedule-suggestion', () => ({ ScheduleSuggestion: () => null }))
vi.mock('@/server/actions/day-events', () => ({
  getEventsForDay: async () => [],
  getEventsForWeek: async () => [],
}))
vi.mock('@/server/actions/series', () => ({ createSeries: createSeriesMock }))
vi.mock('@/server/actions/events', () => ({ createEvent: createEventMock }))
vi.mock('@/server/actions/chat-action', () => ({ confirmProposedAction: vi.fn() }))
vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/lib/signed-out-notice', () => ({ noticeSignedOut: () => false }))
vi.mock('@/server/actions/tokens', () => ({ getTokenBalanceAction: async () => 50 }))
vi.mock('@/server/actions/conversations', () => ({
  getLatestConversation: async () => ({ id: nav.latest, title: 'Plans', model: 'sonnet' }),
  getConversationMessagesAction: async () => [],
  getReplyPendingAction: async () => false,
  createConversation: async () => ({ id: nav.latest }),
  setConversationModel: vi.fn(),
}))
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  usePathname: () => nav.path,
  useRouter: () => ({
    push: (path: string) => {
      nav.path = path
    },
    refresh: vi.fn(),
  }),
}))
vi.mock('@/components/chat/chat-options-menu', () => ({ ChatOptionsMenu: () => null }))
vi.mock('@/components/chat/chat-header', () => ({ ChatHeader: () => null }))
vi.mock('@/components/chat/conversation-list', () => ({ ConversationList: () => null }))
vi.mock('@/components/chat/schedule-panel', () => ({ SchedulePanel: () => null }))
vi.mock('@/components/chat/chat-surface', async () => {
  const { ToolResultRenderer, ProposeEventResult, ProposeHabitResult } =
    await import('@/components/chat/tool-result-renderer')
  const habit = {
    title: 'Reading',
    date: '2027-01-04',
    weeklyTarget: 1,
    sessions: [{ day: 'Mon', date: '2027-01-04', start: '21:00', end: '21:20', minutes: 20 }],
  }
  const event = { title: 'Dentist', date: '2027-01-05', start: '14:00', end: '15:00' }
  return {
    ChatSurface: ({
      carriedHabits = [],
      carriedProposals = [],
      onEventProposed,
      onEventResolved,
      onHabitProposed,
    }: React.ComponentProps<typeof RealChatSurface>) => (
      <div>
        {nav.live && (
          <>
            <ToolResultRenderer
              toolInvocation={{ toolCallId: 'h1', toolName: 'proposeHabit', result: habit }}
              onHabitProposed={onHabitProposed}
              onEventResolved={onEventResolved}
            />
            <ToolResultRenderer
              toolInvocation={{ toolCallId: 'e1', toolName: 'proposeEvent', result: event }}
              onEventProposed={onEventProposed}
              onEventResolved={onEventResolved}
            />
          </>
        )}
        {carriedHabits.map((carried) => (
          <ProposeHabitResult
            key={carried.toolCallId}
            {...carried}
            onEventResolved={onEventResolved}
          />
        ))}
        {carriedProposals.map((carried) => (
          <ProposeEventResult
            key={carried.toolCallId}
            toolCallId={carried.toolCallId}
            result={carried}
            onEventResolved={onEventResolved}
          />
        ))}
      </div>
    ),
  }
})

import { ChatPopup } from '@/components/chat/chat-popup'
import { FullPageChatLayout } from '@/components/chat/full-page-chat-layout'

const CHAT_PREFIX = '/chat/'

/** The app layout: the popup stays mounted on every page, /chat included. */
function App(): React.JSX.Element {
  const id = nav.path.startsWith(CHAT_PREFIX) ? nav.path.slice(CHAT_PREFIX.length) : null
  return (
    <>
      {id !== null && (
        <FullPageChatLayout
          key={id}
          conversation={{
            id,
            type: 'general',
            model: 'sonnet',
            title: 'Plans',
            createdAt: new Date(2027, 0, 1),
            updatedAt: new Date(2027, 0, 1),
            lastMessagePreview: '',
          }}
          initialMessages={[]}
          tokenBalance={50}
          signupDeal={null}
          replyPending={false}
          conversations={[]}
        />
      )}
      <ChatPopup />
    </>
  )
}

type View = ReturnType<typeof render>

async function press(name: string): Promise<void> {
  const button = await screen.findByRole('button', { name })
  await act(async () => {
    fireEvent.click(button)
  })
}

async function openPopup(view: View): Promise<void> {
  nav.path = '/dashboard'
  await act(async () => view.rerender(<App />))
  await press('Open Cy')
}

async function expand(view: View): Promise<void> {
  await press('Expand to full chat')
  nav.live = false
  await act(async () => view.rerender(<App />))
}

/** Proposes both cards in the popup and carries them, still open, to /chat. */
async function carryBoth(): Promise<View> {
  const view = render(<App />)
  await openPopup(view)
  await screen.findByRole('button', { name: 'Confirm: Reading' })
  await screen.findByRole('button', { name: 'Confirm: Dentist' })
  await expand(view)
  expect(nav.path).toBe('/chat/conv-1')
  return view
}

const CARDS = [
  { kind: 'habit', title: 'Reading' },
  { kind: 'event', title: 'Dentist' },
] as const

async function decide(title: string, answer: 'denied' | 'confirmed'): Promise<void> {
  if (answer === 'confirmed') {
    await press(`Confirm: ${title}`)
    expect(screen.getByText('Added')).toBeInTheDocument()
    return
  }
  await press(`Deny: ${title}`)
  await press('Send')
  expect(screen.getByText('Declined')).toBeInTheDocument()
}

beforeEach(() => {
  nav.path = '/dashboard'
  nav.live = true
  nav.latest = 'conv-1'
  window.sessionStorage.clear()
  createSeriesMock.mockReset().mockResolvedValue({ data: { id: 'series-1' } })
  createEventMock.mockReset().mockResolvedValue({ data: { id: 'event-1' } })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe.each(CARDS)('a carried $kind card decided on /chat', ({ title }) => {
  it.each(['denied', 'confirmed'] as const)(
    'does not come back open on the next Expand once %s',
    async (answer) => {
      const view = await carryBoth()
      await decide(title, answer)
      await openPopup(view)
      await expand(view)
      expect(nav.path).toBe('/chat/conv-1')
      expect(screen.queryByRole('button', { name: `Confirm: ${title}` })).toBeNull()
    },
  )

  it('does not follow into another conversation', async () => {
    const view = await carryBoth()
    await decide(title, 'denied')
    nav.latest = 'conv-2'
    await openPopup(view)
    await expand(view)
    expect(nav.path).toBe('/chat/conv-2')
    expect(screen.queryByRole('button', { name: `Confirm: ${title}` })).toBeNull()
  })
})

describe('Expand with session storage out of reach', () => {
  it('still opens /chat, without the cards', async () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    await carryBoth()
    expect(screen.queryByRole('button', { name: 'Confirm: Reading' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Confirm: Dentist' })).toBeNull()
  })
})
