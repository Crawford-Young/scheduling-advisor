import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatSurface, type ChatSurfaceProps } from './chat-surface'
import { CHECK_IN_PROPOSAL_TOOL_NAME, type CheckInProposal } from '@/lib/chat/check-in-proposal'
import { forgetOpenCards } from '@/lib/chat/open-cards'
import { PLAN_CHANGE_TOOL_NAME, type PlanChangeProposal } from '@/lib/chat/plan-change'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'
import { saveWalkCheckIn, saveWalkPlanChange } from '@/server/actions/session-walk'

// cybond-specs#5: a walk-through's chat, left and opened again. Real useChat,
// panel and card; the fetch stub draws the card and ends the turn.

vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({
  saveWalkCheckIn: vi.fn(),
  saveWalkPlanChange: vi.fn(),
}))
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/chat-action', () => ({ confirmProposedAction: vi.fn() }))
vi.mock('@/components/chat/use-day-events', () => ({
  useDayEvents: () => ({
    range: { startHour: 6, endHour: 22 },
    lookup: { status: 'ready', events: [] },
  }),
}))
vi.mock('@/server/actions/tokens', () => ({ getTokenBalanceAction: vi.fn(async () => 50) }))
vi.mock('@/server/actions/conversations', () => ({ setConversationTitle: vi.fn(async () => {}) }))

const EVENT = '11111111-1111-4111-8111-111111111111'
const PROPOSAL: CheckInProposal = {
  eventId: EVENT,
  title: 'Strength',
  startAt: '2026-12-26T09:00:00.000Z',
  planVersion: 'v1',
  routeId: 'main',
  results: [{ itemId: 'jog', status: 'skipped' }],
  lines: [{ name: 'Jog', planned: '20 min' }],
}
const PLAN_CHANGE: PlanChangeProposal = {
  eventId: '11111111-1111-4111-8111-111111111111',
  title: 'Strength',
  startAt: '2026-12-26T09:00:00.000Z',
  planVersion: 'v1',
  afterVersion: 'v2',
  change: { changes: [{ item: 'i1', action: 'drop' }] },
  newIds: [],
  lines: [{ action: 'drop', name: 'Jog', before: 'Jog: 20 min' }],
}
const CARD = 'Check-in for Strength'
const CONFIRM = 'Confirm: Check in Strength: 1 skipped'
const DENY = 'Deny: Check in Strength: 1 skipped'
const LINK = 'Open the session'
const CHECKED_IN = 'This session is checked in.'
const SETTLE_MS = 30

const saveMock = vi.mocked(saveWalkCheckIn)
const SAVED = { data: { savedAt: '2026-12-26T10:00:00.000Z' } }

interface Turn {
  readonly draw: (toolName?: string, output?: object) => void
  readonly end: (failed?: boolean) => void
}
let turns: Turn[] = []

function stubRoute(): void {
  vi.stubGlobal('fetch', async () => {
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
    const toolCallId = `card-${turns.length}`
    turns.push({
      draw: (toolName = CHECK_IN_PROPOSAL_TOOL_NAME, output = PROPOSAL) => {
        send({ type: 'tool-input-available', toolCallId, toolName, input: {} })
        send({ type: 'tool-output-available', toolCallId, output })
      },
      end: (failed = false) => {
        send(
          failed
            ? { type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE }
            : { type: 'finish', finishReason: 'stop' },
        )
        if (!cancelled) controller.close()
      },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  })
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  })
}

async function press(name: string): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name }))
  await settle()
}

const HISTORY = [
  { id: 'u1', role: 'user', content: 'skipped the jog' },
  { id: 'a1', role: 'assistant', content: 'Proposed: Check in Strength: 1 skipped' },
] as const

function surface(props: Partial<ChatSurfaceProps> = {}): React.JSX.Element {
  return (
    <ChatSurface
      conversation={{ id: 'walk-1', title: 'Walk-through: Strength' }}
      initialMessages={[]}
      initialTokenBalance={50}
      walk={{ eventId: EVENT, checkedIn: false }}
      {...props}
    />
  )
}

/** Tell Cy how it went, up to the drawn card. */
async function drawCard(...card: Parameters<Turn['draw']>): Promise<void> {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'skipped the jog' } })
  await press('Send')
  await act(async () => turns.at(-1)!.draw(...card))
  await settle()
}

async function endTurn(failed?: boolean): Promise<void> {
  await act(async () => turns.at(-1)!.end(failed))
  await settle()
}

/** Another page, then the same chat with its stored text. */
async function leaveAndReturn(checkedIn: boolean): Promise<HTMLElement> {
  cleanup()
  const { container } = render(
    surface({ initialMessages: HISTORY, walk: { eventId: EVENT, checkedIn } }),
  )
  await settle()
  return container
}

beforeEach(() => {
  turns = []
  stubRoute()
  saveMock.mockReset()
  saveMock.mockResolvedValue(SAVED)
})
afterEach(() => {
  cleanup()
  forgetOpenCards()
  vi.unstubAllGlobals()
})

describe('A check-in card as its chat is left and opened again', () => {
  it('is still there to decide', async () => {
    render(surface())
    await drawCard()
    await endTurn()
    await leaveAndReturn(false)
    expect(screen.getAllByText(CARD)).toHaveLength(1)
    expect(screen.queryByText(CHECKED_IN)).toBeNull()
    await press(CONFIRM)
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Saved')).toBeInTheDocument()
  })

  it('stays Saved, with its link and no second save, and leaves focus alone', async () => {
    render(surface())
    await drawCard()
    await endTurn()
    await press(CONFIRM)
    await endTurn()
    expect(screen.getAllByText(CARD)).toHaveLength(1)
    const container = await leaveAndReturn(true)
    expect(screen.getAllByText(CARD)).toHaveLength(1)
    expect(screen.getByText('Saved')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull()
    // The card says it: the line for a chat without one does not repeat it.
    expect(screen.queryByText(CHECKED_IN)).toBeNull()
    expect(screen.getAllByRole('link', { name: LINK })).toHaveLength(1)
    expect(screen.getByRole('link', { name: LINK })).toHaveAttribute('href', `/sessions/${EVENT}`)
    expect(document.body).toHaveFocus()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('stays Declined', async () => {
    render(surface())
    await drawCard()
    await endTurn()
    await press(DENY)
    fireEvent.click(screen.getAllByRole('button', { name: 'Send' })[0]!)
    await settle()
    await endTurn()
    await leaveAndReturn(false)
    expect(screen.getByText('Declined')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull()
  })

  it('is Saved when the save answered while the chat was away', async () => {
    let answer!: (result: typeof SAVED) => void
    saveMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    render(surface())
    await drawCard()
    await endTurn()
    await press(CONFIRM)
    await leaveAndReturn(false)
    // Shown as saving, not live again: that could save twice.
    expect(screen.getByText('Saving…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull()
    await act(async () => answer(SAVED))
    await settle()
    expect(screen.getAllByText(CARD)).toHaveLength(1)
    expect(screen.getByText('Saved')).toBeInTheDocument()
  })

  it('offers no Confirm once its session was checked in elsewhere', async () => {
    render(surface())
    await drawCard()
    await endTurn()
    await leaveAndReturn(true)
    expect(screen.getByRole('button', { name: DENY })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull()
  })

  // The save can reach the database before it answers the page.
  it('never says "checked in" beside its own save, out or landed', async () => {
    let answer!: (result: typeof SAVED) => void
    saveMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    render(surface())
    await drawCard()
    await endTurn()
    await press(CONFIRM)
    await leaveAndReturn(true)
    expect(screen.queryByText(CHECKED_IN)).toBeNull()
    await act(async () => answer(SAVED))
    await settle()
    expect(screen.getByText('Saved')).toBeInTheDocument()
    expect(screen.queryByText(CHECKED_IN)).toBeNull()
  })

  it('is still there to decide after a save that failed', async () => {
    saveMock.mockRejectedValueOnce(new Error('offline'))
    render(surface())
    await drawCard()
    await endTurn()
    await press(CONFIRM)
    await leaveAndReturn(false)
    expect(screen.getAllByText(CARD)).toHaveLength(1)
    expect(screen.queryByText('Saved')).toBeNull()
    await press(CONFIRM)
    expect(saveMock).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Saved')).toBeInTheDocument()
  })

  it('stays Saved when its own reply failed after the press', async () => {
    render(surface())
    await drawCard()
    await press(CONFIRM)
    await endTurn(true)
    cleanup()
    render(surface({ initialMessages: [HISTORY[0]] }))
    await settle()
    expect(screen.getByText('Saved')).toBeInTheDocument()
  })

  it('goes with a reply that failed before it was decided', async () => {
    render(surface())
    await drawCard()
    await endTurn(true)
    cleanup()
    render(surface({ initialMessages: [HISTORY[0]] }))
    await settle()
    expect(screen.queryByText(CARD)).toBeNull()
  })
})

describe('A plan change as its chat is left and opened again', () => {
  const PLAN_CARD = 'Plan change for Strength'
  const PLAN_CONFIRM = 'Confirm: Change the plan of Strength: drop Jog'
  const drawPlanChange = async (): Promise<void> => {
    await drawCard(PLAN_CHANGE_TOOL_NAME, PLAN_CHANGE)
    await endTurn()
  }

  beforeEach(() => {
    vi.mocked(saveWalkPlanChange).mockReset()
    vi.mocked(saveWalkPlanChange).mockResolvedValue({ data: { success: true } })
  })

  it('is still there to decide, then stays Saved with no second save', async () => {
    render(surface())
    await drawPlanChange()
    await leaveAndReturn(false)
    expect(screen.getAllByText(PLAN_CARD)).toHaveLength(1)
    await press(PLAN_CONFIRM)
    expect(screen.getByText('Saved')).toBeInTheDocument()
    await leaveAndReturn(false)
    expect(screen.getAllByText(PLAN_CARD)).toHaveLength(1)
    expect(screen.getByText('Saved')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: PLAN_CONFIRM })).toBeNull()
    expect(saveWalkPlanChange).toHaveBeenCalledTimes(1)
  })

  it('has no Confirm once its session is checked in, and does not hide that line', async () => {
    render(surface())
    await drawPlanChange()
    await press(PLAN_CONFIRM)
    await leaveAndReturn(true)
    expect(screen.getByText('Saved')).toBeInTheDocument()
    expect(screen.getByText(CHECKED_IN)).toBeInTheDocument()
    cleanup()
    forgetOpenCards()
    render(surface())
    await drawPlanChange()
    await leaveAndReturn(true)
    expect(screen.getByText(PLAN_CARD)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: PLAN_CONFIRM })).toBeNull()
  })
})

describe('A walk-through loaded with its stored text only', () => {
  it('says the session is checked in, under the text, with the way to it', async () => {
    const container = await leaveAndReturn(true)
    const line = screen.getByText(CHECKED_IN)
    const proposed = screen.getByText(HISTORY[1].content)
    expect(proposed.compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(screen.getByRole('link', { name: LINK })).toHaveAttribute('href', `/sessions/${EVENT}`)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('says nothing for a session that is not checked in, or for another chat', async () => {
    await leaveAndReturn(false)
    expect(screen.queryByText(CHECKED_IN)).toBeNull()
    cleanup()
    render(surface({ initialMessages: HISTORY, walk: undefined }))
    await settle()
    expect(screen.queryByText(CHECKED_IN)).toBeNull()
  })

  it('leaves a save made on the open page to its card', async () => {
    const view = render(surface())
    await drawCard()
    await endTurn()
    await press(CONFIRM)
    view.rerender(surface({ walk: { eventId: EVENT, checkedIn: true } }))
    await settle()
    expect(screen.getByText('Saved')).toBeInTheDocument()
    expect(screen.queryByText(CHECKED_IN)).toBeNull()
  })
})

describe('An empty chat', () => {
  it('speaks of the session in a walk-through', () => {
    render(surface())
    expect(screen.getByText("Let's go through this session.")).toBeInTheDocument()
    expect(screen.queryByText(/your schedule/)).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Message Cy' })).toHaveAttribute(
      'placeholder',
      'Say how this session went...',
    )
  })

  it('speaks of the schedule in any other chat', () => {
    render(surface({ walk: undefined }))
    expect(screen.getByText('Ask me anything about your schedule.')).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Ask about your schedule...')
  })
})
