import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getEventsForDay } from '@/server/actions/day-events'
import { confirmProposedAction } from '@/server/actions/chat-action'
import { noticeActionError } from '@/lib/action-error-notice'
import { localDayRange } from '@/lib/chat/day-range'
import { rendersToolResult } from '@/components/chat/drawn-tool-results'
import { ClockSettingProvider } from './clock-setting'
import { ToolResultRenderer } from './tool-result-renderer'

// ProposeEventResult looks the proposal's local day up ONCE and passes the
// result to both the card and the slotted preview (cybond-specs#9).
vi.mock('@/server/actions/day-events', () => ({ getEventsForDay: vi.fn() }))
const getEventsForDayMock = vi.mocked(getEventsForDay)

vi.mock('@/lib/ui', () => ({
  WeekCalendarView: ({ use24h }: { use24h?: boolean }) => (
    <div data-testid="week-cal" data-use24h={use24h} />
  ),
  ActivityCard: ({
    title,
    type,
    status,
    streak,
    detail,
  }: {
    title: string
    type: string
    status: string
    streak?: number
    detail?: React.ReactNode
  }) => (
    <div data-testid="activity-card" data-type={type} data-status={status} data-streak={streak}>
      <span>{title}</span>
      {detail}
    </div>
  ),
}))
vi.mock('@/components/cards/schedule-suggestion', () => ({
  ScheduleSuggestion: () => <div>sug</div>,
}))
vi.mock('@/components/cards/reflection-card', () => ({ ReflectionCard: () => <div>refl</div> }))
vi.mock('@/components/cards/life-balance-view', () => ({ LifeBalanceView: () => <div>life</div> }))
vi.mock('@/components/chat/action-confirm-card', async () => {
  const { useState } = await import('react')
  return {
    // Shows what the confirm ended as, so a test reads it off the page.
    ActionConfirmCard: ({
      onConfirm,
      onDeny,
    }: {
      onConfirm: () => Promise<unknown>
      onDeny: (r: string) => void
    }) => {
      const [outcome, setOutcome] = useState('')
      return (
        <div>
          <button
            onClick={async () => {
              setOutcome(JSON.stringify(await onConfirm()))
            }}
          >
            confirm
          </button>
          <button onClick={() => onDeny('')}>deny</button>
          <button onClick={() => onDeny('wrong time')}>deny-with-reason</button>
          <output data-testid="confirm-outcome">{outcome}</output>
        </div>
      )
    },
  }
})
vi.mock('@/server/actions/chat-action', () => ({ confirmProposedAction: vi.fn() }))
const confirmProposedActionMock = vi.mocked(confirmProposedAction)
vi.mock('@/lib/action-error-notice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/action-error-notice')>()),
  noticeActionError: vi.fn(),
}))
const noticeActionErrorMock = vi.mocked(noticeActionError)
vi.mock('@/components/chat/habit-proposal-card', () => ({ HabitProposalCard: () => null }))
vi.mock('@/components/chat/measure-proposal-card', () => ({
  MeasureProposalCard: ({
    proposal,
    append,
  }: {
    proposal: { measureName: string; amount: string; date: string }
    append?: (message: { role: 'user'; content: string }) => void
  }) => (
    <div data-testid="measure-proposal">
      <span>{`${proposal.measureName} | ${proposal.amount} | ${proposal.date}`}</span>
      <button onClick={() => append?.({ role: 'user', content: '[DENY]' })}>measure-deny</button>
    </div>
  ),
}))
vi.mock('@/components/chat/check-in-proposal-card', () => ({
  CheckInProposalCard: ({
    proposal,
    append,
  }: {
    proposal: { title: string }
    append?: (message: { role: 'user'; content: string }) => void
  }) => (
    <div data-testid="check-in-proposal">
      <button onClick={() => append?.({ role: 'user', content: '[DENY]' })}>
        {proposal.title}
      </button>
    </div>
  ),
}))
vi.mock('@/components/chat/plan-change-card', () => ({
  PlanChangeCard: ({
    proposal,
    append,
  }: {
    proposal: { title: string }
    append?: (message: { role: 'user'; content: string }) => void
  }) => (
    <div data-testid="plan-change">
      <button onClick={() => append?.({ role: 'user', content: '[DENY]' })}>
        {proposal.title}
      </button>
    </div>
  ),
}))
vi.mock('@/components/chat/event-proposal-card', () => ({
  EventProposalCard: ({
    title,
    onConfirmed,
    onDenied,
    preview,
    dayRange,
    dayLookup,
    details,
    color,
    templateName,
  }: {
    title: string
    details?: unknown
    color?: string | null
    templateName?: string
    onConfirmed: (created: { id: string; title: string; start: string; end: string }) => void
    onDenied: (reason: string) => void
    preview?: React.ReactNode
    dayRange: unknown
    dayLookup: unknown
  }) => (
    <div>
      <span>{title}</span>
      <span
        data-testid="card-template"
        data-details={JSON.stringify(details)}
        data-color={JSON.stringify(color)}
      >
        {templateName}
      </span>
      <span data-testid="card-day" data-range={JSON.stringify(dayRange)}>
        {JSON.stringify(dayLookup)}
      </span>
      <button
        onClick={() =>
          onConfirmed({
            id: 'task-1',
            title,
            start: '2026-06-02T13:00:00.000Z',
            end: '2026-06-02T14:00:00.000Z',
          })
        }
      >
        proposal-confirm
      </button>
      <button onClick={() => onDenied('nope')}>proposal-deny</button>
      {preview}
    </div>
  ),
}))
vi.mock('@/components/chat/day-proposal-preview', () => ({
  DayProposalPreview: ({
    range,
    events,
    state,
    recurrence,
  }: {
    range: unknown
    events: readonly { title: string }[]
    state: string
    recurrence?: string
  }) => (
    <div
      data-testid="day-preview"
      data-range={JSON.stringify(range)}
      data-state={state}
      data-recurrence={recurrence}
    >
      {events.map((e) => e.title).join(',')}
    </div>
  ),
}))

function makeInvocation(toolName: string, result: unknown) {
  return { toolCallId: 'tc1', toolName, args: {}, state: 'result' as const, result }
}

const MEASURE_PROPOSAL = {
  measureId: '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
  measureName: 'Body weight',
  value: 79.4,
  unit: 'kg',
  date: '2027-02-14',
  amount: '79.4 kg',
}

// Every live chat tool, the legacy card tools old persisted messages still
// carry, and names the renderer has never known, with an output it can draw.
const TOOL_OUTPUTS: readonly (readonly [string, unknown])[] = [
  ['getWeekSchedule', { events: [] }],
  ['getHabits', { habits: [] }],
  ['createEvent', { id: 'e1' }],
  ['createEvents', { created: 2 }],
  ['updateEvent', { id: 'e1' }],
  ['deleteEvent', { id: 'e1' }],
  ['proposeAction', { action: 'Run', entityType: 'event' }],
  ['proposeAction', { error: 'Event not found' }],
  [
    'proposeChanges',
    { cards: [{ action: 'Delete Kite repair', entityType: 'event' }], notes: [], leftOut: {} },
  ],
  ['proposeChanges', { error: 'No change left to propose.' }],
  ['proposeEvent', { title: 'Standup', date: '2026-06-02', start: '09:00', end: '10:00' }],
  ['proposeEvent', { error: 'Template not found' }],
  ['proposeMeasureEntry', MEASURE_PROPOSAL],
  ['showWeekCalendar', { weekStart: '2026-06-02', events: [] }],
  ['showScheduleSuggestion', {}],
  ['showLifeBalance', {}],
  ['showTaskCard', { title: 'Task', type: 'task', status: 'pending' }],
  ['showHabitCard', { title: 'Habit', status: 'pending' }],
  ['showGoalCard', { title: 'Goal', status: 'pending' }],
  ['showReflectionCard', {}],
  ['unknown', {}],
  ['constructor', {}],
]

const CHECK_IN_PROPOSAL = {
  eventId: '11111111-1111-4111-8111-111111111111',
  title: 'Strength',
  startAt: '2026-12-26T09:00:00.000Z',
  planVersion: 'v1',
  routeId: 'main',
  results: [{ itemId: 'jog', status: 'skipped' }],
  lines: [{ name: 'Jog', planned: '20 min' }],
}

const PLAN_CHANGE = {
  eventId: '11111111-1111-4111-8111-111111111111',
  title: 'Strength',
  startAt: '2026-12-26T09:00:00.000Z',
  planVersion: 'v1',
  afterVersion: 'v2',
  change: { changes: [{ item: 'i1', action: 'drop' }] },
  newIds: [],
  lines: [{ action: 'drop', name: 'Jog', before: 'Jog: 20 min' }],
}

describe('rendersToolResult', () => {
  it.each([
    ['check-in', 'proposeCheckIn', CHECK_IN_PROPOSAL],
    ['plan change', 'proposePlanChange', PLAN_CHANGE],
  ])('draws the %s card with the chat append, and nothing for a refusal', async (_, tool, card) => {
    const append = vi.fn()
    const { container, rerender } = render(
      <ToolResultRenderer toolInvocation={makeInvocation(tool, card)} append={append} />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Strength' }))
    expect(append).toHaveBeenCalledWith({ role: 'user', content: '[DENY]' })
    rerender(
      <ToolResultRenderer
        toolInvocation={makeInvocation(tool, { error: 'Already checked in.' })}
      />,
    )
    expect(container.childElementCount).toBe(0)
  })

  it.each(TOOL_OUTPUTS)('agrees with what the renderer draws for %s', (toolName, result) => {
    getEventsForDayMock.mockResolvedValue([])
    const { container } = render(
      <ToolResultRenderer toolInvocation={makeInvocation(toolName, result)} />,
    )
    expect(rendersToolResult(toolName, result)).toBe(container.childElementCount > 0)
  })

  // A refused proposal (unknown or foreign measure, bad day or unit) is an
  // error for the model to read: no card, and no empty Cy row for it.
  it.each([
    ['a tool error', { error: 'Measure not found' }],
    ['an output that is not a proposal', { ...MEASURE_PROPOSAL, measureId: 'not-a-guid' }],
    ['an output with an extra key', { ...MEASURE_PROPOSAL, html: '<b>hi</b>' }],
  ])('draws no measure card for %s', (_label, result) => {
    const { container } = render(
      <ToolResultRenderer toolInvocation={makeInvocation('proposeMeasureEntry', result)} />,
    )
    expect(container.childElementCount).toBe(0)
    expect(rendersToolResult('proposeMeasureEntry', result)).toBe(false)
  })

  it('draws the measure card with the parsed proposal and the chat append', async () => {
    const append = vi.fn()
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('proposeMeasureEntry', MEASURE_PROPOSAL)}
        append={append}
      />,
    )
    expect(screen.getByTestId('measure-proposal')).toHaveTextContent(
      'Body weight | 79.4 kg | 2027-02-14',
    )
    await userEvent.click(screen.getByRole('button', { name: 'measure-deny' }))
    expect(append).toHaveBeenCalledWith({ role: 'user', content: '[DENY]' })
  })

  it('draws nothing for the tools that only feed the model', () => {
    for (const toolName of [
      'getWeekSchedule',
      'getHabits',
      'createEvent',
      'createEvents',
      'updateEvent',
      'deleteEvent',
    ]) {
      expect(rendersToolResult(toolName), toolName).toBe(false)
    }
  })
})

describe('ToolResultRenderer', () => {
  it('returns null for unknown tool', () => {
    const { container } = render(
      <ToolResultRenderer toolInvocation={makeInvocation('unknown', {})} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('calls onScheduleUpdate when showWeekCalendar result rendered', () => {
    const onScheduleUpdate = vi.fn()
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('showWeekCalendar', {
          weekStart: '2026-06-02',
          events: [
            {
              id: '1',
              title: 'E',
              start: '2026-06-02T09:00:00',
              end: '2026-06-02T10:00:00',
              type: 'calendar',
            },
          ],
        })}
        onScheduleUpdate={onScheduleUpdate}
      />,
    )
    expect(onScheduleUpdate).toHaveBeenCalledWith('2026-06-02', expect.any(Array))
  })

  it('reports the week once from an effect, so a parent that stores it does not loop', () => {
    const seen = vi.fn()
    const invocation = makeInvocation('showWeekCalendar', { weekStart: '2026-06-02', events: [] })
    function Parent(): React.JSX.Element {
      const [, setState] = React.useState<object>({})
      return (
        <ToolResultRenderer
          toolInvocation={invocation}
          onScheduleUpdate={(weekStart, events) => {
            seen(weekStart, events)
            setState({ weekStart, events })
          }}
        />
      )
    }
    render(<Parent />)
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('renders showWeekCalendar with task/goal/habit event types', () => {
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('showWeekCalendar', {
          weekStart: '2026-06-02',
          events: [
            {
              id: '1',
              title: 'A',
              start: '2026-06-02T09:00:00',
              end: '2026-06-02T10:00:00',
              type: 'task',
            },
            {
              id: '2',
              title: 'B',
              start: '2026-06-02T10:00:00',
              end: '2026-06-02T11:00:00',
              type: 'goal',
            },
            {
              id: '3',
              title: 'C',
              start: '2026-06-02T11:00:00',
              end: '2026-06-02T12:00:00',
              type: 'habit',
            },
          ],
        })}
      />,
    )
    expect(screen.getByTestId('week-cal')).toBeInTheDocument()
  })

  it.each([true, false])('draws the week on the clock the setting says (24-hour: %s)', (use24h) => {
    render(
      <ClockSettingProvider use24h={use24h}>
        <ToolResultRenderer
          toolInvocation={makeInvocation('showWeekCalendar', {
            weekStart: '2026-06-02',
            events: [],
          })}
        />
      </ClockSettingProvider>,
    )
    expect(screen.getByTestId('week-cal')).toHaveAttribute('data-use24h', String(use24h))
  })

  it('renders showWeekCalendar without onScheduleUpdate', () => {
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('showWeekCalendar', {
          weekStart: '2026-06-02',
          events: [],
        })}
      />,
    )
    expect(screen.getByTestId('week-cal')).toBeInTheDocument()
  })

  it('renders showWeekCalendar with undefined events (uses empty array fallback)', () => {
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('showWeekCalendar', {
          weekStart: '2026-06-02',
        })}
      />,
    )
    expect(screen.getByTestId('week-cal')).toBeInTheDocument()
  })

  it('passes an empty array to onScheduleUpdate when events are undefined', () => {
    const onScheduleUpdate = vi.fn()
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('showWeekCalendar', {
          weekStart: '2026-06-02',
        })}
        onScheduleUpdate={onScheduleUpdate}
      />,
    )
    expect(onScheduleUpdate).toHaveBeenCalledWith('2026-06-02', [])
  })

  it('deny without append prop does not throw', async () => {
    const user = userEvent.setup()
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('proposeAction', {
          action: 'Run daily',
          entityType: 'habit',
        })}
      />,
    )
    await user.click(screen.getByText('deny'))
  })

  it('calls onItemConfirmed when ActionConfirmCard confirmed', async () => {
    const user = userEvent.setup()
    const onItemConfirmed = vi.fn()
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('proposeAction', {
          action: 'Run daily',
          entityType: 'habit',
          date: '2026-06-02',
          time: '07:00',
        })}
        onItemConfirmed={onItemConfirmed}
      />,
    )
    await user.click(screen.getByText('confirm'))
    expect(onItemConfirmed).toHaveBeenCalledWith('Run daily', 'habit', '2026-06-02', '07:00')
  })

  it('sends [DENY], the action and the reason when deny has a reason', async () => {
    const user = userEvent.setup()
    const append = vi.fn()
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('proposeAction', {
          action: 'Run daily',
          entityType: 'habit',
        })}
        append={append}
      />,
    )
    await user.click(screen.getByText('deny-with-reason'))
    expect(append).toHaveBeenCalledWith({
      role: 'user',
      content: '[DENY] Run daily reason: wrong time',
      reason: 'wrong time',
    })
  })

  it('names the declined action when deny has no reason (cybond-specs#52)', async () => {
    const user = userEvent.setup()
    const append = vi.fn()
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('proposeAction', {
          action: 'Move the standup',
          entityType: 'event',
          date: '2027-01-05',
          time: '10:00',
          detail: 'One hour later',
        })}
        append={append}
      />,
    )
    await user.click(screen.getByText('deny'))
    expect(append).toHaveBeenCalledWith({
      role: 'user',
      content: '[DENY] Move the standup · 2027-01-05 · 10:00 · One hour later',
      reason: '',
    })
  })

  it('names what is being confirmed in the [CONFIRM] line (cybond-specs#52)', async () => {
    const user = userEvent.setup()
    const append = vi.fn()
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('proposeAction', {
          action: 'Delete the standup',
          entityType: 'event',
          date: '2027-01-05',
          time: '09:00',
        })}
        append={append}
      />,
    )
    await user.click(screen.getByText('confirm'))
    expect(append).toHaveBeenCalledWith({
      role: 'user',
      content: '[CONFIRM] Delete the standup · 2027-01-05 · 09:00',
    })
  })

  // cybond-specs#52: a proposal the tool versioned is made by the card itself;
  // the server rechecks it, and only a made change sends the record-only line.
  describe('a versioned proposeAction card', () => {
    const ENTITY_ID = '6c1f9d2a-8b3e-4f5a-9d7c-1e2b3c4d5e6f'
    const VERSION = 'a'.repeat(64)
    // The words are the tool's, built from `changes` over the stored event
    // (action-card-view.ts); the renderer shows and records them as they are.
    const MOVE = {
      entityType: 'event',
      entityId: ENTITY_ID,
      operation: 'update',
      action: 'Move the standup',
      date: '2027-01-05',
      time: '10:00–10:30',
      detail: 'Was 2027-01-05 09:00–09:30',
      changes: { startAt: '2027-01-05T10:00:00Z', endAt: '2027-01-05T10:30:00Z' },
      version: VERSION,
    }
    const DELETE = {
      entityType: 'event',
      entityId: ENTITY_ID,
      operation: 'delete',
      action: 'Delete the standup',
      date: '2027-01-05',
      time: '09:00–09:30',
      version: VERSION,
    }

    beforeEach(() => {
      confirmProposedActionMock.mockReset()
      noticeActionErrorMock.mockReset()
    })

    function renderCard(result: unknown): {
      readonly append: ReturnType<typeof vi.fn>
      readonly onItemConfirmed: ReturnType<typeof vi.fn>
    } {
      const append = vi.fn()
      const onItemConfirmed = vi.fn()
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeAction', result)}
          append={append}
          onItemConfirmed={onItemConfirmed}
        />,
      )
      return { append, onItemConfirmed }
    }

    it('makes the update with only its target, version and changes, then records it', async () => {
      confirmProposedActionMock.mockResolvedValue({ done: true })
      const { append, onItemConfirmed } = renderCard(MOVE)
      await userEvent.click(screen.getByText('confirm'))
      expect(await screen.findByTestId('confirm-outcome')).toHaveTextContent('"done"')
      expect(confirmProposedActionMock).toHaveBeenCalledExactlyOnceWith({
        entityId: ENTITY_ID,
        operation: 'update',
        version: VERSION,
        changes: MOVE.changes,
      })
      expect(append).toHaveBeenCalledExactlyOnceWith({
        role: 'user',
        content:
          '[CONFIRMED] Move the standup · 2027-01-05 · 10:00–10:30 · Was 2027-01-05 09:00–09:30',
      })
      expect(onItemConfirmed).toHaveBeenCalledWith(
        'Move the standup',
        'event',
        '2027-01-05',
        '10:00–10:30',
      )
    })

    it("sends the card's sharing mark back with its changes", async () => {
      confirmProposedActionMock.mockResolvedValue({ done: true })
      renderCard({ ...MOVE, sharingAsked: true })
      await userEvent.click(screen.getByText('confirm'))
      expect(await screen.findByTestId('confirm-outcome')).toHaveTextContent('"done"')
      expect(confirmProposedActionMock).toHaveBeenCalledExactlyOnceWith({
        entityId: ENTITY_ID,
        operation: 'update',
        version: VERSION,
        changes: MOVE.changes,
        sharingAsked: true,
      })
    })

    it('makes a delete with no changes', async () => {
      confirmProposedActionMock.mockResolvedValue({ done: true })
      const { append } = renderCard({ ...DELETE, changes: { title: 'stray' } })
      await userEvent.click(screen.getByText('confirm'))
      expect(await screen.findByTestId('confirm-outcome')).toHaveTextContent('"done"')
      expect(confirmProposedActionMock).toHaveBeenCalledExactlyOnceWith({
        entityId: ENTITY_ID,
        operation: 'delete',
        version: VERSION,
      })
      expect(append).toHaveBeenCalledWith({
        role: 'user',
        content: '[CONFIRMED] Delete the standup · 2027-01-05 · 09:00–09:30',
      })
    })

    it.each([
      [{ refused: 'missing' }, "That event isn't on your calendar any more. Ask Cy again."],
      [{ refused: 'fixed' }, "That event is fixed, so Cy can't change it. You can in the app."],
      [
        { refused: 'changed' },
        'That event changed after Cy proposed this, so nothing was changed. Ask Cy again.',
      ],
      [{ refused: 'goal' }, "That event marks a goal as done, so Cy can't change it here."],
      [{ refused: 'failed' }, "Couldn't make the change. Try again."],
      // A code this build does not know, or one off the prototype, says it plainly.
      [{ refused: 'toString' }, "Couldn't make the change. Try again."],
      [{ refused: 'rate-limited' }, "Couldn't make the change. Try again."],
      [{ error: 'Unauthorized' }, 'You are signed out.'],
      // A server string never reaches the card.
      [{ error: 'relation "events" does not exist' }, "Couldn't make the change. Try again."],
    ])('keeps the card open on %j with its own line and sends nothing', async (made, line) => {
      confirmProposedActionMock.mockResolvedValue(made as never)
      const { append, onItemConfirmed } = renderCard(MOVE)
      await userEvent.click(screen.getByText('confirm'))
      expect(await screen.findByTestId('confirm-outcome')).toHaveTextContent(
        JSON.stringify({ error: line }),
      )
      expect(append).not.toHaveBeenCalled()
      expect(onItemConfirmed).not.toHaveBeenCalled()
    })

    it('leaves the card to confirm again after a failure the notice tells the person about', async () => {
      const stale = new Error('Server Action unavailable.')
      confirmProposedActionMock.mockRejectedValue(stale)
      noticeActionErrorMock.mockReturnValue(true)
      const { append } = renderCard(MOVE)
      await userEvent.click(screen.getByText('confirm'))
      expect(await screen.findByTestId('confirm-outcome')).toHaveTextContent('"open"')
      expect(noticeActionErrorMock).toHaveBeenCalledExactlyOnceWith(stale)
      expect(append).not.toHaveBeenCalled()
    })

    it('says plainly when the request fails', async () => {
      confirmProposedActionMock.mockRejectedValue(new Error('network'))
      noticeActionErrorMock.mockReturnValue(false)
      const { append } = renderCard(DELETE)
      await userEvent.click(screen.getByText('confirm'))
      expect(await screen.findByTestId('confirm-outcome')).toHaveTextContent(
        `{"error":"Couldn't make the change. Try again."}`,
      )
      expect(append).not.toHaveBeenCalled()
    })

    it('confirms without an append or onItemConfirmed prop', async () => {
      confirmProposedActionMock.mockResolvedValue({ done: true })
      render(<ToolResultRenderer toolInvocation={makeInvocation('proposeAction', DELETE)} />)
      await userEvent.click(screen.getByText('confirm'))
      expect(await screen.findByTestId('confirm-outcome')).toHaveTextContent('"done"')
    })

    it('sends a legacy card (no version) the [CONFIRM] line and writes nothing', async () => {
      const { append } = renderCard({ action: 'Delete the standup', entityType: 'event' })
      await userEvent.click(screen.getByText('confirm'))
      expect(await screen.findByTestId('confirm-outcome')).toHaveTextContent('"done"')
      expect(confirmProposedActionMock).not.toHaveBeenCalled()
      expect(append).toHaveBeenCalledWith({ role: 'user', content: '[CONFIRM] Delete the standup' })
    })
  })

  // cybond-specs#60: one call, a card per change, and the note on what was left out.
  it('draws a card per proposeChanges change and its notes, each card its own key', async () => {
    confirmProposedActionMock.mockResolvedValue({ done: true })
    const append = vi.fn()
    const card = {
      entityType: 'event',
      entityId: '0b6f2a4e-1c3d-4e5f-8a7b-9c0d1e2f3a4b',
      operation: 'delete',
      date: '2031-06-03',
      version: 'a'.repeat(64),
    }
    const changes = {
      cards: [
        { ...card, action: 'Delete Kite repair' },
        { ...card, action: 'Delete Seed swap' },
      ],
      notes: ['1 change already made, left out.'],
      leftOut: { fixed: [], done: ['e3'], unknown: [], invalid: [] },
    }
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('proposeChanges', changes)}
        append={append}
      />,
    )
    expect(screen.getByText('1 change already made, left out.')).toBeVisible()
    const confirms = screen.getAllByRole('button', { name: 'confirm' })
    expect(confirms).toHaveLength(2)
    await userEvent.click(confirms[1]!)
    expect(confirmProposedActionMock).toHaveBeenCalledOnce()
    expect(append).toHaveBeenCalledWith({
      role: 'user',
      content: expect.stringMatching(/^\[CONFIRMED\] Delete Seed swap/),
    })
  })

  it('draws no action card for a refused proposeAction', () => {
    const { container } = render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('proposeAction', { error: 'Event not found' })}
      />,
    )
    expect(container).toBeEmptyDOMElement()
    expect(rendersToolResult('proposeAction', { error: 'Event not found' })).toBe(false)
  })

  it('renders showTaskCard as an ActivityCard with a next-slot detail', () => {
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('showTaskCard', {
          taskId: 't1',
          title: 'Buy milk',
          type: 'task',
          status: 'pending',
          nextSlot: 'Mon 9am',
        })}
      />,
    )
    const card = screen.getByTestId('activity-card')
    expect(card).toHaveAttribute('data-type', 'task')
    expect(card).toHaveAttribute('data-status', 'pending')
    expect(screen.getByText('Buy milk')).toBeInTheDocument()
    expect(screen.getByText('Next: Mon 9am')).toBeInTheDocument()
  })

  it('renders showTaskCard with no next slot (no detail line)', () => {
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('showTaskCard', {
          taskId: 't1',
          title: 'Buy milk',
          type: 'task',
          status: 'completed',
        })}
      />,
    )
    expect(screen.getByTestId('activity-card')).toBeInTheDocument()
    expect(screen.queryByText(/^Next:/)).not.toBeInTheDocument()
  })

  it('renders showHabitCard as a habit ActivityCard carrying the streak', () => {
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('showHabitCard', {
          taskId: 'h1',
          title: 'Meditate',
          status: 'pending',
          streak: 5,
        })}
      />,
    )
    const card = screen.getByTestId('activity-card')
    expect(card).toHaveAttribute('data-type', 'habit')
    expect(card).toHaveAttribute('data-streak', '5')
    expect(screen.getByText('Meditate')).toBeInTheDocument()
  })

  it('renders showGoalCard as a goal ActivityCard with a target-date detail', () => {
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('showGoalCard', {
          taskId: 'g1',
          title: 'Run a marathon',
          status: 'in_progress',
          targetDate: '2026-08-01',
        })}
      />,
    )
    const card = screen.getByTestId('activity-card')
    expect(card).toHaveAttribute('data-type', 'goal')
    expect(screen.getByText('Target: 2026-08-01')).toBeInTheDocument()
  })

  it('renders showGoalCard with no target date (no detail line)', () => {
    render(
      <ToolResultRenderer
        toolInvocation={makeInvocation('showGoalCard', {
          taskId: 'g1',
          title: 'Run a marathon',
          status: 'pending',
        })}
      />,
    )
    expect(screen.getByTestId('activity-card')).toBeInTheDocument()
    expect(screen.queryByText(/^Target:/)).not.toBeInTheDocument()
  })

  describe('proposeEvent', () => {
    const proposal = {
      title: 'Standup',
      date: '2026-06-02',
      start: '09:00',
      end: '10:00',
    }
    const RANGE = JSON.stringify(localDayRange('2026-06-02'))
    const workEvent = {
      id: 'w',
      title: 'Work',
      start: new Date(2026, 5, 2, 9).toISOString(),
      end: new Date(2026, 5, 2, 17).toISOString(),
      fixed: true,
      allDay: false,
    }

    beforeEach(() => {
      getEventsForDayMock.mockReset()
      getEventsForDayMock.mockResolvedValue([workEvent])
    })

    it('looks the local day up once and shares the events with the card and the preview', async () => {
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', proposal)}
          inlineDayPreview
        />,
      )
      expect(screen.getByTestId('card-day')).toHaveTextContent('{"status":"loading"}')
      expect(screen.getByTestId('card-day')).toHaveAttribute('data-range', RANGE)
      const preview = await screen.findByTestId('day-preview')
      expect(preview).toHaveTextContent('Work')
      expect(preview).toHaveAttribute('data-range', RANGE)
      expect(screen.getByTestId('card-day')).toHaveTextContent('"status":"ready"')
      expect(screen.getByTestId('card-day')).toHaveTextContent('"title":"Work"')
      expect(getEventsForDayMock).toHaveBeenCalledTimes(1)
      expect(getEventsForDayMock).toHaveBeenCalledWith(localDayRange('2026-06-02'))
    })

    it('looks the day up for the card even without the inline preview', async () => {
      render(<ToolResultRenderer toolInvocation={makeInvocation('proposeEvent', proposal)} />)
      await waitFor(() =>
        expect(screen.getByTestId('card-day')).toHaveTextContent('"status":"ready"'),
      )
      expect(getEventsForDayMock).toHaveBeenCalledTimes(1)
    })

    it('slots no preview while the lookup is pending or after it fails', async () => {
      getEventsForDayMock.mockRejectedValue(new Error('offline'))
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', proposal)}
          inlineDayPreview
        />,
      )
      expect(screen.queryByTestId('day-preview')).not.toBeInTheDocument()
      await waitFor(() =>
        expect(screen.getByTestId('card-day')).toHaveTextContent('{"status":"failed"}'),
      )
      expect(screen.queryByTestId('day-preview')).not.toBeInTheDocument()
    })

    it('fires onEventProposed exactly once on mount with the tool-call proposal', () => {
      const onEventProposed = vi.fn()
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', proposal)}
          onEventProposed={onEventProposed}
        />,
      )
      expect(onEventProposed).toHaveBeenCalledTimes(1)
      expect(onEventProposed).toHaveBeenCalledWith({
        toolCallId: 'tc1',
        createId: expect.any(String),
        ...proposal,
      })
    })

    it('renders the EventProposalCard with the proposed title', () => {
      render(<ToolResultRenderer toolInvocation={makeInvocation('proposeEvent', proposal)} />)
      expect(screen.getByText('Standup')).toBeInTheDocument()
    })

    it('resolves confirmed with the created event through onEventResolved', async () => {
      const user = userEvent.setup()
      const onEventResolved = vi.fn()
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', proposal)}
          onEventResolved={onEventResolved}
        />,
      )
      await user.click(screen.getByText('proposal-confirm'))
      expect(onEventResolved).toHaveBeenCalledWith('tc1', 'confirmed', {
        id: 'task-1',
        title: 'Standup',
        start: '2026-06-02T13:00:00.000Z',
        end: '2026-06-02T14:00:00.000Z',
      })
    })

    it('resolves denied through onEventResolved', async () => {
      const user = userEvent.setup()
      const onEventResolved = vi.fn()
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', proposal)}
          onEventResolved={onEventResolved}
        />,
      )
      await user.click(screen.getByText('proposal-deny'))
      expect(onEventResolved).toHaveBeenCalledWith('tc1', 'denied')
    })

    it('does not throw when neither proposal callback is provided', async () => {
      const user = userEvent.setup()
      render(<ToolResultRenderer toolInvocation={makeInvocation('proposeEvent', proposal)} />)
      await user.click(screen.getByText('proposal-confirm'))
      await user.click(screen.getByText('proposal-deny'))
    })

    it('does not slot the day preview when inlineDayPreview is not set', () => {
      render(<ToolResultRenderer toolInvocation={makeInvocation('proposeEvent', proposal)} />)
      expect(screen.queryByTestId('day-preview')).not.toBeInTheDocument()
    })

    it('slots the day preview in ghost state when inlineDayPreview is set', async () => {
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', proposal)}
          inlineDayPreview
        />,
      )
      const preview = await screen.findByTestId('day-preview')
      expect(preview).toHaveAttribute('data-state', 'ghost')
    })

    it('drives the preview to confirmed once the proposal is confirmed', async () => {
      const user = userEvent.setup()
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', proposal)}
          inlineDayPreview
        />,
      )
      await screen.findByTestId('day-preview')
      await user.click(screen.getByText('proposal-confirm'))
      expect(screen.getByTestId('day-preview')).toHaveAttribute('data-state', 'confirmed')
    })

    it('drives the preview to removed once the proposal is denied', async () => {
      const user = userEvent.setup()
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', proposal)}
          inlineDayPreview
        />,
      )
      await screen.findByTestId('day-preview')
      await user.click(screen.getByText('proposal-deny'))
      expect(screen.getByTestId('day-preview')).toHaveAttribute('data-state', 'removed')
    })

    const recurringProposal = {
      ...proposal,
      recurrence: 'weekly' as const,
      recurrenceDays: ['Mon', 'Fri'] as const,
      recurrenceCount: 8,
    }

    it('threads recurrence fields into onEventProposed', () => {
      const onEventProposed = vi.fn()
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', recurringProposal)}
          onEventProposed={onEventProposed}
        />,
      )
      expect(onEventProposed).toHaveBeenCalledWith({
        toolCallId: 'tc1',
        createId: expect.any(String),
        ...recurringProposal,
      })
    })

    it('threads the description into onEventProposed', () => {
      const onEventProposed = vi.fn()
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', {
            ...proposal,
            description: 'bring x-rays',
          })}
          onEventProposed={onEventProposed}
        />,
      )
      expect(onEventProposed).toHaveBeenCalledWith(
        expect.objectContaining({ toolCallId: 'tc1', description: 'bring x-rays' }),
      )
    })

    // cybond-specs#45: a proposal built from a template carries its blocks,
    // colour and name; an unknown template id is a tool error, never a card.
    const templated = {
      ...proposal,
      details: [
        { id: 'b6a1e3f0-1c2d-4e5f-8a9b-0c1d2e3f4a5b', kind: 'note', text: 'Rest', shared: false },
      ],
      color: 'blue',
      templateName: 'Leg day',
    }

    it('hands the template fields to the card', () => {
      render(<ToolResultRenderer toolInvocation={makeInvocation('proposeEvent', templated)} />)
      const card = screen.getByTestId('card-template')
      expect(card).toHaveTextContent('Leg day')
      expect(card).toHaveAttribute('data-details', JSON.stringify(templated.details))
      expect(card).toHaveAttribute('data-color', '"blue"')
    })

    it('threads the template fields into onEventProposed', () => {
      const onEventProposed = vi.fn()
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', templated)}
          onEventProposed={onEventProposed}
        />,
      )
      expect(onEventProposed).toHaveBeenCalledWith({
        toolCallId: 'tc1',
        createId: expect.any(String),
        ...templated,
      })
    })

    it('draws no card and proposes nothing for a tool error', () => {
      const onEventProposed = vi.fn()
      const result = { error: 'Template not found' }
      const { container } = render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', result)}
          onEventProposed={onEventProposed}
        />,
      )
      expect(container.childElementCount).toBe(0)
      expect(onEventProposed).not.toHaveBeenCalled()
      expect(rendersToolResult('proposeEvent', result)).toBe(false)
    })

    it('threads the recurrence frequency into the slotted day preview', async () => {
      render(
        <ToolResultRenderer
          toolInvocation={makeInvocation('proposeEvent', recurringProposal)}
          inlineDayPreview
        />,
      )
      expect(await screen.findByTestId('day-preview')).toHaveAttribute('data-recurrence', 'weekly')
    })
  })
})
