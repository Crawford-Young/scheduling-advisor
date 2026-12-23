import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { ChatPopup } from './chat-popup'
import { ChatSurface, type ChatSurfaceProps } from './chat-surface'
import { CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import { readPendingProposals } from '@/lib/chat/pending-proposals'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'
import { createEvent } from '@/server/actions/events'
import type { ConversationMessage } from '@/server/queries/conversations'

// A card confirmed while its reply streams, then the reply fails: real useChat,
// real panel and real cards. The fetch stub draws the cards and ends each turn.

interface Save {
  readonly answer: (result: object) => void
}
const saves = vi.hoisted((): Save[] => [])
const openSave = vi.hoisted(
  () => () => new Promise((resolve) => void saves.push({ answer: (result) => resolve(result) })),
)

vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn(openSave) }))
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn(openSave) }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/chat-action', () => ({
  confirmProposedAction: vi.fn(openSave),
  confirmProposedActions: vi.fn(openSave),
}))
vi.mock('@/components/chat/use-day-events', () => ({
  useDayEvents: () => ({
    range: { startHour: 6, endHour: 22 },
    lookup: { status: 'ready', events: [] },
  }),
}))
vi.mock('@/server/actions/tokens', () => ({ getTokenBalanceAction: vi.fn(async () => 50) }))
const storedMessages = vi.hoisted(() => vi.fn<() => Promise<ConversationMessage[]>>())
vi.mock('@/server/actions/conversations', () => ({
  setConversationTitle: vi.fn(async () => {}),
  getLatestConversation: async () => ({
    id: 'conv-1',
    title: 'Plan',
    model: 'sonnet',
    replyPending: false,
  }),
  getConversationMessagesAction: storedMessages,
  createConversation: vi.fn(async () => ({ id: 'conv-new' })),
}))
const push = vi.hoisted(() => vi.fn<(href: string) => void>())
vi.mock('next/navigation', () => ({
  usePathname: () => '/calendar',
  useRouter: () => ({ push }),
}))

type Ending = 'ok' | 'failed' | 'refused' | 'cut'

interface Turn {
  readonly content: string
  readonly trigger: string
  readonly draw: (toolName: string, id: string, output: object) => void
  readonly end: (ending?: Ending) => void
}

let turns: Turn[] = []
// A status here answers the next POST with that HTTP error instead of a stream.
let nextStatus: number | undefined

function stubRoute(): void {
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const { messages, trigger } = JSON.parse(init.body) as {
      messages: { content: string }[]
      trigger: string
    }
    if (nextStatus !== undefined) {
      const status = nextStatus
      nextStatus = undefined
      return new Response('{}', { status })
    }
    const encoder = new TextEncoder()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let cancelled = false
    const send = (part: object): void => {
      if (!cancelled) controller.enqueue(encoder.encode(`data: ${JSON.stringify(part)}\n\n`))
    }
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
        send({ type: 'start' })
      },
      cancel() {
        cancelled = true
      },
    })
    turns.push({
      content: messages[0]!.content,
      trigger,
      draw: (toolName, toolCallId, output) => {
        send({ type: 'tool-input-available', toolCallId, toolName, input: {} })
        send({ type: 'tool-output-available', toolCallId, output })
      },
      end: (ending = 'ok') => {
        if (ending === 'cut') send({ type: 'message-metadata', messageMetadata: { cutOff: true } })
        if (ending === 'failed' || ending === 'cut') {
          send({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE })
        } else {
          send({ type: 'finish', finishReason: ending === 'ok' ? 'stop' : 'content-filter' })
        }
        if (!cancelled) controller.close()
      },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  })
}

const sent = (): string[] => turns.map((t) => t.content)
const QUESTION = 'Book the dentist'
const SUMMARY = 'Dentist — 2027-01-05 09:00–10:00'
const RECORD = `[CONFIRMED] ${SUMMARY}`
const KEPT = `Confirmed: ${SUMMARY}`
const SAVING = 'Saving what you confirmed first…'
const event = (title: string): object => ({
  title,
  date: '2027-01-05',
  start: '09:00',
  end: '10:00',
})
const SAVED = { data: { id: 'event-1' } }

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
  })
}

async function ask(text = QUESTION): Promise<void> {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await settle()
}

async function draw(turn: number, toolName: string, id: string, output: object): Promise<void> {
  await act(async () => turns[turn]!.draw(toolName, id, output))
  await settle()
}

async function press(name: string | RegExp): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name }))
  await settle()
}

async function answer(result: object = SAVED): Promise<void> {
  await act(async () => saves.shift()!.answer(result))
  await settle()
}

async function end(turn: number, ending?: Ending): Promise<void> {
  await act(async () => turns[turn]!.end(ending))
  await settle()
}

const surface = (props: Partial<ChatSurfaceProps> = {}): React.JSX.Element => (
  <ChatSurface
    conversation={{ id: 'conv-1', title: 'Plan' }}
    initialMessages={[]}
    initialTokenBalance={50}
    {...props}
  />
)

const confirms = (title: string): readonly HTMLElement[] =>
  screen.queryAllByRole('button', { name: `Confirm: ${title}` })

const originalScrollIntoView = Element.prototype.scrollIntoView

beforeEach(() => {
  turns = []
  nextStatus = undefined
  saves.length = 0
  vi.mocked(createEvent).mockClear()
  push.mockClear()
  storedMessages.mockReset().mockResolvedValue([])
  window.sessionStorage.clear()
  Element.prototype.scrollIntoView = () => {}
  stubRoute()
})

afterEach(async () => {
  cleanup()
  // A save left open would hold the next test's Retry.
  while (saves.length > 0) await answer()
  await settle()
  Element.prototype.scrollIntoView = originalScrollIntoView
  vi.unstubAllGlobals()
})

describe('ChatSurface: a card confirmed in a reply that then fails', () => {
  it.each(['failed', 'refused', 'cut'] as const)(
    'sends the record after the Retry of a reply that %s, and keeps the outcome on screen',
    async (ending) => {
      const view = render(surface())
      await ask()
      await draw(0, 'proposeEvent', 'a', event('Dentist'))
      await press('Confirm: Dentist')
      await answer()
      expect(screen.queryByText(KEPT)).not.toBeInTheDocument()
      await end(0, ending)
      expect(sent()).toEqual([QUESTION])
      await waitFor(() => expect(screen.getByText(KEPT)).toBeInTheDocument())
      expect(await axe(view.container)).toHaveNoViolations()
      await press('Retry')
      expect(turns.map((t) => [t.content, t.trigger])).toEqual([
        [QUESTION, 'submit-message'],
        [QUESTION, 'regenerate-message'],
      ])
      expect(screen.getByText(KEPT)).toBeInTheDocument()
      await end(1)
      expect(sent()).toEqual([QUESTION, QUESTION, RECORD])
      await end(2)
      expect(screen.getAllByText(KEPT)).toHaveLength(1)
    },
  )

  it('holds the Retry until a Confirm still saving has answered', async () => {
    render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await press('Confirm: Dentist')
    await end(0, 'failed')
    await press('Retry')
    // The change is not saved yet: a Retry now would offer the card again.
    expect(sent()).toEqual([QUESTION])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByText(SAVING)).toHaveAttribute('role', 'status'))
    await answer()
    expect(sent()).toEqual([QUESTION, QUESTION])
    expect(turns[1]!.trigger).toBe('regenerate-message')
    expect(screen.queryByText(SAVING)).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByText(KEPT)).toHaveAttribute('role', 'status'))
    await end(1)
    expect(sent()).toEqual([QUESTION, QUESTION, RECORD])
  })

  it('goes on with the Retry when the Confirm it waited for failed', async () => {
    render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await press('Confirm: Dentist')
    await end(0, 'failed')
    await press('Retry')
    await answer({ error: 'no' })
    expect(sent()).toEqual([QUESTION, QUESTION])
    expect(screen.queryByText(KEPT)).not.toBeInTheDocument()
    await end(1)
    expect(sent()).toEqual([QUESTION, QUESTION])
  })

  // A record sent past the unanswered question gets Cy to answer it, as a Retry
  // does, so it waits for the other card's save too.
  it('holds a record sent past the failed reply until every Confirm has answered', async () => {
    render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await draw(0, 'proposeMeasureEntry', 'b', {
      measureId: '11111111-1111-4111-8111-111111111111',
      measureName: 'Push-ups',
      value: 20,
      date: '2027-01-05',
      amount: '20 reps',
    })
    await press('Confirm: Dentist')
    await press('Confirm: Log 20 reps for Push-ups')
    await end(0, 'failed')
    await answer()
    expect(sent()).toEqual([QUESTION])
    await answer({ data: { id: 'entry-1' } })
    expect(sent()).toEqual([QUESTION, RECORD])
    await end(1)
    expect(sent()[2]).toBe('[CONFIRMED] Logged 20 reps for Push-ups on 2027-01-05')
  })

  it('waits for "Confirm all" too, and shows each change it made', async () => {
    const change = (id: string, action: string): object => ({
      action,
      entityType: 'event',
      entityId: id,
      operation: 'delete',
      version: 'v1',
    })
    render(surface())
    await ask()
    await draw(0, 'proposeAction', 'a', change('e1', 'Delete Gym'))
    await draw(0, 'proposeAction', 'b', change('e2', 'Delete Run'))
    await press('Confirm all (2)')
    await end(0, 'failed')
    await press('Retry')
    expect(sent()).toEqual([QUESTION])
    await answer({ results: [{ done: true }, { done: true }] })
    expect(sent()).toEqual([QUESTION, QUESTION])
    await waitFor(() => expect(screen.getByText('Confirmed: Delete Gym')).toBeInTheDocument())
    expect(screen.getByText('Confirmed: Delete Run')).toBeInTheDocument()
  })

  it('waits for a change card confirmed on its own', async () => {
    render(surface())
    await ask()
    await draw(0, 'proposeAction', 'a', {
      action: 'Delete Gym',
      entityType: 'event',
      entityId: 'e1',
      operation: 'delete',
      version: 'v1',
    })
    await press('Confirm: Delete Gym')
    await end(0, 'failed')
    await press('Retry')
    expect(sent()).toEqual([QUESTION])
    await answer({ done: true })
    expect(sent()).toEqual([QUESTION, QUESTION])
  })

  // Its card is still on screen and says "Added" itself.
  it('adds no row for a card of an earlier reply', async () => {
    render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await end(0)
    await ask('And the gym?')
    await press('Confirm: Dentist')
    await answer()
    await end(1, 'failed')
    expect(screen.getByText('Added')).toBeInTheDocument()
    expect(screen.queryByText(KEPT)).not.toBeInTheDocument()
  })

  it('leaves the Retry unsent when the surface unmounts while it waits', async () => {
    const view = render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await press('Confirm: Dentist')
    await end(0, 'failed')
    await press('Retry')
    view.unmount()
    await answer()
    // The record still goes: the event is saved, so Cy must hear it.
    expect(sent()).toEqual([QUESTION, RECORD])
  })

  it('moves focus to the messages when Retry is pressed, as its button goes away', async () => {
    render(surface())
    await ask()
    await end(0, 'failed')
    screen.getByRole('button', { name: 'Retry' }).focus()
    await press('Retry')
    expect(screen.getByTestId('chat-scroll')).toHaveFocus()
  })

  // Two saves were open: the first answered lets its line go past the failed
  // reply, but a Retry pressed meanwhile is the newer wish.
  it('posts nothing by itself after a held Retry that fails', async () => {
    render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await draw(0, 'proposeEvent', 'b', event('Gym'))
    await press('Confirm: Dentist')
    await press('Confirm: Gym')
    await end(0, 'failed')
    await answer()
    await press('Retry')
    expect(sent()).toEqual([QUESTION])
    await answer()
    expect(sent()).toEqual([QUESTION, QUESTION])
    await end(1, 'failed')
    expect(sent()).toEqual([QUESTION, QUESTION])
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('posts nothing by itself after a message typed meanwhile fails', async () => {
    render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await draw(0, 'proposeEvent', 'b', event('Gym'))
    await press('Confirm: Dentist')
    await press('Confirm: Gym')
    await end(0, 'failed')
    await answer()
    await ask('Never mind the gym')
    await answer()
    await end(1, 'failed')
    expect(sent()).toEqual([QUESTION, 'Never mind the gym'])
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})

const UNANSWERED: readonly ConversationMessage[] = [{ id: 'm1', role: 'user', content: QUESTION }]
const CUT: readonly ConversationMessage[] = [
  ...UNANSWERED,
  { id: 'm2', role: CUT_OFF_ROLE, content: '' },
]

describe('ChatSurface: a save still open when the chat is left', () => {
  it('holds the Retry of the chat opened again until it has answered', async () => {
    const left = render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await press('Confirm: Dentist')
    await end(0, 'failed')
    left.unmount()
    render(surface({ initialMessages: UNANSWERED }))
    await press('Retry')
    expect(sent()).toEqual([QUESTION])
    await waitFor(() => expect(screen.getByText(SAVING)).toBeInTheDocument())
    await answer()
    expect(sent().filter((content) => content === QUESTION)).toHaveLength(2)
    expect(screen.queryByText(SAVING)).not.toBeInTheDocument()
  })

  it('holds no Retry in another chat', async () => {
    const left = render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await press('Confirm: Dentist')
    await end(0, 'failed')
    left.unmount()
    render(surface({ conversation: { id: 'conv-2', title: 'Other' }, initialMessages: UNANSWERED }))
    await press('Retry')
    expect(sent()).toEqual([QUESTION, QUESTION])
  })

  it('sends a line left behind only once every open save has answered', async () => {
    const left = render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await draw(0, 'proposeEvent', 'b', event('Gym'))
    await press('Confirm: Dentist')
    await press('Confirm: Gym')
    await end(0, 'failed')
    left.unmount()
    await answer()
    expect(sent()).toEqual([QUESTION])
    await answer()
    expect(sent()).toEqual([QUESTION, RECORD])
  })
})

// The popup's Expand carries a card to /chat, where the failed reply's Retry
// waits too. A Retry has Cy draw the card again, so the carried one goes.
describe('ChatSurface: a carried card beside a Retry', () => {
  const carried = (id: string, title: string) => ({
    toolCallId: id,
    title,
    date: '2027-01-05',
    start: '09:00',
    end: '10:00',
  })
  const DENTIST = carried('carried-a', 'Dentist')
  const GYM = carried('carried-b', 'Gym')

  it.each([
    ['failed', UNANSWERED],
    ['was cut off', CUT],
  ])('makes one event after the Retry of a reply that %s', async (_ending, initialMessages) => {
    const onEventResolved = vi.fn()
    render(surface({ initialMessages, carriedProposals: [DENTIST], onEventResolved }))
    expect(confirms('Dentist')).toHaveLength(1)
    await press('Retry')
    expect(confirms('Dentist')).toHaveLength(0)
    // The schedule beside the chat drops its ghost too.
    expect(onEventResolved).toHaveBeenCalledExactlyOnceWith('carried-a', 'denied')
    await draw(0, 'proposeEvent', 'again', event('Dentist'))
    await end(0)
    expect(confirms('Dentist')).toHaveLength(1)
    await press('Confirm: Dentist')
    await answer()
    expect(createEvent).toHaveBeenCalledTimes(1)
    expect(confirms('Dentist')).toHaveLength(0)
  })

  it('keeps the outcome of the one the Retry waited for', async () => {
    render(surface({ initialMessages: UNANSWERED, carriedProposals: [DENTIST, GYM] }))
    await press('Confirm: Dentist')
    await press('Retry')
    expect(sent()).toEqual([])
    await answer()
    expect(sent()).toEqual([QUESTION])
    expect(screen.getByText('Added')).toBeInTheDocument()
    expect(confirms('Gym')).toHaveLength(0)
  })

  it('drops the one whose save failed, with its own Retry', async () => {
    render(surface({ initialMessages: UNANSWERED, carriedProposals: [DENTIST] }))
    await press('Confirm: Dentist')
    await press('Retry')
    await answer({ error: 'no' })
    expect(sent()).toEqual([QUESTION])
    await end(0)
    expect(screen.queryByText('Dentist')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  // Either has Cy answer the question again, as a Retry does.
  it('drops the open ones when a card line goes past the question', async () => {
    render(surface({ initialMessages: UNANSWERED, carriedProposals: [DENTIST, GYM] }))
    await press('Confirm: Dentist')
    await answer()
    expect(sent()).toEqual([RECORD])
    expect(screen.getByText('Added')).toBeInTheDocument()
    expect(confirms('Gym')).toHaveLength(0)
  })

  it('drops the open ones when a typed message goes past it, once its save answered', async () => {
    render(surface({ initialMessages: UNANSWERED, carriedProposals: [DENTIST, GYM] }))
    await press('Confirm: Dentist')
    await ask('And the gym?')
    await answer()
    expect(screen.getByText('Added')).toBeInTheDocument()
    expect(confirms('Gym')).toHaveLength(0)
  })

  it('keeps a card of an answered question', async () => {
    const answered: readonly ConversationMessage[] = [
      ...UNANSWERED,
      { id: 'm2', role: 'assistant', content: 'Here it is.' },
    ]
    render(surface({ initialMessages: answered, carriedProposals: [DENTIST] }))
    nextStatus = 409
    await ask('And the gym?')
    // The refused message was never stored: nothing is answered again.
    await ask('And the gym?')
    expect(sent()).toEqual(['And the gym?'])
    expect(confirms('Dentist')).toHaveLength(1)
  })
})

describe('ChatPopup: what Expand carries after a failed reply', () => {
  const EXPAND = 'Expand to full chat'
  const carriedIds = (): readonly string[] =>
    readPendingProposals('conv-1').map((proposal) => proposal.toolCallId)

  async function openPopup(): Promise<void> {
    render(<ChatPopup />)
    await press('Open Cy')
  }

  it.each(['failed', 'cut'] as const)(
    'leaves out the card of a %s reply once the popup itself retried',
    async (how) => {
      await openPopup()
      await ask()
      await draw(0, 'proposeEvent', 'first', event('Dentist'))
      await end(0, how)
      await press('Retry')
      await draw(1, 'proposeEvent', 'second', event('Dentist'))
      await end(1)
      await press(EXPAND)
      expect(carriedIds()).toEqual(['second'])
    },
  )

  it('still carries a card of an earlier reply, which is on screen', async () => {
    await openPopup()
    await ask('And the gym?')
    await draw(0, 'proposeEvent', 'earlier', event('Gym'))
    await end(0)
    await ask()
    await draw(1, 'proposeEvent', 'first', event('Dentist'))
    await end(1, 'failed')
    await press('Retry')
    await end(2)
    await press(EXPAND)
    expect(carriedIds()).toEqual(['earlier'])
  })

  it('leaves out the failed card when the popup was closed before the Retry', async () => {
    await openPopup()
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    await end(0, 'failed')
    await press('Close panel')
    storedMessages.mockResolvedValue([...UNANSWERED])
    await press('Open Cy')
    await press('Retry')
    await draw(1, 'proposeEvent', 'second', event('Dentist'))
    await end(1)
    await press(EXPAND)
    expect(carriedIds()).toEqual(['second'])
  })

  // Carried while its save is open, the card could be confirmed a second time.
  it('waits for an open save, and carries no card it saved', async () => {
    await openPopup()
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    await press('Confirm: Dentist')
    await end(0, 'failed')
    await press(EXPAND)
    expect(push).not.toHaveBeenCalled()
    await answer()
    expect(push).toHaveBeenCalledExactlyOnceWith('/chat/conv-1')
    expect(carriedIds()).toEqual([])
  })

  it.each(['Close panel', 'New chat'])(
    'goes nowhere when %s is pressed while it waits',
    async (button) => {
      await openPopup()
      await ask()
      await draw(0, 'proposeEvent', 'first', event('Dentist'))
      await press('Confirm: Dentist')
      await press(EXPAND)
      await press(button)
      await answer()
      expect(push).not.toHaveBeenCalled()
    },
  )

  // The left chat's open cards are void, not those of the chat open now.
  it('still carries a new chat its card when a save of the chat left answers', async () => {
    await openPopup()
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    await press('Confirm: Dentist')
    await end(0, 'failed')
    await ask('And the gym?')
    await press('New chat')
    await ask('Plan a run')
    const inNewChat = turns.length - 1
    await draw(inNewChat, 'proposeEvent', 'run', event('Run'))
    await answer()
    await end(inNewChat)
    await press(EXPAND)
    expect(readPendingProposals('conv-new').map((p) => p.toolCallId)).toEqual(['run'])
  })

  // /chat has the card now, and the popup never hears what became of it.
  it('carries a card once', async () => {
    await openPopup()
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    await end(0)
    await press(EXPAND)
    expect(carriedIds()).toEqual(['first'])
    window.sessionStorage.clear()
    await press('Open Cy')
    await press(EXPAND)
    expect(push).toHaveBeenCalledTimes(2)
    expect(carriedIds()).toEqual([])
  })
})
