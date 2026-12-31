import * as React from 'react'
import { returnToDraft } from '@/lib/chat/composer-draft'
import { createConversation } from '@/server/actions/conversations'
import { MAX_CHAT_MESSAGE_LENGTH } from '@/lib/schemas/chat'
import { closeCard, openCards } from '@/lib/chat/open-cards'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { ChatPopup } from './chat-popup'
import { ChatSurface, type ChatSurfaceProps } from './chat-surface'
import { CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import { saveComposerDraft, takeComposerDraft } from '@/lib/chat/composer-draft'
import { announceConversationDeleted } from '@/lib/chat/conversation-deleted'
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
vi.mock('@/server/actions/session-walk', () => ({ saveWalkCheckIn: vi.fn() }))
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn(openSave) }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/chat-action', () => ({
  confirmProposedAction: vi.fn(openSave),
  confirmProposedActions: vi.fn(openSave),
  confirmProposedSeriesChanges: vi.fn(openSave),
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
const route = vi.hoisted(() => ({ pathname: '/calendar' }))
vi.mock('next/navigation', () => ({
  unstable_isUnrecognizedActionError: () => false,
  usePathname: () => route.pathname,
  useRouter: () => ({ push }),
}))

type Ending = 'ok' | 'failed' | 'refused' | 'cut'

interface Turn {
  readonly id: string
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
      messages: { id: string; content: string }[]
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
      id: messages[0]!.id,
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
const SEND_HELD = 'Saving what you confirmed first. Send again in a moment.'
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

function type(text: string): void {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } })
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
  route.pathname = '/calendar'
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
  for (const id of ['conv-1', 'conv-2', 'conv-new']) {
    openCards(id).forEach(({ toolCallId }) => closeCard(id, toolCallId))
  }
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

  it('waits for "Confirm all" of the series cards too, and shows each change it made', async () => {
    const card = (n: number, title: string): object => ({
      seriesId: `00000000-0000-4000-8000-00000000000${n}`,
      title,
      lines: ['Start: 07:00 → 06:30'],
      notes: ['Applies to upcoming sessions.'],
      changes: { startMinutes: 390 },
      version: 'a'.repeat(64),
    })
    const cards = [card(1, 'Kite practice'), card(2, 'Choir')]
    render(surface())
    await ask()
    await draw(0, 'proposeSeriesChanges', 'a', { cards, notes: [], leftOut: {}, zones: {} })
    await press('Confirm all series (2)')
    await end(0, 'failed')
    await press('Retry')
    expect(sent()).toEqual([QUESTION])
    await answer({ results: [{ done: true }, { done: true }] })
    expect(sent()).toEqual([QUESTION, QUESTION])
    const row = (title: string): string =>
      `Confirmed: Change series ${title} · Start: 07:00 → 06:30`
    await waitFor(() => expect(screen.getByText(row('Kite practice'))).toBeInTheDocument())
    expect(screen.getByText(row('Choir'))).toBeInTheDocument()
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
    await answer({ error: 'no' })
    await end(1, 'failed')
    await ask('Never mind the gym')
    await end(2, 'failed')
    await settle()
    expect(sent()).toEqual([QUESTION, RECORD, 'Never mind the gym'])
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})

const UNANSWERED: readonly ConversationMessage[] = [{ id: 'm1', role: 'user', content: QUESTION }]
const CUT: readonly ConversationMessage[] = [
  ...UNANSWERED,
  { id: 'm2', role: CUT_OFF_ROLE, content: '' },
]

const ANSWERED: readonly ConversationMessage[] = [
  ...UNANSWERED,
  { id: 'm2', role: 'assistant', content: 'Here it is.' },
]

// `unfinished`: its reply was still coming when Expand carried it.
const carried = (id: string, title: string, unfinished?: boolean) => ({
  toolCallId: id,
  title,
  date: '2027-01-05',
  start: '09:00',
  end: '10:00',
  ...(unfinished !== undefined && { unfinished }),
})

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
  const DENTIST = carried('carried-a', 'Dentist', true)
  const GYM = carried('carried-b', 'Gym', true)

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

  it('drops the open ones as a typed message goes past it, before any reply', async () => {
    const onEventResolved = vi.fn()
    render(
      surface({ initialMessages: UNANSWERED, carriedProposals: [DENTIST, GYM], onEventResolved }),
    )
    type('And the gym?')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    // At the send itself: a redrawn copy never stands beside the carried one.
    expect(confirms('Gym')).toHaveLength(0)
    expect(confirms('Dentist')).toHaveLength(0)
    expect(onEventResolved.mock.calls).toEqual([
      ['carried-a', 'denied'],
      ['carried-b', 'denied'],
    ])
    await settle()
    expect(sent()).toEqual(['And the gym?'])
  })

  it('keeps a card of an answered question', async () => {
    render(surface({ initialMessages: ANSWERED, carriedProposals: [DENTIST] }))
    nextStatus = 409
    await ask('And the gym?')
    // The refused message was never stored: nothing is answered again.
    await ask('And the gym?')
    expect(sent()).toEqual(['And the gym?'])
    expect(confirms('Dentist')).toHaveLength(1)
  })

  it('keeps a card whose reply had landed by the time a later one fails', async () => {
    render(surface({ initialMessages: ANSWERED, carriedProposals: [DENTIST] }))
    await ask('And the gym?')
    await end(0, 'failed')
    await press('Retry')
    expect(confirms('Dentist')).toHaveLength(1)
  })

  it('keeps a card whose reply lands while the page waits for it', async () => {
    const props = { carriedProposals: [DENTIST] }
    const view = render(surface({ ...props, initialMessages: UNANSWERED, awaitingReply: true }))
    view.rerender(surface({ ...props, initialMessages: ANSWERED }))
    await settle()
    await ask('And the gym?')
    await end(0, 'cut')
    await press('Retry')
    expect(confirms('Dentist')).toHaveLength(1)
  })

  it('drops a card whose reply the page waited for in vain, with its Retry', async () => {
    const props = { carriedProposals: [DENTIST] }
    const view = render(surface({ ...props, initialMessages: UNANSWERED, awaitingReply: true }))
    view.rerender(surface({ ...props, initialMessages: CUT }))
    await settle()
    await press('Retry')
    expect(confirms('Dentist')).toHaveLength(0)
  })
})

// It belongs to a reply that answered: no Retry draws it again.
describe('ChatSurface: a carried card of an answered reply', () => {
  const DENTIST = carried('carried-a', 'Dentist')
  const GYM = carried('carried-b', 'Gym', true)
  const RUN = carried('carried-c', 'Run', false)

  it.each([undefined, 402])('survives a Retry (refused with %s)', async (status) => {
    const onEventResolved = vi.fn()
    const carriedProposals = [DENTIST, GYM, RUN]
    render(surface({ initialMessages: CUT, carriedProposals, onEventResolved }))
    nextStatus = status
    await press('Retry')
    expect(confirms('Dentist')).toHaveLength(1)
    expect(confirms('Run')).toHaveLength(1)
    expect(confirms('Gym')).toHaveLength(0)
    expect(onEventResolved).toHaveBeenCalledExactlyOnceWith('carried-b', 'denied')
  })

  it('survives confirming another card, and a typed message', async () => {
    render(surface({ initialMessages: UNANSWERED, carriedProposals: [DENTIST, RUN] }))
    await press('Confirm: Dentist')
    await answer()
    expect(sent()).toEqual([RECORD])
    expect(confirms('Run')).toHaveLength(1)
    await end(0, 'failed')
    await ask('And the gym?')
    expect(confirms('Run')).toHaveLength(1)
  })
})

describe('ChatSurface: a typed message while a confirmed card is saving', () => {
  it('is held, and kept, while the last question has no answer', async () => {
    const view = render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await press('Confirm: Dentist')
    await end(0, 'failed')
    await ask('Is it booked?')
    expect(sent()).toEqual([QUESTION])
    expect(screen.getByRole('textbox')).toHaveValue('Is it booked?')
    await waitFor(() => expect(screen.getByText(SEND_HELD)).toHaveAttribute('role', 'status'))
    expect(await axe(view.container)).toHaveNoViolations()
    type('Is it booked now?')
    expect(screen.getByRole('textbox')).toHaveValue('Is it booked now?')
    await answer({ error: 'no' })
    // Saved or not, it goes only with another press.
    expect(sent()).toEqual([QUESTION])
    expect(screen.queryByText(SEND_HELD)).not.toBeInTheDocument()
    await press('Send')
    expect(sent()).toEqual([QUESTION, 'Is it booked now?'])
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('is held too after a send that was refused before it was stored', async () => {
    render(surface({ initialMessages: UNANSWERED, carriedProposals: [carried('a', 'Dentist')] }))
    nextStatus = 409
    await ask('Is it booked?')
    await press('Confirm: Dentist')
    await press('Send')
    expect(sent()).toEqual([])
    await waitFor(() => expect(screen.getByText(SEND_HELD)).toBeInTheDocument())
  })

  it('does not say so again for a later save', async () => {
    const carriedProposals = [carried('a', 'Dentist'), carried('b', 'Gym')]
    render(surface({ initialMessages: UNANSWERED, carriedProposals }))
    await press('Confirm: Dentist')
    await ask('Is it booked?')
    await answer({ error: 'no' })
    await press('Confirm: Gym')
    expect(screen.queryByText(SEND_HELD)).not.toBeInTheDocument()
  })

  it('goes at once when the last question is answered', async () => {
    render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await end(0)
    await press('Confirm: Dentist')
    await ask('And the gym?')
    expect(sent()).toEqual([QUESTION, 'And the gym?'])
    expect(screen.queryByText(SEND_HELD)).not.toBeInTheDocument()
  })
})

describe('ChatSurface: the open cards of a failed reply, for the host', () => {
  it.each(['failed', 'refused', 'cut'] as const)(
    'are declined as the reply is %s, the earlier ones not',
    async (how) => {
      const onEventResolved = vi.fn()
      render(surface({ onEventResolved }))
      await ask('And the gym?')
      await draw(0, 'proposeEvent', 'earlier', event('Gym'))
      await end(0)
      await ask()
      await draw(1, 'proposeEvent', 'first', event('Dentist'))
      expect(onEventResolved).not.toHaveBeenCalled()
      await end(1, how)
      expect(onEventResolved).toHaveBeenCalledExactlyOnceWith('first', 'denied')
      expect(confirms('Gym')).toHaveLength(1)
    },
  )
})

describe('ChatSurface: the composer kept as the chat is left', () => {
  it('comes back once in the same chat, and in no other', async () => {
    const left = render(surface())
    type('Half a thou')
    left.unmount()
    const other = render(surface({ conversation: { id: 'conv-2', title: 'Other' } }))
    expect(screen.getByRole('textbox')).toHaveValue('')
    other.unmount()
    render(<React.StrictMode>{surface({ prefill: 'Plan my week' })}</React.StrictMode>)
    expect(screen.getByRole('textbox')).toHaveValue('Half a thou\nPlan my week')
    expect(takeComposerDraft('conv-1')).toBeNull()
  })

  it('keeps no sent message, and drops an older draft of its own', async () => {
    const view = render(surface())
    await ask()
    saveComposerDraft('conv-1', 'older')
    view.unmount()
    expect(takeComposerDraft('conv-1')).toBeNull()
  })

  it('keeps nothing of a deleted chat', () => {
    const view = render(surface())
    type('Half a thou')
    announceConversationDeleted('conv-2')
    announceConversationDeleted('conv-1')
    view.unmount()
    expect(window.sessionStorage).toHaveLength(0)
    const other = render(surface())
    type('Half a thou')
    announceConversationDeleted('conv-2')
    other.unmount()
    expect(takeComposerDraft('conv-1')).toBe('Half a thou')
  })

  // Not typed: kept, it would hide the next quick action's own text.
  it('keeps no untouched prefill, unless its send was refused', async () => {
    const untouched = render(surface({ prefill: 'Plan my week' }))
    untouched.unmount()
    expect(takeComposerDraft('conv-1')).toBeNull()
    const refused = render(surface({ prefill: 'Plan my week' }))
    nextStatus = 409
    await press('Send')
    expect(screen.getByRole('textbox')).toHaveValue('Plan my week')
    refused.unmount()
    expect(takeComposerDraft('conv-1')).toBe('Plan my week')
  })
})

const EXPAND = 'Expand to full chat'

async function openPopup(): Promise<ReturnType<typeof render>> {
  const view = render(<ChatPopup />)
  await press('Open Cy')
  return view
}

// Strict mode mounts, unmounts and mounts again: the draft is taken, kept and taken.
describe.each([
  ['in strict mode', React.StrictMode],
  ['as the live site renders', React.Fragment],
] as const)('ChatSurface: a kept draft, %s', (_how, Mode) => {
  it('comes back once', () => {
    saveComposerDraft('conv-1', 'Half a thought')
    render(<Mode>{surface()}</Mode>)
    expect(screen.getByRole('textbox')).toHaveValue('Half a thought')
  })

  it('goes before a prompt, and after another text handed back', () => {
    saveComposerDraft('conv-1', 'Half a thought')
    render(<Mode>{surface({ prefill: 'Plan my week' })}</Mode>)
    expect(screen.getByRole('textbox')).toHaveValue('Half a thought\nPlan my week')
    act(() => returnToDraft('conv-1', 'Do not lose me'))
    expect(screen.getByRole('textbox')).toHaveValue('Do not lose me\nHalf a thought\nPlan my week')
  })
})

describe('ChatPopup: what Expand carries after a failed reply', () => {
  const carriedIds = (): readonly string[] =>
    readPendingProposals('conv-1').map((proposal) => proposal.toolCallId)
  const marks = (): readonly (readonly [string, boolean])[] =>
    readPendingProposals('conv-1').map((p) => [p.toolCallId, p.unfinished === true])

  it.each(['failed', 'refused', 'cut'] as const)(
    'leaves out the open card of a %s reply, with no Retry pressed',
    async (how) => {
      await openPopup()
      await ask('And the gym?')
      await draw(0, 'proposeEvent', 'earlier', event('Gym'))
      await end(0)
      await ask()
      await draw(1, 'proposeEvent', 'first', event('Dentist'))
      await end(1, how)
      await press(EXPAND)
      expect(marks()).toEqual([['earlier', false]])
    },
  )

  it('marks the card of a reply still coming, not that of an answered one', async () => {
    await openPopup()
    await ask('And the gym?')
    await draw(0, 'proposeEvent', 'earlier', event('Gym'))
    await end(0)
    await ask()
    await draw(1, 'proposeEvent', 'first', event('Dentist'))
    await press(EXPAND)
    expect(marks()).toEqual([
      ['earlier', false],
      ['first', true],
    ])
  })

  it.each([
    ['failed', UNANSWERED, []],
    ['answered', ANSWERED, [['first', false]]],
  ] as const)(
    'settles the card of a reply that %s while the popup was closed',
    async (_how, stored, expected) => {
      await openPopup()
      await ask()
      await draw(0, 'proposeEvent', 'first', event('Dentist'))
      await press('Close panel')
      // The server stores the question under the id the browser gave it.
      storedMessages.mockResolvedValue(
        stored.map((m) => (m.role === 'user' ? { ...m, id: turns[0]!.id } : m)),
      )
      await press('Open Cy')
      await press(EXPAND)
      expect(marks()).toEqual(expected)
    },
  )

  it('leaves out a card it does not show, not that of a reply still coming', async () => {
    await openPopup()
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    await press('Close panel')
    // Reopened with no history read, so nothing says how that reply ended.
    storedMessages.mockRejectedValueOnce(new Error('Unauthorized'))
    await press('Open Cy')
    expect(confirms('Dentist')).toHaveLength(0)
    await ask()
    await draw(1, 'proposeEvent', 'second', event('Dentist'))
    expect(confirms('Dentist')).toHaveLength(1)
    await press(EXPAND)
    expect(marks()).toEqual([['second', true]])
  })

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

  it('carries a card again until it is declined, on whichever surface', async () => {
    await openPopup()
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    await end(0)
    await press(EXPAND)
    expect(carriedIds()).toEqual(['first'])
    cleanup()
    render(surface({ carriedProposals: readPendingProposals('conv-1') }))
    await press('Deny: Dentist')
    fireEvent.click(screen.getAllByRole('button', { name: 'Send' })[0]!)
    await settle()
    cleanup()
    await openPopup()
    expect(confirms('Dentist')).toHaveLength(0)
    expect(screen.getByText('Declined')).toBeInTheDocument()
    await press(EXPAND)
    expect(readPendingProposals('conv-1')).toMatchObject([
      { toolCallId: 'first', outcome: 'denied' },
    ])
  })
})

describe('ChatPopup: Expand while it waits for a save', () => {
  async function waiting(): Promise<ReturnType<typeof render>> {
    const view = await openPopup()
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    await end(0)
    await press('Confirm: Dentist')
    await press(EXPAND)
    return view
  }

  it('shows it is busy, and goes once however often it is pressed', async () => {
    await waiting()
    const button = screen.getByRole('button', { name: EXPAND })
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button.querySelector('.animate-spin')).not.toBeNull()
    expect(screen.getByText('Opening the full chat…')).toHaveAttribute('role', 'status')
    expect(await axe(button.parentElement!)).toHaveNoViolations()
    await press(EXPAND)
    await press(EXPAND)
    await answer()
    expect(push).toHaveBeenCalledExactlyOnceWith('/chat/conv-1')
  })

  it('is ready again once the popup was closed and opened', async () => {
    await waiting()
    await press('Close panel')
    await press('Open Cy')
    expect(screen.getByRole('button', { name: EXPAND })).not.toHaveAttribute('aria-disabled')
    await press(EXPAND)
    await answer()
    expect(push).toHaveBeenCalledTimes(1)
  })

  it('goes nowhere once the popup is gone', async () => {
    const view = await waiting()
    view.unmount()
    await answer()
    expect(push).not.toHaveBeenCalled()
  })

  it('goes nowhere once the person is on another page', async () => {
    const view = await waiting()
    route.pathname = '/goals'
    view.rerender(<ChatPopup />)
    await answer()
    expect(push).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: EXPAND })).not.toHaveAttribute('aria-disabled')
  })

  it('carries the text typed while it waited', async () => {
    await waiting()
    type('And on Friday?')
    await answer()
    expect(push).toHaveBeenCalledTimes(1)
    render(surface())
    expect(screen.getByRole('textbox')).toHaveValue('And on Friday?')
  })
})

describe('ChatPopup: the composer kept as it closes', () => {
  it('comes back when the popup is opened again', async () => {
    await openPopup()
    type('Half a thou')
    await press('Close panel')
    await press('Open Cy')
    expect(screen.getByRole('textbox')).toHaveValue('Half a thou')
  })

  it('goes with Expand to the chat it creates', async () => {
    await openPopup()
    await press('New chat')
    type('Plan a run')
    await press(EXPAND)
    expect(push).toHaveBeenCalledExactlyOnceWith('/chat/conv-new')
    expect(takeComposerDraft('conv-new')).toBe('Plan a run')
    expect(takeComposerDraft('conv-1')).toBeNull()
  })

  it('goes with Expand when it is an untouched prefill', async () => {
    render(<ChatPopup />)
    act(() => {
      window.dispatchEvent(new CustomEvent('open-chat', { detail: { prefill: 'Plan my week' } }))
    })
    await settle()
    await press(EXPAND)
    expect(takeComposerDraft('conv-1')).toBe('Plan my week')
  })
})

describe('ChatSurface: a text too long to send', () => {
  const LIMIT = 50_000

  it.each([
    [1, 'This message is 1 character too long to send. Shorten it and try again.'],
    [1234, 'This message is 1,234 characters too long to send. Shorten it and try again.'],
  ])('says by how much (%i) when Send is pressed, until it is edited', async (over, message) => {
    const view = render(surface())
    await ask('x'.repeat(LIMIT + over))
    expect(sent()).toEqual([])
    expect(screen.getByRole('alert')).toHaveTextContent(message)
    expect(await axe(view.container)).toHaveNoViolations()
    type('x'.repeat(LIMIT))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await press('Send')
    expect(sent()).toHaveLength(1)
  })
})

it('gives back only the reason typed on a refused decline, not its title', async () => {
  render(surface())
  await ask()
  await draw(0, 'proposeEvent', 'a', event('Doctor reason: knee'))
  await end(0)
  nextStatus = 409
  await press('Deny: Doctor reason: knee')
  fireEvent.click(screen.getAllByRole('button', { name: 'Send' })[0]!)
  await settle()
  expect(screen.getByRole('textbox')).toHaveValue('')
})

describe('An open card belongs to its conversation and its reply', () => {
  const carriedIds = (): string[] => readPendingProposals('conv-1').map((p) => p.toolCallId)
  const asked = (): ConversationMessage[] => [{ id: turns[0]!.id, role: 'user', content: QUESTION }]

  it('is shown again as the popup reopens on its chat, and on no other', async () => {
    const popup = await openPopup()
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    await end(0)
    popup.unmount()
    const other = render(surface({ conversation: { id: 'conv-2', title: 'Other' } }))
    await settle()
    expect(confirms('Dentist')).toHaveLength(0)
    other.unmount()
    storedMessages.mockResolvedValue([...asked(), { id: 'r', role: 'assistant', content: 'Ok' }])
    await openPopup()
    expect(confirms('Dentist')).toHaveLength(1)
    await press(EXPAND)
    expect(carriedIds()).toEqual(['first'])
  })

  it('is not shown while its reply is awaited, and is once that has landed', async () => {
    const first = render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    first.unmount()
    const view = render(surface({ initialMessages: asked(), awaitingReply: true }))
    await settle()
    expect(confirms('Dentist')).toHaveLength(0)
    const stored = [...asked(), { id: 'r', role: 'assistant' as const, content: 'Ok' }]
    view.rerender(surface({ initialMessages: stored }))
    await settle()
    expect(confirms('Dentist')).toHaveLength(1)
  })

  it('goes for good when its reply failed and /chat answered the question', async () => {
    await openPopup()
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    await press('Close panel')
    storedMessages.mockResolvedValue(asked())
    const page = render(surface({ initialMessages: asked() }))
    await settle()
    page.unmount()
    storedMessages.mockResolvedValue([...asked(), { id: 'r', role: 'assistant', content: 'Ok' }])
    await press('Open Cy')
    expect(confirms('Dentist')).toHaveLength(0)
    await press(EXPAND)
    expect(carriedIds()).toEqual([])
  })
})

describe('An open card while another card is being saved', () => {
  // Hidden only: the reply is settled, or the Retry's answer would count as its own.
  it('goes for good when its reply failed, before the save answers', async () => {
    await openPopup()
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    await draw(0, 'proposeEvent', 'saving', event('Gym'))
    await press('Confirm: Gym')
    await press('Close panel')
    storedMessages.mockResolvedValue([{ id: turns[0]!.id, role: 'user', content: QUESTION }])
    await press('Open Cy')
    await press('Retry')
    await answer()
    const retried = turns.findIndex((t) => t.trigger === 'regenerate-message')
    await draw(retried, 'proposeEvent', 'second', event('Dentist'))
    await end(retried)
    expect(confirms('Dentist')).toHaveLength(1)
  })

  it('is not live again, on reopening, until the save has answered', async () => {
    await openPopup()
    await ask()
    await draw(0, 'proposeEvent', 'first', event('Dentist'))
    await end(0)
    await press('Confirm: Dentist')
    await press('Close panel')
    storedMessages.mockResolvedValue([
      { id: turns[0]!.id, role: 'user', content: QUESTION },
      { id: 'r', role: 'assistant', content: 'Ok' },
    ])
    await press('Open Cy')
    expect(confirms('Dentist')).toHaveLength(0)
    await answer({ error: 'no' })
    expect(confirms('Dentist')).toHaveLength(1)
  })
})

describe('Text whose send fails after the chat was left', () => {
  it.each([409, 401, 'lost'] as const)('is the draft of its chat (%s)', async (how) => {
    let finish: () => void = () => {}
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve, reject) => {
            finish = () =>
              how === 'lost'
                ? reject(new TypeError('Failed to fetch'))
                : resolve(new Response('{}', { status: how }))
          }),
      ),
    )
    const view = render(surface())
    await ask('Do not lose me')
    type('And this')
    view.unmount()
    await act(async () => finish())
    await settle()
    expect(takeComposerDraft('conv-1')).toBe('Do not lose me\nAnd this')
    expect(takeComposerDraft('conv-2')).toBeNull()
  })
})

describe('What is sent as the chat is left', () => {
  it('keeps no draft of a message that got through', async () => {
    // As the browser does, it rejects once its signal is aborted.
    vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('gone', 'AbortError')))
      })
    })
    const view = render(surface())
    await ask('Stored')
    view.unmount()
    await settle()
    expect(takeComposerDraft('conv-1')).toBeNull()
  })

  it('keeps no draft in a chat deleted before the send failed', async () => {
    let refuse: () => void = () => {}
    const held = new Promise<Response>((resolve) => {
      refuse = () => resolve(new Response('{}', { status: 401 }))
    })
    vi.stubGlobal('fetch', () => held)
    const view = render(surface())
    await ask('Do not lose me')
    announceConversationDeleted('conv-1')
    view.unmount()
    await act(async () => refuse())
    await settle()
    expect(takeComposerDraft('conv-1')).toBeNull()
  })

  it('keeps the reason of a decline that waited for the reply, then was refused', async () => {
    const view = render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await press('Deny: Dentist')
    fireEvent.change(screen.getAllByRole('textbox')[0]!, { target: { value: 'Too early' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Send' })[0]!)
    await settle()
    nextStatus = 429
    view.unmount()
    await settle()
    expect(nextStatus).toBeUndefined()
    expect(takeComposerDraft('conv-1')).toBe('Too early')
  })

  it('keeps no draft of a message that got through when the card line after it fails', async () => {
    const view = render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await end(0)
    await press('Confirm: Dentist')
    const route = fetch
    let open: () => void = () => {}
    const opened = new Promise<void>((resolve) => (open = resolve))
    vi.stubGlobal('fetch', async (...request: Parameters<typeof fetch>) => {
      await opened
      return route(...request)
    })
    await ask('Stored')
    view.unmount()
    await act(async () => open())
    await settle()
    expect(sent()).toEqual([QUESTION, 'Stored'])
    nextStatus = 401
    await answer()
    expect(nextStatus).toBeUndefined()
    expect(takeComposerDraft('conv-1')).toBeNull()
  })
})

// The route answers these before it stores anything, a 500 at any point.
describe.each([402, 403, 429, 503])('Text the route refused with a %s', (status) => {
  let refuse: () => void
  const hold = (): void => {
    const held = new Promise<Response>((resolve) => {
      refuse = () => resolve(new Response('{}', { status }))
    })
    vi.stubGlobal('fetch', () => held)
  }
  const refused = async (): Promise<void> => {
    await act(async () => refuse())
    await settle()
  }

  it('is the draft of its chat when that was closed before the answer', async () => {
    const view = render(surface())
    hold()
    await ask('Do not lose me')
    type('And this')
    view.unmount()
    await refused()
    expect(takeComposerDraft('conv-1')).toBe('Do not lose me\nAnd this')
  })

  it('stays on screen, and is the draft once the chat is closed', async () => {
    const view = render(surface())
    hold()
    await ask('Do not lose me')
    await refused()
    expect(screen.getByText('Do not lose me')).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue('')
    type('And this')
    view.unmount()
    expect(takeComposerDraft('conv-1')).toBe('Do not lose me\nAnd this')
  })
})

// A chat can be closed while it is still being created: its send goes out after.
it.each([401, 402, 403, 409, 429, 503])(
  'keeps the text as the draft when a chat closed during its creation is refused with a %s',
  async (status) => {
    let created: () => void = () => {}
    const ensure = new Promise<{ id: string }>((resolve) => {
      created = () => resolve({ id: 'conv-new' })
    })
    const view = render(surface({ conversation: null, onEnsureConversation: () => ensure }))
    await ask('Do not lose me')
    view.unmount()
    nextStatus = status
    await act(async () => created())
    await settle()
    expect(nextStatus).toBeUndefined()
    expect(takeComposerDraft('conv-new')).toBe('Do not lose me')
  },
)

describe('Text the route refused, sent again', () => {
  const refusedOnce = async (): Promise<ReturnType<typeof render>> => {
    const view = render(surface())
    nextStatus = 429
    await ask('Do not lose me')
    return view
  }

  it('is no draft once its Retry, or the same text typed again, went through', async () => {
    const retried = await refusedOnce()
    await press('Retry')
    await end(0)
    retried.unmount()
    expect(takeComposerDraft('conv-1')).toBeNull()
    const typed = await refusedOnce()
    await ask('Do not lose me')
    await end(1)
    typed.unmount()
    expect(takeComposerDraft('conv-1')).toBeNull()
  })

  it('is no draft once the same text went through with a space after it', async () => {
    const view = await refusedOnce()
    await ask('Do not lose me ')
    await end(0)
    view.unmount()
    expect(takeComposerDraft('conv-1')).toBeNull()
  })

  it.each([409, 401])('is in the composer, once, after a Retry that meets a %s', async (status) => {
    const view = await refusedOnce()
    nextStatus = status
    await press('Retry')
    expect(screen.getByRole('textbox')).toHaveValue('Do not lose me')
    expect(screen.queryByText('Do not lose me', { selector: ':not(textarea)' })).toBeNull()
    // As after any first send: Send sends it again, not the error row.
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    view.unmount()
    expect(takeComposerDraft('conv-1')).toBe('Do not lose me')
  })

  it('is kept with the next one when signing in again leaves the page', async () => {
    await refusedOnce()
    nextStatus = 401
    await ask('Second text')
    window.dispatchEvent(new Event('pagehide'))
    expect(takeComposerDraft('conv-1')).toBe('Do not lose me\nSecond text')
  })

  it('is the draft once, when the chat is closed during a Retry that is refused too', async () => {
    const view = await refusedOnce()
    let refuse: () => void = () => {}
    const held = new Promise<Response>((resolve) => {
      refuse = () => resolve(new Response('{}', { status: 503 }))
    })
    vi.stubGlobal('fetch', () => held)
    await press('Retry')
    view.unmount()
    expect(takeComposerDraft('conv-1')).toBeNull()
    await act(async () => refuse())
    await settle()
    expect(takeComposerDraft('conv-1')).toBe('Do not lose me')
  })

  it('is the draft when the error row reloads the page', async () => {
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
    render(surface())
    nextStatus = 403
    await ask('Do not lose me')
    type('And this')
    await press('Reload to continue')
    expect(reload).toHaveBeenCalledTimes(1)
    expect(takeComposerDraft('conv-1')).toBe('Do not lose me\nAnd this')
    reload.mockRestore()
  })

  it('is not what a card line sends, so its Retry stays after a 409', async () => {
    render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await end(0)
    await press('Confirm: Dentist')
    nextStatus = 429
    await answer()
    nextStatus = 409
    await press('Retry')
    await press('Retry')
    expect(sent()).toEqual([QUESTION, RECORD])
  })

  it('is no draft after a 500, which can come after it was stored', async () => {
    const view = render(surface())
    nextStatus = 500
    await ask('Do not lose me')
    view.unmount()
    expect(takeComposerDraft('conv-1')).toBeNull()
  })
})

describe('ChatPopup: prompts, Expand and the too-long error', () => {
  it('puts a text handed back in the composer that is open on its chat', () => {
    render(surface())
    type('And this')
    act(() => returnToDraft('conv-1', 'Do not lose me'))
    expect(screen.getByRole('textbox')).toHaveValue('Do not lose me\nAnd this')
  })

  it('says nothing when a failed creation belongs to an Expand called off', async () => {
    await openPopup()
    await press('New chat')
    let fail: (error: Error) => void = () => {}
    vi.mocked(createConversation).mockImplementationOnce(
      () => new Promise((_resolve, reject) => (fail = reject)),
    )
    await press(EXPAND)
    await press('New chat')
    await act(async () => fail(new Error('down')))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(push).not.toHaveBeenCalled()
  })

  it('does not bring back a prompt that was sent', async () => {
    const view = await openPopup()
    act(() => {
      window.dispatchEvent(new CustomEvent('open-chat', { detail: { prefill: 'Plan my week' } }))
    })
    await settle()
    await press('Send')
    await end(0)
    // Another page and back mounts the composer anew.
    route.pathname = '/chat/conv-1'
    view.rerender(<ChatPopup />)
    route.pathname = '/calendar'
    view.rerender(<ChatPopup />)
    await settle()
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('says so when the chat cannot be created, and goes nowhere', async () => {
    await openPopup()
    await press('New chat')
    vi.mocked(createConversation).mockRejectedValueOnce(new Error('down'))
    await press(EXPAND)
    expect(screen.getByRole('alert')).toHaveTextContent("The full chat didn't open. Try again.")
    expect(push).not.toHaveBeenCalled()
  })

  it('stops saying so at the next send', async () => {
    await openPopup()
    await press('New chat')
    vi.mocked(createConversation).mockRejectedValueOnce(new Error('down'))
    await press(EXPAND)
    expect(screen.getByRole('alert')).toBeInTheDocument()
    await ask()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each(['two presses', 'a first send'])('creates one chat for %s', async (how) => {
    await openPopup()
    await press('New chat')
    let create: (row: never) => void = () => {}
    vi.mocked(createConversation).mockClear()
    vi.mocked(createConversation).mockImplementation(
      () => new Promise((resolve) => (create = resolve)),
    )
    if (how === 'a first send') await ask()
    else await press(EXPAND)
    await press(EXPAND)
    await act(async () => create({ id: 'conv-new' } as never))
    await settle()
    vi.mocked(createConversation).mockResolvedValue({ id: 'conv-new' } as never)
    expect(createConversation).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledTimes(1)
  })

  it('ties the too-long error to the composer, and announces each press', async () => {
    render(surface())
    await ask('x'.repeat(MAX_CHAT_MESSAGE_LENGTH + 1))
    const first = screen.getByRole('alert')
    const box = screen.getByRole('textbox')
    expect(box).toHaveAttribute('aria-invalid', 'true')
    expect(box.getAttribute('aria-describedby')).toContain(first.id)
    await press('Send')
    expect(screen.getByRole('alert')).not.toBe(first)
  })
})

it.each([401, 'lost'] as const)(
  'keeps the reason of a decline that fails after the chat was left (%s)',
  async (how) => {
    const view = render(surface())
    await ask()
    await draw(0, 'proposeEvent', 'a', event('Dentist'))
    await end(0)
    let answerSend: () => void = () => {}
    const waiting = new Promise<void>((resolve) => (answerSend = resolve))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await waiting
        if (how === 'lost') throw new TypeError('Failed to fetch')
        return new Response('{}', { status: how })
      }),
    )
    await press('Deny: Dentist')
    fireEvent.change(screen.getAllByRole('textbox')[0]!, { target: { value: 'Too early' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Send' })[0]!)
    await settle()
    view.unmount()
    await act(async () => answerSend())
    await settle()
    expect(takeComposerDraft('conv-1')).toBe('Too early')
  },
)
