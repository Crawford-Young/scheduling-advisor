import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetOpenCards } from '@/lib/chat/open-cards'
import { axe } from 'jest-axe'
import { ChatSurface } from './chat-surface'
import { CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import { takeComposerDraft } from '@/lib/chat/composer-draft'
import { REPLY_PENDING_WINDOW_MS } from '@/lib/chat/reply-pending'
import { CHAT_STREAM_ERROR_MESSAGE, CHAT_TOO_LARGE_MESSAGE } from '@/lib/chat/stream-error'
import { getTokenBalanceAction } from '@/server/actions/tokens'
import type { ConversationMessage } from '@/server/queries/conversations'

// cybond-specs#50: card lines against the real useChat and the real panel. The
// fetch stub holds the route's per-user turn lock and lets each test end a turn.

const actionResolvers = vi.hoisted((): (() => void)[] => [])

vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({ saveWalkCheckIn: vi.fn() }))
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
type Ending = 'ok' | 'refused' | 'failed' | 'too-large' | 'cut' | 'lost'

interface Turn {
  readonly content: string
  readonly send: (parts: readonly object[]) => void
  readonly end: (ending?: Ending) => void
}

let turns: Turn[] = []
let conflicts: string[] = []
// Every POST, answered or not.
let posts: string[] = []
// The newest POST's body, as sent.
let lastBody: unknown
// A status here answers the next POST with that HTTP error instead of a stream.
let nextStatus: number | undefined
// The route's per-user turn lock. A test can hold it for a turn the server
// runs on its own: one a reload waits for, or one the page stopped reading.
let locked = false
// What the 409 says of the turn holding the lock.
const LOCKED_HERE = '{"error":"turn_in_flight","here":true}'
const LOCKED_ELSEWHERE = '{"error":"turn_in_flight","here":false}'
const LOCKED_UNKNOWN = '{"error":"turn_in_flight"}'
let lockedBody = LOCKED_HERE

function stubRoute(): void {
  locked = false
  lockedBody = LOCKED_HERE
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    lastBody = JSON.parse(init.body)
    const content = (lastBody as { messages: { content: string }[] }).messages[0]!.content
    posts.push(content)
    if (nextStatus !== undefined) {
      const status = nextStatus
      nextStatus = undefined
      return new Response('{}', { status })
    }
    if (locked) {
      conflicts.push(content)
      return new Response(lockedBody, { status: 409 })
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
        if (ending === 'cut') {
          send({ type: 'message-metadata', messageMetadata: { cutOff: true } })
        }
        if (ending === 'too-large') {
          send({ type: 'error', errorText: CHAT_TOO_LARGE_MESSAGE })
        } else if (ending === 'failed' || ending === 'cut') {
          send({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE })
        } else {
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
  readonly conversationId?: string
  readonly history?: readonly ConversationMessage[]
  readonly awaitingReply?: boolean
  readonly onConfirmTurnEnd?: () => void
}

function surface({
  conversationId = 'conv-1',
  history = [],
  awaitingReply = false,
  onConfirmTurnEnd,
}: Options = {}): React.JSX.Element {
  return (
    <ChatSurface
      conversation={{ id: conversationId, title: 'Plan' }}
      initialMessages={history}
      initialTokenBalance={50}
      carriedProposals={CARDS}
      awaitingReply={awaitingReply}
      onConfirmTurnEnd={onConfirmTurnEnd}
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

/** What the page's status regions hold for a screen reader. */
const announced = (): readonly (string | null)[] =>
  screen.queryAllByRole('status').map((node) => node.textContent)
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
const marker = (id: string): ConversationMessage => ({ id, role: CUT_OFF_ROLE, content: '' })

describe('ChatSurface against the real useChat', () => {
  // The same request would be cut again: no Retry, and a smaller ask goes out.
  it('says a reply was too large, offers no Retry and takes the next message', async () => {
    render(surface({}))
    await type('Rebuild my mornings')
    await endTurn(0, 'too-large')
    expect(screen.getByRole('alert')).toHaveTextContent(CHAT_TOO_LARGE_MESSAGE)
    expect(retryButton()).not.toBeInTheDocument()
    expect(screen.getByText('Rebuild my mornings')).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue('')

    await type('Just Monday')
    expect(sent()).toEqual(['Rebuild my mornings', 'Just Monday'])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await endTurn(1)
  })

  const originalScrollIntoView = Element.prototype.scrollIntoView

  beforeEach(() => {
    // Each test's unmount keeps its composer's text for the chat's next opening.
    window.sessionStorage.clear()
    turns = []
    conflicts = []
    posts = []
    lastBody = undefined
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
    forgetOpenCards()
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

  it.each(['failed', 'refused', 'cut'] as const)(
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

  // #897: the page that sent a turn its deadline cut says what a reload says.
  it('shows a turn its deadline cut as the cut-off row, and Retry resends it', async () => {
    render(
      <ChatSurface
        conversation={{ id: 'conv-1', title: null }}
        initialMessages={[]}
        initialTokenBalance={50}
      />,
    )
    await type('Hello')
    await endTurn(0, 'cut')
    expect(screen.queryByText(/couldn.t respond/i)).not.toBeInTheDocument()
    expect(screen.getAllByText('Cy was cut off.').length).toBeGreaterThan(0)
    expect(announced()).toContain('Cy was cut off.')
    await act(async () => fireEvent.click(retryButton()!))
    await settle()
    expect(sent()).toEqual(['Hello', 'Hello'])
    expect(screen.queryByText('Cy was cut off.')).not.toBeInTheDocument()
    await endTurn(1, 'failed')
    expect(screen.getByText(/couldn.t respond/i)).toBeInTheDocument()
    expect(screen.queryByText('Cy was cut off.')).not.toBeInTheDocument()
  })

  // #898: a reload during a Retry of a cut turn waits with the old marker on
  // screen. The same marker at the end is a Retry that left nothing new.
  it('says a Retry failed when the wait ends on the marker it began with', async () => {
    const history = [question, marker('m2')]
    const view = render(surface({ history, awaitingReply: true }))
    expect(retryButton()).not.toBeInTheDocument()
    view.rerender(surface({ history: [...history], awaitingReply: true }))
    view.rerender(surface({ history: [...history] }))
    await settle()
    expect(screen.getByRole('alert')).toHaveTextContent("Cy couldn't respond. Try again.")
    // One Retry, the error row's: the marker offers none beside it.
    fireEvent.click(retryButton()!)
    await settle()
    expect(sent()).toEqual([question.content])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await endTurn(0)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('reads out a failed Retry as failed alone, not as cut off beside its error row', async () => {
    const history = [question, marker('m2')]
    const view = render(surface({ history, awaitingReply: true }))
    view.rerender(surface({ history: [...history] }))
    await settle()
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(announced()).not.toContain('Cy was cut off.')
  })

  it('shows a Retry that was cut off again as cut off, not failed', async () => {
    const view = render(surface({ history: [question, marker('m2')], awaitingReply: true }))
    expect(announced()).not.toContain('Cy was cut off.')
    view.rerender(surface({ history: [question, marker('m3')] }))
    await settle()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    // Read out too: nothing else says that the wait is over.
    expect(announced()).toContain('Cy was cut off.')
    expect(retryButton()).toBeInTheDocument()
  })

  it('reads a cut turn out once: after a refused send, the refusal is the news', async () => {
    render(surface())
    await type('Hello')
    await endTurn(0, 'cut')
    expect(announced()).toContain('Cy was cut off.')
    locked = true
    await type('Second question')
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Cy was cut off.')).toBeInTheDocument()
    expect(announced()).not.toContain('Cy was cut off.')
  })

  // #898: a refused Retry hands nothing back to the composer, so the row that
  // says to try again must be able to.
  it.each([
    ['in another chat', LOCKED_ELSEWHERE, 'Cy is still answering in another chat.'],
    ['somewhere unread', LOCKED_UNKNOWN, 'Cy is still answering.'],
  ])('keeps Retry on a Retry refused for a turn %s', async (_name, body, message) => {
    render(surface({ history: [question, marker('m2')] }))
    locked = true
    lockedBody = body
    fireEvent.click(retryButton()!)
    await settle()
    expect(conflicts).toEqual([question.content])
    expect(screen.getByRole('alert')).toHaveTextContent(`${message} Try again in a moment.`)
    expect(retryButton()).toBeInTheDocument()
    locked = false
    fireEvent.click(retryButton()!)
    await settle()
    expect(sent()).toEqual([question.content])
  })

  it('offers no Retry when a typed send is refused for a turn in another chat', async () => {
    render(surface())
    await type('Hello')
    await endTurn(0, 'failed')
    fireEvent.click(retryButton()!)
    await settle()
    await endTurn(1, 'failed')
    locked = true
    lockedBody = LOCKED_ELSEWHERE
    await type('Second question')
    // Its text waits in the composer; a Retry would resend the first question.
    expect(screen.getByRole('textbox')).toHaveValue('Second question')
    expect(screen.getByRole('alert')).toHaveTextContent(/in another chat/)
    expect(retryButton()).not.toBeInTheDocument()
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

    it.each(['failed', 'refused', 'lost'] as const)(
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

    it('stays with the host when the reply ends well', async () => {
      const held = renderHost()
      await type('Help me read more')
      await act(async () => turns[0]!.send(cardParts))
      await endTurn(0)
      expect(screen.getByRole('button', CARD)).toBeInTheDocument()
      expect([...held]).toEqual(['card-1'])
    })
  })

  // The session ended before the send: the route stored nothing, and "Sign in
  // again" leaves the page.
  describe('a message sent after the session ended', () => {
    const reply: ConversationMessage = { id: 'm2', role: 'assistant', content: 'Here is a plan' }
    const history = [question, reply]
    const composer = (): HTMLElement => screen.getByRole('textbox')
    const typed = (text: string): void => {
      fireEvent.change(composer(), { target: { value: text } })
    }

    async function refusedSignedOut(text: string): Promise<void> {
      nextStatus = 401
      await type(text)
      expect(screen.getByRole('alert')).toHaveTextContent('You are signed out.')
    }

    function leavePage(): void {
      fireEvent(window, new Event('pagehide'))
    }

    /** happy-dom's PageTransitionEvent carries no `persisted` of its own. */
    function showPage(persisted: boolean): void {
      fireEvent(window, Object.assign(new Event('pageshow'), { persisted }))
    }

    afterEach(() => {
      window.sessionStorage.clear()
    })

    it('goes back to the composer, and leaves the messages', async () => {
      render(surface({ history }))
      vi.mocked(getTokenBalanceAction).mockClear()
      await refusedSignedOut('Move my run')
      expect(composer()).toHaveValue('Move my run')
      // The composer's own text aside, no bubble still holds it.
      expect(screen.queryByText('Move my run', { selector: 'p' })).not.toBeInTheDocument()
      expect(screen.getByText('Here is a plan')).toBeInTheDocument()
      expect(getTokenBalanceAction).not.toHaveBeenCalled()
    })

    it('goes before what was typed meanwhile, in the composer and in the kept copy', async () => {
      render(surface({ history }))
      nextStatus = 401
      typed('Move my run')
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      typed('Something newer')
      await settle()
      expect(screen.getByRole('alert')).toHaveTextContent('You are signed out.')
      expect(composer()).toHaveValue('Move my run\nSomething newer')
      leavePage()
      expect(takeComposerDraft('conv-1')).toBe('Move my run\nSomething newer')
    })

    it('keeps the question of a Retry, which is stored', async () => {
      render(surface({ history: [question, marker('m2')] }))
      nextStatus = 401
      fireEvent.click(retryButton()!)
      await settle()
      expect(screen.getByRole('alert')).toHaveTextContent('You are signed out.')
      expect(screen.getByText(question.content)).toBeInTheDocument()
      expect(composer()).toHaveValue('')
    })

    it('is still there after signing in and coming back, until it is sent', async () => {
      const view = render(surface({ history }))
      await refusedSignedOut('Move my run')
      typed('Move my run to Friday')
      leavePage()
      view.unmount()
      const back = render(surface({ history }))
      expect(composer()).toHaveValue('Move my run to Friday')
      nextStatus = undefined
      fireEvent.submit(composer().closest('form')!)
      await settle()
      expect(posts.at(-1)).toBe('Move my run to Friday')
      back.unmount()
      render(surface({ history }))
      expect(composer()).toHaveValue('')
    })

    it('never shows in another conversation', async () => {
      const view = render(surface({ history }))
      await refusedSignedOut('Move my run')
      leavePage()
      view.unmount()
      render(surface({ conversationId: 'conv-2' }))
      expect(composer()).toHaveValue('')
    })

    it('is kept only while the newest send was refused signed out', async () => {
      render(surface({ history }))
      typed('Not sent yet')
      leavePage()
      expect(takeComposerDraft('conv-1')).toBeNull()
      nextStatus = 409
      await type('Move my run')
      leavePage()
      expect(takeComposerDraft('conv-1')).toBeNull()
      await refusedSignedOut('Move my run')
      await type('Move my run')
      await endTurn(0)
      typed('Next question')
      leavePage()
      expect(takeComposerDraft('conv-1')).toBeNull()
    })

    it('leaves no second copy when Back restores the page as it was', async () => {
      render(surface({ history }))
      await refusedSignedOut('Move my run')
      leavePage()
      showPage(true)
      expect(composer()).toHaveValue('Move my run')
      expect(takeComposerDraft('conv-1')).toBeNull()
    })

    it('keeps the copy on a page show that restores nothing', async () => {
      render(surface({ history }))
      await refusedSignedOut('Move my run')
      leavePage()
      showPage(false)
      expect(takeComposerDraft('conv-1')).toBe('Move my run')
    })
  })

  describe('the reason typed on a declined card', () => {
    const REASON = 'too early, reason: school run'
    const composer = (): HTMLElement => screen.getByRole('textbox', { name: 'Message Cy' })

    async function decline(title: string, reason: string): Promise<void> {
      fireEvent.click(screen.getByRole('button', { name: `Deny: ${title}` }))
      fireEvent.change(screen.getByPlaceholderText('Why not? (optional)'), {
        target: { value: reason },
      })
      // The card's own Send comes before the composer's.
      fireEvent.click(screen.getAllByRole('button', { name: 'Send' })[0]!)
      await settle()
    }

    afterEach(() => {
      window.sessionStorage.clear()
    })

    it.each([401, 409])(
      'goes to the composer when its line is refused with a %s',
      async (status) => {
        render(surface())
        nextStatus = status
        await decline('Gym', REASON)
        expect(posts).toEqual([`[DENY] Gym — 2027-01-05 09:00–10:00 reason: ${REASON}`])
        expect(composer()).toHaveValue(REASON)
      },
    )

    it('puts nothing there when no reason was given', async () => {
      render(surface())
      nextStatus = 409
      await decline('Gym', '')
      expect(composer()).toHaveValue('')
    })

    it('goes to the composer when its line is dropped behind a signed-out send', async () => {
      render(surface())
      await type('Hello')
      await decline('Gym', REASON)
      await confirm('Run')
      await endTurn(0, 'failed')
      nextStatus = 401
      await type('Hello again')
      await waitFor(() => expect(screen.getByText(DROPPED)).toBeInTheDocument())
      expect(composer()).toHaveValue(`${REASON}\nHello again`)
    })

    it('is kept with the composer across the reload that drops its waiting line', async () => {
      const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
      render(surface())
      await type('Hello')
      await decline('Gym', REASON)
      await endTurn(0, 'failed')
      locked = true
      await type('Hello again')
      fireEvent.click(screen.getByRole('button', { name: /^Reload/ }))
      expect(reload).toHaveBeenCalledTimes(1)
      expect(takeComposerDraft('conv-1')).toBe(`${REASON}\nHello again`)
    })
  })

  // A turn that failed stores no reply and no marker, so the stored history
  // ends on the question. The page opened on it later must offer the Retry the
  // page that sent it did.
  describe('a chat opened on a question Cy never answered', () => {
    const FAILED = "Cy couldn't respond. Try again."
    const user = (id: string, content: string): ConversationMessage => ({
      id,
      role: 'user',
      content,
    })
    const reply = (content: string): ConversationMessage => ({
      id: 'r1',
      role: 'assistant',
      content,
    })

    it('offers Retry, which answers the stored question again', async () => {
      const id = '00000000-0000-4000-8000-0000000000a1'
      render(surface({ history: [user(id, 'Plan my week')] }))
      expect(screen.getByRole('alert')).toHaveTextContent(FAILED)
      fireEvent.click(retryButton()!)
      await settle()
      expect(lastBody).toMatchObject({
        trigger: 'regenerate-message',
        messages: [{ role: 'user', content: 'Plan my week', id }],
      })
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await endTurn(0)
      expect(sent()).toEqual(['Plan my week'])
      expect(screen.getAllByText('Plan my week')).toHaveLength(1)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    // An alert already in the page's html is not read out, so it comes after mount.
    it('is announced: the row is added once the page is up', () => {
      const element = surface({ history: [question] })
      expect(renderToString(element)).not.toContain('role="alert"')
      render(element)
      expect(screen.getByRole('alert')).toHaveTextContent(FAILED)
    })

    it.each([
      ['a card line that needs an answer', [user('l1', '[CONFIRM] Delete Gym')]],
      ['a denial with a reason', [user('l1', '[DENY] Gym reason: too early')]],
      ['a record sent past the question', [question, user('l1', signal('Gym'))]],
      ['a question after a cut-off one', [question, marker('c1'), user('l1', 'And Friday?')]],
    ])('offers Retry on %s', async (_name, history) => {
      render(surface({ history }))
      expect(screen.getByRole('alert')).toHaveTextContent(FAILED)
      fireEvent.click(retryButton()!)
      await settle()
      expect(sent()).toEqual([history.at(-1)!.content])
    })

    // An older card's line has Cy make the change, so its turn's end is when it is made.
    it.each<[string, string, Ending, number]>([
      ['a line Cy acts on', '[CONFIRM] Delete Gym', 'ok', 1],
      ['a line Cy acts on whose reply failed', '[CONFIRM] Delete Gym', 'failed', 1],
      ['a question', 'And Friday?', 'ok', 0],
    ])('tells its host when the turn of %s has ended', async (_name, content, ending, times) => {
      const onConfirmTurnEnd = vi.fn()
      render(surface({ history: [user('l1', content)], onConfirmTurnEnd }))
      fireEvent.click(retryButton()!)
      await settle()
      expect(onConfirmTurnEnd).not.toHaveBeenCalled()
      await endTurn(0, ending)
      expect(onConfirmTurnEnd).toHaveBeenCalledTimes(times)
    })

    it.each<[string, readonly ConversationMessage[]]>([
      ['an answered question', [question, reply('Here is a plan')]],
      ['a reply that only drew cards', [question, reply('')]],
      ['a recorded confirmation', [question, reply('Gym?'), user('l1', signal('Gym'))]],
      ['a recorded denial', [question, reply('Gym?'), user('l1', '[DENY] Gym')]],
      ['an empty chat', []],
    ])('offers none on %s', async (_name, history) => {
      render(surface({ history }))
      await settle()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(retryButton()).not.toBeInTheDocument()
    })

    it('leaves a cut-off marker its own Retry, the only one', async () => {
      render(surface({ history: [question, marker('c1')] }))
      await settle()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
    })

    it('offers none while the turn still runs, and none once its reply lands', async () => {
      const view = render(surface({ history: [question], awaitingReply: true }))
      await settle()
      expect(retryButton()).not.toBeInTheDocument()
      view.rerender(surface({ history: [question, reply('Here is a plan')] }))
      expect(retryButton()).not.toBeInTheDocument()
      await settle()
      expect(screen.getByText('Here is a plan')).toBeInTheDocument()
      expect(retryButton()).not.toBeInTheDocument()
    })

    it('offers Retry when the wait ends on a record sent past the question', async () => {
      const history = [question, user('l1', signal('Gym'))]
      const view = render(surface({ history, awaitingReply: true }))
      view.rerender(surface({ history: [...history] }))
      await settle()
      expect(screen.getByRole('alert')).toHaveTextContent(FAILED)
    })

    it('gives way to a new message', async () => {
      render(surface({ history: [question] }))
      expect(retryButton()).toBeInTheDocument()
      await type('Something else then')
      expect(retryButton()).not.toBeInTheDocument()
      await endTurn(0)
      expect(sent()).toEqual(['Something else then'])
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    // The page's reads can just miss a turn starting in another tab. The route's
    // lock then refuses the Retry, and the row offers a reload in its place.
    it('stops offering Retry once the route says the turn is running', async () => {
      render(surface({ history: [question] }))
      locked = true
      fireEvent.click(retryButton()!)
      await settle()
      expect(sent()).toEqual([])
      expect(screen.getByRole('alert')).toHaveTextContent('Cy is still answering.')
      expect(screen.getByRole('button', { name: 'Reload to see the reply' })).toBeInTheDocument()
      expect(retryButton()).not.toBeInTheDocument()
      expect(screen.getByText(question.content)).toBeInTheDocument()
    })
  })
})
