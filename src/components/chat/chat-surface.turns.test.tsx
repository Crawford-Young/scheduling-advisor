import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { ChatSurface } from './chat-surface'
import { CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import { REPLY_PENDING_WINDOW_MS } from '@/lib/chat/reply-pending'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'
import { getTokenBalanceAction } from '@/server/actions/tokens'
import type { ConversationMessage } from '@/server/queries/conversations'

// cybond-specs#50: card lines against the real useChat and the real panel. The
// fetch stub holds the route's per-user turn lock and lets each test end a turn.

const actionResolvers = vi.hoisted((): (() => void)[] => [])

vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: vi.fn() }))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(
    () =>
      new Promise((resolve) => {
        actionResolvers.push(() => resolve({ data: { id: 'event-1' } }))
      }),
  ),
}))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/chat-action', () => ({ confirmProposedAction: vi.fn() }))
vi.mock('@/components/chat/use-day-events', () => ({
  useDayEvents: () => ({
    range: { startHour: 6, endHour: 22 },
    lookup: { status: 'ready', events: [] },
  }),
  useWeekEvents: () => ({ status: 'ready', events: [] }),
}))
vi.mock('@/server/actions/tokens', () => ({ getTokenBalanceAction: vi.fn(async () => 50) }))
vi.mock('@/server/actions/conversations', () => ({ setConversationTitle: vi.fn(async () => {}) }))
const reportErrorMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportError: reportErrorMock }))

// 'lost': the connection drops part way, with no word from the route.
type Ending = 'ok' | 'refused' | 'failed' | 'lost'

interface Turn {
  readonly content: string
  readonly send: (parts: readonly object[]) => void
  readonly end: (ending?: Ending) => void
}

let turns: Turn[] = []
let conflicts: string[] = []
// Every POST, answered or not.
let posts: string[] = []
// A status here answers the next POST with that HTTP error instead of a stream.
let nextStatus: number | undefined
// The route's per-user turn lock. A test can hold it for a turn the server
// runs on its own: one a reload waits for, or one the page stopped reading.
let locked = false

function stubRoute(): void {
  locked = false
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const content = (JSON.parse(init.body) as { messages: { content: string }[] }).messages[0]!
      .content
    posts.push(content)
    if (nextStatus !== undefined) {
      const status = nextStatus
      nextStatus = undefined
      return new Response('{}', { status })
    }
    if (locked) {
      conflicts.push(content)
      return new Response('{"error":"turn_in_flight","here":true}', { status: 409 })
    }
    locked = true
    const encoder = new TextEncoder()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    // useChat cancels the body when the surface unmounts; the turn runs on.
    let cancelled = false
    const send = (part: object): void =>
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(part)}\n\n`))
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
      content,
      send: (parts) => parts.forEach(send),
      end: (ending = 'ok') => {
        locked = false
        if (cancelled) return
        if (ending === 'lost') {
          controller.error(new TypeError('network error'))
          return
        }
        if (ending === 'failed') send({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE })
        else {
          send({ type: 'finish', finishReason: ending === 'ok' ? 'stop' : 'content-filter' })
        }
        controller.close()
      },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  })
}

const sent = (): string[] => turns.map((t) => t.content)

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
}

async function endTurn(index: number, ending?: Ending): Promise<void> {
  await act(async () => turns[index]!.end(ending))
  await settle()
}

const proposal = (id: string, title: string) => ({
  toolCallId: id,
  title,
  date: '2027-01-05',
  start: '09:00',
  end: '10:00',
})
const CARDS = [proposal('a', 'Gym'), proposal('b', 'Run'), proposal('c', 'Swim')]
const signal = (title: string): string => `[CONFIRMED] ${title} — 2027-01-05 09:00–10:00`

interface Options {
  readonly history?: readonly ConversationMessage[]
  readonly awaitingReply?: boolean
}

function surface({ history = [], awaitingReply = false }: Options = {}): React.JSX.Element {
  return (
    <ChatSurface
      conversation={{ id: 'conv-1', title: 'Plan' }}
      initialMessages={history}
      initialTokenBalance={50}
      carriedProposals={CARDS}
      awaitingReply={awaitingReply}
    />
  )
}

/** Press a card's confirm; its server action stays open. */
async function press(title: string): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: `Confirm: ${title}` }))
  await settle()
}

/** Let the oldest open card action answer. */
async function resolveAction(): Promise<void> {
  await act(async () => actionResolvers.shift()!())
  await settle()
}

async function confirm(title: string): Promise<void> {
  await press(title)
  await resolveAction()
}

async function type(text: string): Promise<void> {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await settle()
}

const retryButton = (): HTMLElement | null => screen.queryByRole('button', { name: 'Retry' })
const DROPPED = "Cy didn't get your last card response."
const WAITING = 'Your card response is waiting to send. Reloading drops it.'
const WAITING_MANY = 'Your card responses are waiting to send. Reloading drops them.'

/** Run the clock on: the surface is gone, so only its sends are left to watch. */
async function elapse(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

const question: ConversationMessage = { id: 'm1', role: 'user', content: 'Plan my week' }
// The most a line held at unmount may ask the route: it must stay a few, not a flood.
const MOST_POSTS_PER_LINE = 11
const MINUTE_MS = 60_000

describe('ChatSurface against the real useChat', () => {
  const originalScrollIntoView = Element.prototype.scrollIntoView

  beforeEach(() => {
    turns = []
    conflicts = []
    posts = []
    nextStatus = undefined
    actionResolvers.length = 0
    reportErrorMock.mockClear()
    Element.prototype.scrollIntoView = () => {}
    stubRoute()
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    // Unmount while the stub still answers: lines still held go out on unmount.
    cleanup()
    await settle()
    Element.prototype.scrollIntoView = originalScrollIntoView
    vi.unstubAllGlobals()
  })

  it('sends two cards confirmed while idle one turn at a time', async () => {
    render(surface())
    await press('Gym')
    await press('Run')
    await resolveAction()
    await resolveAction()
    expect(sent()).toEqual([signal('Gym')])
    await endTurn(0)
    expect(sent()).toEqual([signal('Gym'), signal('Run')])
    expect(conflicts).toEqual([])
  })

  it('holds a card whose action resolves after a typed send', async () => {
    render(surface())
    await press('Gym')
    await type('Hello')
    await resolveAction()
    expect(sent()).toEqual(['Hello'])
    await endTurn(0)
    expect(sent()).toEqual(['Hello', signal('Gym')])
    expect(conflicts).toEqual([])
  })

  it.each(['failed', 'refused'] as const)(
    'keeps Retry offered when the turn ahead of a held line %s',
    async (ending) => {
      render(surface())
      await type('Hello')
      await confirm('Gym')
      await endTurn(0, ending)
      expect(sent()).toEqual(['Hello'])
      expect(retryButton()).toBeInTheDocument()
      fireEvent.click(retryButton()!)
      await settle()
      await endTurn(1)
      expect(sent()).toEqual(['Hello', 'Hello', signal('Gym')])
    },
  )

  it.each([
    ['ends on the unanswered question', []],
    ['ends on a cut-off marker', [{ id: 'm2', role: CUT_OFF_ROLE, content: '' }]],
  ] as const)('offers Retry, not the held line, when a reload wait %s', async (_name, tail) => {
    const question: ConversationMessage = { id: 'm1', role: 'user', content: 'Plan my week' }
    const history = [question]
    const view = render(surface({ history, awaitingReply: true }))
    await confirm('Gym')
    view.rerender(surface({ history: [...history, ...tail] }))
    await settle()
    expect(sent()).toEqual([])
    expect(retryButton()).toBeInTheDocument()
  })

  it('sends the held line once the reply a reload waited for has landed', async () => {
    const question: ConversationMessage = { id: 'm1', role: 'user', content: 'Plan my week' }
    const view = render(surface({ history: [question], awaitingReply: true }))
    await confirm('Gym')
    expect(sent()).toEqual([])
    view.rerender(
      surface({ history: [question, { id: 'm2', role: 'assistant', content: 'Done.' }] }),
    )
    await settle()
    expect(sent()).toEqual([signal('Gym')])
  })

  it('keeps first-in order for a card pressed beside an error row', async () => {
    render(surface())
    await type('Hello')
    await confirm('Gym')
    await endTurn(0, 'failed')
    await confirm('Run')
    expect(sent()).toEqual(['Hello', signal('Gym')])
    await endTurn(1)
    expect(sent()).toEqual(['Hello', signal('Gym'), signal('Run')])
  })

  it.each([400, 401, 402, 403])(
    'drops held lines behind a %s with a notice instead of keeping them unsent',
    async (status) => {
      render(surface())
      await press('Gym')
      nextStatus = status
      await type('Hello')
      await resolveAction()
      await waitFor(() => expect(screen.getByText(DROPPED)).toBeInTheDocument())
      await confirm('Run')
      expect(sent()).toEqual([])
      expect(screen.getByText(DROPPED)).toBeInTheDocument()
    },
  )

  // Closing the popup, New chat or Expand unmounts the surface while a card's
  // action may still be on its way: the event is written, so Cy must hear it.
  it('sends a card line whose action answers after the surface unmounts', async () => {
    const view = render(surface())
    await press('Gym')
    view.unmount()
    await resolveAction()
    expect(sent()).toEqual([signal('Gym')])
    expect(conflicts).toEqual([])
  })

  it('sends lines answering after unmount one turn at a time, oldest first', async () => {
    const view = render(surface())
    await press('Gym')
    await press('Run')
    view.unmount()
    await resolveAction()
    await resolveAction()
    expect(sent()).toEqual([signal('Gym')])
    await endTurn(0)
    expect(sent()).toEqual([signal('Gym'), signal('Run')])
    expect(conflicts).toEqual([])
  })

  it('sends the lines still held when the surface unmounts, in order', async () => {
    const view = render(surface())
    await type('Hello')
    await confirm('Gym')
    await confirm('Run')
    await endTurn(0, 'failed')
    expect(sent()).toEqual(['Hello'])
    view.unmount()
    await settle()
    expect(sent()).toEqual(['Hello', signal('Gym')])
    await endTurn(1)
    expect(sent()).toEqual(['Hello', signal('Gym'), signal('Run')])
    expect(conflicts).toEqual([])
  })

  // While the popup creates its conversation nothing is on the wire yet, but a
  // send is: a card answering then must not count as pressed with nothing running.
  it('keeps Retry offered for a typed turn whose create a card answered during', async () => {
    let created!: (value: { id: string }) => void
    render(
      <ChatSurface
        conversation={null}
        initialMessages={[]}
        initialTokenBalance={50}
        carriedProposals={CARDS}
        onEnsureConversation={() =>
          new Promise((resolve) => {
            created = resolve
          })
        }
      />,
    )
    await press('Gym')
    await type('Hello')
    await resolveAction()
    await act(async () => created({ id: 'conv-1' }))
    await settle()
    expect(sent()).toEqual(['Hello'])
    await endTurn(0, 'failed')
    expect(sent()).toEqual(['Hello'])
    expect(retryButton()).toBeInTheDocument()
  })

  it('says a held line is waiting while a turn that did not end well holds it', async () => {
    render(surface())
    await type('Hello')
    await confirm('Gym')
    expect(screen.queryByText(WAITING)).not.toBeInTheDocument()
    await endTurn(0, 'failed')
    await waitFor(() => expect(screen.getByText(WAITING)).toBeInTheDocument())
    fireEvent.click(retryButton()!)
    await settle()
    expect(screen.queryByText(WAITING)).not.toBeInTheDocument()
    await endTurn(1)
    expect(sent()).toEqual(['Hello', 'Hello', signal('Gym')])
    expect(screen.queryByText(WAITING)).not.toBeInTheDocument()
  })

  it('clears the notice on the next send, with no accessibility violations beside it', async () => {
    const view = render(surface())
    await press('Gym')
    nextStatus = 400
    await type('Hello')
    await resolveAction()
    await waitFor(() => expect(screen.getByText(DROPPED)).toBeInTheDocument())
    expect(await axe(view.container)).toHaveNoViolations()
    await type('Again')
    await waitFor(() => expect(screen.queryByText(DROPPED)).not.toBeInTheDocument())
  })
  // useChat stops reading a reply on unmount; the route runs the turn on and
  // keeps its lock, so the lines held behind it meet a 409 until it ends.
  it('delivers lines held behind a reply in flight at unmount once the lock frees', async () => {
    const view = render(surface())
    await type('Hello')
    await confirm('Gym')
    await confirm('Run')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    view.unmount()
    await elapse(0)
    expect(conflicts).toEqual([signal('Gym')])
    await elapse(MINUTE_MS)
    expect(sent()).toEqual(['Hello'])
    await act(async () => turns[0]!.end())
    await elapse(MINUTE_MS)
    expect(sent()).toEqual(['Hello', signal('Gym')])
    await act(async () => turns[1]!.end())
    await elapse(MINUTE_MS)
    expect(sent()).toEqual(['Hello', signal('Gym'), signal('Run')])
    await act(async () => turns[2]!.end())
    await elapse(10 * MINUTE_MS)
    expect(sent()).toEqual(['Hello', signal('Gym'), signal('Run')])
    expect(conflicts.every((line) => line === signal('Gym'))).toBe(true)
  })

  it('delivers lines held behind a reload wait once the lock frees, in order', async () => {
    locked = true
    const view = render(surface({ history: [question], awaitingReply: true }))
    await confirm('Gym')
    await confirm('Run')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    view.unmount()
    await elapse(2 * MINUTE_MS)
    expect(sent()).toEqual([])
    expect(conflicts.length).toBeGreaterThan(1)
    locked = false
    await elapse(MINUTE_MS)
    expect(sent()).toEqual([signal('Gym')])
    await act(async () => turns[0]!.end())
    await elapse(MINUTE_MS)
    await act(async () => turns[1]!.end())
    await elapse(10 * MINUTE_MS)
    expect(sent()).toEqual([signal('Gym'), signal('Run')])
  })

  it('still delivers a line when the lock frees late in the reply window', async () => {
    locked = true
    const view = render(surface({ history: [question], awaitingReply: true }))
    await confirm('Gym')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    view.unmount()
    await elapse(REPLY_PENDING_WINDOW_MS - 10_000)
    locked = false
    await elapse(MINUTE_MS)
    expect(sent()).toEqual([signal('Gym')])
  })

  it('gives a line up, unsent, once its retries have covered the reply window', async () => {
    locked = true
    const view = render(surface({ history: [question], awaitingReply: true }))
    await confirm('Gym')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    view.unmount()
    await elapse(REPLY_PENDING_WINDOW_MS + MINUTE_MS)
    const tries = conflicts.length
    expect(tries).toBeGreaterThan(2)
    expect(tries).toBeLessThanOrEqual(MOST_POSTS_PER_LINE)
    locked = false
    await elapse(10 * MINUTE_MS)
    expect(sent()).toEqual([])
    expect(conflicts).toHaveLength(tries)
  })

  it('retries only a 409 after unmount', async () => {
    const view = render(surface())
    await press('Gym')
    view.unmount()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    nextStatus = 503
    await act(async () => actionResolvers.shift()!())
    await elapse(10 * MINUTE_MS)
    expect(posts).toEqual([signal('Gym')])
  })

  it.each([400, 401, 402, 403])(
    'drops a line answering after unmount behind a %s, as the mounted surface does',
    async (status) => {
      const view = render(surface())
      await press('Gym')
      nextStatus = status
      await type('Hello')
      view.unmount()
      await resolveAction()
      expect(posts).toEqual(['Hello'])
    },
  )

  it('reports a line whose send throws after unmount instead of leaving it unhandled', async () => {
    const view = render(surface())
    await press('Gym')
    view.unmount()
    const failure = new Error('no id')
    vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
      throw failure
    })
    await resolveAction()
    expect(posts).toEqual([])
    expect(reportErrorMock).toHaveBeenCalledExactlyOnceWith(failure)
  })

  it('leaves the balance alone after a 409, and keeps the reply before it', async () => {
    const reply: ConversationMessage = { id: 'm2', role: 'assistant', content: 'Here is a plan' }
    render(surface({ history: [question, reply] }))
    vi.mocked(getTokenBalanceAction).mockClear()
    const dispatch = vi.spyOn(window, 'dispatchEvent')
    nextStatus = 409
    await type('Hello')
    expect(screen.getByRole('textbox')).toHaveValue('Hello')
    expect(screen.getByText('Here is a plan')).toBeInTheDocument()
    expect(getTokenBalanceAction).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'token-balance-changed' }),
    )
  })

  it('says the card responses are waiting when more than one is held', async () => {
    render(surface())
    await type('Hello')
    await confirm('Gym')
    await confirm('Run')
    await endTurn(0, 'failed')
    await waitFor(() => expect(screen.getByText(WAITING_MANY)).toBeInTheDocument())
    expect(screen.queryByText(WAITING)).not.toBeInTheDocument()
  })

  // The server stores neither a failed nor a refused reply, so its cards leave
  // the screen with it. The host must drop them too, or it carries them on.
  describe.each([
    [
      'habit',
      'proposeHabit',
      {
        title: 'Reading',
        date: '2027-01-04',
        weeklyTarget: 1,
        sessions: [{ day: 'Mon', date: '2027-01-04', start: '21:00', end: '21:20', minutes: 20 }],
      },
    ],
    [
      'event',
      'proposeEvent',
      { title: 'Reading', date: '2027-01-05', start: '09:00', end: '10:00' },
    ],
  ] as const)('a reply dropped with its %s card', (_kind, toolName, output) => {
    const CARD = { name: 'Confirm: Reading' }
    const cardParts = [
      { type: 'start-step' },
      { type: 'tool-input-available', toolCallId: 'card-1', toolName, input: {} },
      { type: 'tool-output-available', toolCallId: 'card-1', output },
      { type: 'finish-step' },
    ]

    /** The ids of the cards a host would still hold. */
    function renderHost(): ReadonlySet<string> {
      const held = new Set<string>()
      const hold = ({ toolCallId }: { readonly toolCallId: string }): void => {
        held.add(toolCallId)
      }
      render(
        <ChatSurface
          conversation={{ id: 'conv-1', title: 'Plan' }}
          initialMessages={[]}
          initialTokenBalance={50}
          onHabitProposed={hold}
          onEventProposed={hold}
          onEventResolved={(toolCallId) => held.delete(toolCallId)}
        />,
      )
      return held
    }

    it.each(['failed', 'refused'] as const)(
      'is dropped by the host too when %s',
      async (ending) => {
        const held = renderHost()
        await type('Help me read more')
        await act(async () => turns[0]!.send(cardParts))
        expect(await screen.findByRole('button', CARD)).toBeInTheDocument()
        expect([...held]).toEqual(['card-1'])

        await endTurn(0, ending)
        expect(screen.queryByRole('button', CARD)).not.toBeInTheDocument()
        expect([...held]).toEqual([])
      },
    )

    it('is dropped by the host too when the card and the failure land together', async () => {
      const held = renderHost()
      await type('Help me read more')
      await act(async () => {
        turns[0]!.send(cardParts)
        turns[0]!.end('failed')
      })
      await settle()
      expect(screen.queryByRole('button', CARD)).not.toBeInTheDocument()
      expect([...held]).toEqual([])
    })

    it('stays with the host when the connection drops, as no Retry replaces it', async () => {
      const held = renderHost()
      await type('Help me read more')
      await act(async () => turns[0]!.send(cardParts))
      await endTurn(0, 'lost')
      expect(screen.getByText('The connection to Cy dropped.')).toBeInTheDocument()
      expect(retryButton()).toBeNull()
      expect([...held]).toEqual(['card-1'])
    })

    it('stays with the host when the reply ends well', async () => {
      const held = renderHost()
      await type('Help me read more')
      await act(async () => turns[0]!.send(cardParts))
      await endTurn(0)
      expect(screen.getByRole('button', CARD)).toBeInTheDocument()
      expect([...held]).toEqual(['card-1'])
    })
  })

  it('tells the host as an event Confirm is sent, from a carried card and from a new one', async () => {
    const sending = vi.fn(() => undefined)
    render(
      <ChatSurface
        conversation={{ id: 'conv-1', title: 'Plan' }}
        initialMessages={[]}
        initialTokenBalance={50}
        carriedProposals={[proposal('a', 'Gym')]}
        onEventSending={sending}
      />,
    )
    await press('Gym')
    expect(sending.mock.calls).toEqual([['a']])

    const { toolCallId, ...output } = proposal('card-1', 'Reading')
    await type('Help me read more')
    await act(async () =>
      turns[0]!.send([
        { type: 'start-step' },
        { type: 'tool-input-available', toolCallId, toolName: 'proposeEvent', input: {} },
        { type: 'tool-output-available', toolCallId, output },
        { type: 'finish-step' },
      ]),
    )
    await press('Reading')
    expect(sending.mock.calls).toEqual([['a'], ['card-1']])
  })
})
