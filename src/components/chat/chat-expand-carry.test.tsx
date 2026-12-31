import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetOpenCards } from '@/lib/chat/open-cards'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'
import type { ConversationMessage } from '@/server/queries/conversations'

// An undecided card of each kind, taken from the popup to /chat and back. The
// real popup, /chat layout, surface and cards run together against a scripted
// reply. A card opened again must make what it makes under the id it had first:
// that is what turns a second Confirm, after a lost answer, into a repeat.

const { createSeriesMock, createEventMock, nav, db, day } = vi.hoisted(() => ({
  createSeriesMock: vi.fn(),
  createEventMock: vi.fn(),
  nav: { path: '/dashboard', latest: 'conv-1' },
  db: { rows: {} as Record<string, ConversationMessage[]> },
  day: { events: [] as object[] },
}))

vi.mock('@/components/cards/schedule-suggestion', () => ({ ScheduleSuggestion: () => null }))
vi.mock('@/server/actions/day-events', () => ({
  getEventsForDay: async () => day.events,
  getEventsForWeek: async () => [],
  getPanelWeek: async () => [],
}))
vi.mock('@/server/actions/series', () => ({ createSeries: createSeriesMock }))
vi.mock('@/server/actions/events', () => ({ createEvent: createEventMock }))
vi.mock('@/server/actions/chat-action', () => ({ confirmProposedAction: vi.fn() }))
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: vi.fn() }))
vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({ saveWalkCheckIn: vi.fn() }))
vi.mock('@/server/actions/tokens', () => ({ getTokenBalanceAction: async () => 50 }))
vi.mock('@/server/actions/conversations', () => ({
  getLatestConversation: async () => ({
    id: nav.latest,
    title: 'Plans',
    model: 'sonnet',
    replyPending: false,
  }),
  getConversationMessagesAction: async (id: string) => db.rows[id] ?? [],
  getReplyPendingAction: async () => false,
  createConversation: async () => ({ id: nav.latest }),
  setConversationModel: vi.fn(),
  setConversationTitle: vi.fn(async () => {}),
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

import { ChatPopup } from '@/components/chat/chat-popup'
import { FullPageChatLayout } from '@/components/chat/full-page-chat-layout'

const CHAT_PREFIX = '/chat/'
const EVENT = { title: 'Dentist', date: '2027-01-05', start: '14:00', end: '15:00' }
const CARDS = [
  {
    kind: 'habit',
    toolName: 'proposeHabit',
    output: {
      title: 'Reading',
      date: '2027-01-04',
      weeklyTarget: 1,
      sessions: [{ day: 'Mon', date: '2027-01-04', start: '21:00', end: '21:20', minutes: 20 }],
    },
    create: createSeriesMock,
  },
  { kind: 'one-off event', toolName: 'proposeEvent', output: EVENT, create: createEventMock },
  {
    kind: 'repeating event',
    toolName: 'proposeEvent',
    output: { ...EVENT, recurrence: 'weekly', recurrenceDays: ['Tue'], recurrenceCount: 2 },
    create: createSeriesMock,
  },
] as const

type Card = (typeof CARDS)[number]

let sendPart: (part: object) => void
let endReply: () => void

function stubRoute(): void {
  vi.stubGlobal('fetch', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        sendPart = (part) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(part)}\n\n`))
        endReply = () => controller.close()
        sendPart({ type: 'start' })
      },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  })
}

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
          initialMessages={db.rows[id] ?? []}
          tokenBalance={50}
          replyPending={false}
          conversations={[]}
        />
      )}
      <ChatPopup />
    </>
  )
}

type View = ReturnType<typeof render>

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
}

async function press(name: string): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name }))
  await settle()
}

async function visit(view: View, path: string): Promise<void> {
  nav.path = path
  view.rerender(<App />)
  await settle()
}

async function openPopup(view: View): Promise<void> {
  await visit(view, '/dashboard')
  await press('Open Cy')
}

async function expand(view: View): Promise<void> {
  await press('Expand to full chat')
  await visit(view, nav.path)
}

/** Asks in the popup; Cy draws the card, and the reply is still coming. */
async function drawInPopup({ toolName, output }: Card): Promise<View> {
  const view = render(<App />)
  await openPopup(view)
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Plan it' } })
  await press('Send')
  await act(async () => {
    sendPart({ type: 'tool-input-available', toolCallId: 'card-1', toolName, input: {} })
    sendPart({ type: 'tool-output-available', toolCallId: 'card-1', output })
  })
  await settle()
  return view
}

/** The same, with the reply over and stored: text only, never its cards. */
async function answeredInPopup(card: Card): Promise<View> {
  const view = await drawInPopup(card)
  await act(async () => {
    sendPart({ type: 'finish', finishReason: 'stop' })
    endReply()
  })
  await settle()
  db.rows['conv-1'] = [
    { id: 'q-1', role: 'user', content: 'Plan it' },
    { id: 'a-1', role: 'assistant', content: 'Here is a plan.' },
  ]
  return view
}

const openCount = ({ output }: Card): number =>
  screen.queryAllByRole('button', { name: `Confirm: ${output.title}` }).length

function sentIds({ create }: Card): readonly unknown[] {
  return create.mock.calls.map(([input]) => (input as { id?: unknown }).id)
}

const originalScrollIntoView = Element.prototype.scrollIntoView

beforeEach(() => {
  nav.path = '/dashboard'
  nav.latest = 'conv-1'
  db.rows = {}
  day.events = []
  window.sessionStorage.clear()
  createSeriesMock.mockReset().mockResolvedValue({ data: { id: 'series-1' } })
  createEventMock.mockReset().mockResolvedValue({ data: { id: 'event-1' } })
  Element.prototype.scrollIntoView = () => {}
  stubRoute()
})

afterEach(() => {
  cleanup()
  forgetOpenCards()
  Element.prototype.scrollIntoView = originalScrollIntoView
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function decide({ output }: Card, answer: 'confirmed' | 'denied'): Promise<void> {
  if (answer === 'confirmed') return press(`Confirm: ${output.title}`)
  await press(`Deny: ${output.title}`)
  fireEvent.click(screen.getAllByRole('button', { name: 'Send' })[0]!)
  await settle()
}

const BADGES = { confirmed: 'Added', denied: 'Declined' } as const

/** The card is on screen once, as it was answered, with nothing left to press. */
function expectDecided(card: Card, answer: 'confirmed' | 'denied'): void {
  expect(screen.getAllByText(BADGES[answer])).toHaveLength(1)
  expect(openCount(card)).toBe(0)
  expect(screen.queryByRole('button', { name: `Deny: ${card.output.title}` })).toBeNull()
}

describe.each(
  CARDS.flatMap((card) => (['confirmed', 'denied'] as const).map((a) => ({ ...card, a }))),
)('a $kind card that was $a', (card) => {
  const { a: answer } = card

  it('is still so as the popup is left and opened again', async () => {
    const view = await answeredInPopup(card)
    await decide(card, answer)
    view.unmount()
    const again = render(<App />)
    await openPopup(again)
    expectDecided(card, answer)
    expect(await axe(screen.getByTestId('chat-scroll'))).toHaveNoViolations()
  })

  it('is still so on /chat, after Expand and after each return', async () => {
    const view = await answeredInPopup(card)
    await decide(card, answer)
    await expand(view)
    expectDecided(card, answer)
    await visit(view, '/dashboard')
    await visit(view, '/chat/conv-1')
    expectDecided(card, answer)
    const calls = card.create.mock.calls.length
    expect(calls).toBe(answer === 'confirmed' ? 1 : 0)
  })

  it('decided on /chat, is still so there and in the popup', async () => {
    const view = await answeredInPopup(card)
    await expand(view)
    await decide(card, answer)
    await visit(view, '/dashboard')
    await visit(view, '/chat/conv-1')
    expectDecided(card, answer)
    await openPopup(view)
    expectDecided(card, answer)
  })

  it('handed over to a /chat that loads as a new page, stays on a later return', async () => {
    const view = await answeredInPopup(card)
    await decide(card, answer)
    await press('Expand to full chat')
    view.unmount()
    // A new page starts without this tab's memory: only the hand-off is left.
    forgetOpenCards()
    const loaded = render(<App />)
    await settle()
    expectDecided(card, answer)
    await visit(loaded, '/dashboard')
    await visit(loaded, '/chat/conv-1')
    expectDecided(card, answer)
  })
})

const at = (time: string): string => new Date(`2027-01-05T${time}:00`).toISOString()
const row = (id: string, start: string, end: string): object => ({
  id,
  title: EVENT.title,
  start: at(start),
  end: at(end),
  fixed: false,
  allDay: false,
})

// What the day holds once the card's event is made, and no longer matches it.
const CHANGED_SINCE = [
  // A series' first occurrence has a row id of its own, not the series id.
  { ...CARDS[2], events: () => [row('occurrence-row', '14:00', '15:00')] },
  // The person moved the one-off.
  { ...CARDS[1], events: () => [row(sentIds(CARDS[1])[0] as string, '17:00', '18:00')] },
]

describe.each(CHANGED_SINCE)('the day preview of a confirmed $kind card', (card) => {
  it('is drawn as it is confirmed, and not again once restored', async () => {
    const view = await answeredInPopup(card)
    await decide(card, 'confirmed')
    expect(screen.getAllByTestId('day-block')).toHaveLength(1)
    day.events = card.events()
    view.unmount()
    const again = render(<App />)
    await openPopup(again)
    expectDecided(card, 'confirmed')
    expect(screen.queryAllByTestId('day-block')).toEqual([])
  })
})

/** Where each of `texts` starts in the log: in this order, and all there. */
function expectInOrder(...texts: readonly string[]): void {
  const log = screen.getByTestId('chat-scroll').textContent!
  const places = texts.map((text) => log.indexOf(text))
  expect(places).not.toContain(-1)
  expect(places).toEqual([...places].sort((a, b) => a - b))
}

/** Sends `question` and answers it with `reply`. */
async function ask(question: string, reply: string): Promise<void> {
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: question } })
  await press('Send')
  await act(async () => {
    sendPart({ type: 'text-start', id: 't' })
    sendPart({ type: 'text-delta', id: 't', delta: reply })
    sendPart({ type: 'text-end', id: 't' })
    sendPart({ type: 'finish', finishReason: 'stop' })
    endReply()
  })
  await settle()
}

/** The reply to a card's own line, which ends the turn that line started. */
async function answerCardLine(): Promise<void> {
  await act(async () => {
    sendPart({ type: 'finish', finishReason: 'stop' })
    endReply()
  })
  await settle()
}

describe('where a restored card sits', () => {
  const card = CARDS[1]

  it.each(['popup', '/chat'] as const)(
    'on the %s, a decided one stays above what is sent afterwards',
    async (surface) => {
      const view = await answeredInPopup(card)
      await decide(card, 'confirmed')
      await answerCardLine()
      if (surface === 'popup') {
        view.unmount()
        await openPopup(render(<App />))
      } else {
        await expand(view)
      }
      await ask('What about Friday?', 'Friday is free.')
      expectInOrder('Here is a plan.', 'Added', 'What about Friday?', 'Friday is free.')
    },
  )

  it('an undecided one stays at the end', async () => {
    const view = await answeredInPopup(card)
    view.unmount()
    await openPopup(render(<App />))
    await ask('What about Friday?', 'Friday is free.')
    expectInOrder('What about Friday?', 'Friday is free.', card.output.title)
    expect(openCount(card)).toBe(1)
  })

  it('cards handed to a new page keep their order on the next visit', async () => {
    const view = render(<App />)
    await openPopup(view)
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Plan it' } })
    await press('Send')
    await act(async () => {
      for (const title of ['First', 'Second']) {
        sendPart({
          type: 'tool-input-available',
          toolCallId: title,
          toolName: 'proposeEvent',
          input: {},
        })
        sendPart({
          type: 'tool-output-available',
          toolCallId: title,
          output: { ...EVENT, title },
        })
      }
    })
    await answerCardLine()
    db.rows['conv-1'] = [
      { id: 'q-1', role: 'user', content: 'Plan it' },
      { id: 'a-1', role: 'assistant', content: 'Here is a plan.' },
    ]
    await press('Confirm: First')
    await answerCardLine()
    await press('Expand to full chat')
    view.unmount()
    forgetOpenCards()
    const loaded = render(<App />)
    await settle()
    expectInOrder('First', 'Second')
    // Decided cards keep the order they were kept in, so both are decided here.
    await press('Confirm: Second')
    await answerCardLine()
    await visit(loaded, '/dashboard')
    await visit(loaded, '/chat/conv-1')
    expectInOrder('First', 'Second')
  })
})

describe.each(CARDS)('an undecided $kind card', (card) => {
  const { title } = card.output

  it.each(['confirmed', 'denied'] as const)(
    'is on /chat once at every visit, until it is %s',
    async (answer) => {
      const view = await answeredInPopup(card)
      expect(openCount(card)).toBe(1)
      await expand(view)
      expect(nav.path).toBe('/chat/conv-1')
      expect(openCount(card)).toBe(1)
      await visit(view, '/dashboard')
      await visit(view, '/chat/conv-1')
      expect(openCount(card)).toBe(1)

      await decide(card, answer)
      await visit(view, '/dashboard')
      await visit(view, '/chat/conv-1')
      expect(openCount(card)).toBe(0)
    },
  )

  it('is on no other conversation', async () => {
    const view = await answeredInPopup(card)
    await press('New chat')
    expect(openCount(card)).toBe(0)
    nav.latest = 'conv-2'
    await expand(view)
    expect(nav.path).toBe('/chat/conv-2')
    expect(openCount(card)).toBe(0)
    await visit(view, '/chat/conv-1')
    expect(openCount(card)).toBe(1)
  })

  it('goes with a reply that failed', async () => {
    const view = await drawInPopup(card)
    expect(openCount(card)).toBe(1)
    await act(async () => {
      sendPart({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE })
      endReply()
    })
    await settle()
    expect(openCount(card)).toBe(0)
    await expand(view)
    expect(openCount(card)).toBe(0)
  })

  it('sends one id from Confirm and Retry when the answer is lost', async () => {
    card.create.mockRejectedValueOnce(new Error('answer lost'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await answeredInPopup(card)
    await press(`Confirm: ${title}`)
    await press('Retry')
    const [first, second, ...more] = sentIds(card)
    expect(first).toMatch(/^[0-9a-f-]{36}$/)
    expect(second).toBe(first)
    expect(more).toEqual([])
    expect(screen.getByText('Added')).toBeInTheDocument()
  })

  it('sends that id again from the card opened on /chat after a lost answer', async () => {
    card.create.mockRejectedValueOnce(new Error('answer lost'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const view = await answeredInPopup(card)
    await press(`Confirm: ${title}`)
    await expand(view)
    await press(`Confirm: ${title}`)
    const [first, second] = sentIds(card)
    expect(first).toMatch(/^[0-9a-f-]{36}$/)
    expect(second).toBe(first)
    await visit(view, '/dashboard')
    await visit(view, '/chat/conv-1')
    expect(openCount(card)).toBe(0)
  })

  it('still reaches /chat when session storage is out of reach', async () => {
    const view = await answeredInPopup(card)
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    await expand(view)
    expect(nav.path).toBe('/chat/conv-1')
    expect(openCount(card)).toBe(1)
  })
})
