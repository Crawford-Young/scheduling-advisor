import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { ChatSurface } from './chat-surface'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'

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
vi.mock('@/server/actions/conversations', () => ({ setConversationTitle: vi.fn(async () => {}) }))

type Ending = 'ok' | 'failed' | 'refused' | 'cut'

interface Turn {
  readonly content: string
  readonly trigger: string
  readonly draw: (toolName: string, id: string, output: object) => void
  readonly end: (ending?: Ending) => void
}

let turns: Turn[] = []

function stubRoute(): void {
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const { messages, trigger } = JSON.parse(init.body) as {
      messages: { content: string }[]
      trigger: string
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

const surface = (): React.JSX.Element => (
  <ChatSurface
    conversation={{ id: 'conv-1', title: 'Plan' }}
    initialMessages={[]}
    initialTokenBalance={50}
  />
)

describe('ChatSurface: a card confirmed in a reply that then fails', () => {
  const originalScrollIntoView = Element.prototype.scrollIntoView

  beforeEach(() => {
    turns = []
    saves.length = 0
    Element.prototype.scrollIntoView = () => {}
    stubRoute()
  })

  afterEach(async () => {
    cleanup()
    await settle()
    Element.prototype.scrollIntoView = originalScrollIntoView
    vi.unstubAllGlobals()
  })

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
})
