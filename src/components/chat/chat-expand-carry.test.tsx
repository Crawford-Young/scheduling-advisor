import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import type { ChatSurface as RealChatSurface } from '@/components/chat/chat-surface'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'

// A card carried from the popup to /chat is decided there. The REAL popup, /chat
// layout and cards run together; only the surface is a stand-in, drawing the
// cards the real one draws.

const { createSeriesMock, createEventMock, nav } = vi.hoisted(() => ({
  createSeriesMock: vi.fn(),
  createEventMock: vi.fn(),
  // `live`: which reply's tool parts are on screen, if any. They are never stored,
  // so once the popup or /chat closes only a carried card can draw.
  nav: {
    path: '/dashboard',
    live: 'first' as 'first' | 'second' | null,
    latest: 'conv-1',
    /** Whether the events Cy proposes repeat: their Confirm then goes to createSeries. */
    repeats: false,
  },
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
  const habit = (title: string): object => ({
    title,
    date: '2027-01-04',
    weeklyTarget: 1,
    sessions: [{ day: 'Mon', date: '2027-01-04', start: '21:00', end: '21:20', minutes: 20 }],
  })
  const event = (title: string): object => ({
    title,
    date: '2027-01-05',
    start: '14:00',
    end: '15:00',
    ...(nav.repeats && { recurrence: 'weekly', recurrenceDays: ['Tue'], recurrenceCount: 2 }),
  })
  const reply = (which: 'first' | 'second'): Record<string, object> =>
    which === 'first'
      ? { h1: habit('Reading'), e1: event('Dentist') }
      : { h2: habit('Stretching'), e2: event('Haircut') }
  return {
    ChatSurface: ({
      carriedHabits = [],
      carriedProposals = [],
      onEventProposed,
      onEventResolved,
      onEventSending,
      onHabitProposed,
    }: React.ComponentProps<typeof RealChatSurface>) => (
      <div>
        {nav.live !== null &&
          Object.entries(reply(nav.live)).map(([toolCallId, result]) => (
            <ToolResultRenderer
              key={toolCallId}
              toolInvocation={{
                toolCallId,
                toolName: toolCallId.startsWith('h') ? 'proposeHabit' : 'proposeEvent',
                result,
              }}
              onHabitProposed={onHabitProposed}
              onEventProposed={onEventProposed}
              onEventResolved={onEventResolved}
              onEventSending={onEventSending}
            />
          ))}
        <button
          onClick={() => {
            // As the real surface does for a failed or refused reply: its cards go.
            const dropped = nav.live === null ? [] : Object.keys(reply(nav.live))
            for (const toolCallId of dropped) onEventResolved?.(toolCallId, 'denied')
            nav.live = null
          }}
        >
          Reply fails
        </button>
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
            onEventSending={onEventSending}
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

async function visit(view: View, path: string): Promise<void> {
  nav.path = path
  await act(async () => view.rerender(<App />))
}

async function openPopup(view: View): Promise<void> {
  await visit(view, '/dashboard')
  await press('Open Cy')
}

async function expand(view: View): Promise<void> {
  await press('Expand to full chat')
  nav.live = null
  await visit(view, nav.path)
}

/** The titles of the cards still open, each as often as it is drawn. */
function openCards(): string[] {
  return screen
    .queryAllByRole('button', { name: /^Confirm: / })
    .map((button) => button.getAttribute('aria-label')!.replace('Confirm: ', ''))
    .sort()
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
  nav.live = 'first'
  nav.latest = 'conv-1'
  nav.repeats = false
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

describe.each(CARDS)('a carried $kind card left undecided on /chat', ({ title }) => {
  it('is there once on every later visit, until it is decided', async () => {
    const view = await carryBoth()
    for (let visits = 0; visits < 2; visits += 1) {
      await visit(view, '/dashboard')
      await visit(view, '/chat/conv-1')
      expect(openCards()).toEqual(['Dentist', 'Reading'])
    }
    await decide(title, 'denied')
    await visit(view, '/dashboard')
    await visit(view, '/chat/conv-1')
    expect(openCards()).toEqual(['Dentist', 'Reading'].filter((other) => other !== title))
  })

  it('stays gone when its answer lands after the person has left /chat', async () => {
    let answer!: (value: { readonly data: { readonly id: string } }) => void
    const slow = new Promise((resolve) => {
      answer = resolve
    })
    createSeriesMock.mockReturnValue(slow)
    createEventMock.mockReturnValue(slow)
    const view = await carryBoth()
    await press(`Confirm: ${title}`)
    await visit(view, '/dashboard')
    await act(async () => answer({ data: { id: 'made-1' } }))
    await visit(view, '/chat/conv-1')
    expect(openCards()).not.toContain(title)
  })
})

// A second createEvent makes a second event, so a card whose Confirm may have
// reached the server is never drawn open again.
describe.each(['the popup', '/chat'] as const)('an event card confirmed in %s', (place) => {
  interface Answer {
    readonly answer: (value: object) => void
    readonly lose: () => void
  }

  function slowCreate(): Answer {
    let answer!: (value: object) => void
    let lose!: () => void
    createEventMock.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        answer = resolve
        lose = () => reject(new Error('answer lost'))
      }),
    )
    return { answer, lose }
  }

  async function confirmThere(): Promise<View> {
    if (place === '/chat') {
      const carried = await carryBoth()
      await press('Confirm: Dentist')
      return carried
    }
    const view = render(<App />)
    await openPopup(view)
    await press('Confirm: Dentist')
    return view
  }

  /** Leaves the view it was pressed in, then opens the conversation on /chat. */
  async function comeBack(view: View): Promise<void> {
    if (!nav.path.startsWith(CHAT_PREFIX)) await expand(view)
    await visit(view, '/dashboard')
    await visit(view, '/chat/conv-1')
  }

  it('is not drawn open again while the answer is on its way, nor once it lands', async () => {
    const { answer } = slowCreate()
    const view = await confirmThere()
    await comeBack(view)
    expect(openCards()).toEqual(['Reading'])
    await act(async () => answer({ data: { id: 'event-1' } }))
    await comeBack(view)
    expect(openCards()).toEqual(['Reading'])
  })

  it('stays out when the answer is lost, though the card itself offers Retry', async () => {
    const { lose } = slowCreate()
    const view = await confirmThere()
    await act(async () => lose())
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    await comeBack(view)
    expect(openCards()).toEqual(['Reading'])
  })

  it('stays out when a Retry after a lost answer is refused', async () => {
    const { lose } = slowCreate()
    const view = await confirmThere()
    await act(async () => lose())
    createEventMock.mockResolvedValueOnce({ error: 'Not allowed' })
    await press('Retry')
    await comeBack(view)
    expect(openCards()).toEqual(['Reading'])
  })

  // Both are thrown before the action runs, so no event can exist yet.
  describe.each([
    { kind: 'single', repeats: false, createMock: createEventMock },
    { kind: 'repeating', repeats: true, createMock: createSeriesMock },
  ])('a $kind one, refused before its action ran', ({ repeats, createMock }) => {
    const refusals = [
      { why: 'the session has ended', refusal: new Error(SIGNED_OUT_ACTION_MESSAGE) },
      { why: 'the tab runs an older build', refusal: new UnrecognizedActionError('not found') },
    ]

    beforeEach(() => {
      nav.repeats = repeats
    })

    it.each(refusals)('is kept again when $why', async ({ refusal }) => {
      createMock.mockRejectedValueOnce(refusal)
      const view = await confirmThere()
      expect(createMock).toHaveBeenCalledOnce()
      await comeBack(view)
      expect(openCards()).toEqual(['Dentist', 'Reading'])
      await decide('Dentist', 'confirmed')
      expect(createMock).toHaveBeenCalledTimes(2)
      await comeBack(view)
      expect(openCards()).toEqual(['Reading'])
    })

    it.each(refusals)('stays out when an answer was lost before $why', async ({ refusal }) => {
      createMock.mockRejectedValueOnce(new Error('answer lost'))
      const view = await confirmThere()
      createMock.mockRejectedValueOnce(refusal)
      await press('Retry')
      expect(createMock).toHaveBeenCalledTimes(2)
      await comeBack(view)
      expect(openCards()).toEqual(['Reading'])
    })
  })

  it('is kept again when the server refuses it, for the next Confirm', async () => {
    const { answer } = slowCreate()
    const view = await confirmThere()
    await act(async () => answer({ error: 'Not allowed' }))
    await comeBack(view)
    expect(openCards()).toEqual(['Dentist', 'Reading'])
    await decide('Dentist', 'confirmed')
    await comeBack(view)
    expect(openCards()).toEqual(['Reading'])
  })

  it('goes back to its own conversation when it is refused after another one opened', async () => {
    const { answer } = slowCreate()
    const view = await confirmThere()
    if (place === 'the popup') await press('Close panel')
    nav.live = null
    nav.latest = 'conv-2'
    await openPopup(view)
    await act(async () => answer({ error: 'Not allowed' }))
    await expand(view)
    expect(nav.path).toBe('/chat/conv-2')
    expect(openCards()).toEqual([])
    await visit(view, '/chat/conv-1')
    expect(openCards()).toEqual(['Dentist', 'Reading'])
  })
})

describe('an event card confirmed while its reply still streams', () => {
  it('stays forgotten when the reply fails and the server then refuses it', async () => {
    let answer!: (value: object) => void
    createEventMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const view = render(<App />)
    await openPopup(view)
    await press('Confirm: Dentist')
    await press('Reply fails')
    await act(async () => answer({ error: 'Not allowed' }))
    await expand(view)
    expect(nav.path).toBe('/chat/conv-1')
    expect(openCards()).toEqual([])
  })
})

describe('a habit card carried to /chat', () => {
  it('is still there while its Confirm is on its way: its series id makes a second one safe', async () => {
    createSeriesMock.mockReturnValue(new Promise(() => {}))
    const view = await carryBoth()
    await press('Confirm: Reading')
    await visit(view, '/dashboard')
    await visit(view, '/chat/conv-1')
    expect(openCards()).toEqual(['Dentist', 'Reading'])
  })

  it('sends the same series id after another visit', async () => {
    createSeriesMock.mockRejectedValueOnce(new Error('answer lost'))
    const view = await carryBoth()
    await press('Confirm: Reading')
    await visit(view, '/dashboard')
    await visit(view, '/chat/conv-1')
    await press('Confirm: Reading')
    const ids = createSeriesMock.mock.calls.map(([input]) => (input as { id: string }).id)
    expect(ids).toHaveLength(2)
    expect(ids[1]).toBe(ids[0])
  })
})

describe('cards of more than one reply', () => {
  it('adds the cards of a second Expand to those still open', async () => {
    const view = await carryBoth()
    nav.live = 'second'
    await openPopup(view)
    await screen.findByRole('button', { name: 'Confirm: Haircut' })
    await expand(view)
    expect(openCards()).toEqual(['Dentist', 'Haircut', 'Reading', 'Stretching'])
  })

  it('keeps the cards of an Expand /chat never showed', async () => {
    const view = render(<App />)
    await openPopup(view)
    await screen.findByRole('button', { name: 'Confirm: Reading' })
    // The person goes elsewhere before /chat draws.
    await press('Expand to full chat')
    nav.live = 'second'
    await openPopup(view)
    await screen.findByRole('button', { name: 'Confirm: Haircut' })
    await expand(view)
    expect(openCards()).toEqual(['Dentist', 'Haircut', 'Reading', 'Stretching'])
  })
})

describe('cards and the conversation they belong to', () => {
  it('leaves the cards of a closed popup with their own conversation', async () => {
    const view = render(<App />)
    await openPopup(view)
    await screen.findByRole('button', { name: 'Confirm: Reading' })
    await press('Close panel')
    nav.live = null
    nav.latest = 'conv-2'
    await openPopup(view)
    await expand(view)
    expect(nav.path).toBe('/chat/conv-2')
    expect(openCards()).toEqual([])
    await visit(view, '/chat/conv-1')
    expect(openCards()).toEqual(['Dentist', 'Reading'])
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
