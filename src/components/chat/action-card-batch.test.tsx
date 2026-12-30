import * as React from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { confirmProposedActions } from '@/server/actions/chat-action'
import { noticeActionError } from '@/lib/action-error-notice'
import { ACTION_REFUSAL_LINES, MAX_BULK_ACTIONS } from '@/lib/chat/action-refusals'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'
import { ActionCardBatch } from './action-card-batch'
import { ToolResultRenderer } from './tool-result-renderer'

// cybond-specs#50: "Confirm all" on a message's open action cards, driven
// through the real renderer and card; only the server action is stubbed.
vi.mock('@/server/actions/day-events', () => ({ getEventsForDay: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({ saveWalkCheckIn: vi.fn() }))
// The other cards the renderer draws are not under test here.
vi.mock('@/components/chat/event-proposal-card', () => ({ EventProposalCard: () => null }))
vi.mock('@/components/chat/habit-proposal-card', () => ({ HabitProposalCard: () => null }))
vi.mock('@/components/chat/measure-proposal-card', () => ({ MeasureProposalCard: () => null }))
vi.mock('@/components/cards/schedule-suggestion', () => ({ ScheduleSuggestion: () => null }))
vi.mock('@/server/actions/chat-action', () => ({
  confirmProposedAction: vi.fn(),
  confirmProposedActions: vi.fn(),
}))
const confirmAllMock = vi.mocked(confirmProposedActions)
vi.mock('@/lib/action-error-notice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/action-error-notice')>()),
  noticeActionError: vi.fn(),
}))
const noticeActionErrorMock = vi.mocked(noticeActionError)

const VERSION = 'b'.repeat(64)
const CONFIRM_ALL = /^Confirm all/

/** A made-up versioned delete card, numbered so each is its own event. */
function deleteCard(n: number): Record<string, unknown> {
  return {
    entityType: 'event',
    entityId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    operation: 'delete',
    action: `Delete book club ${n}`,
    date: '2031-05-10',
    version: VERSION,
  }
}

const MOVE = {
  entityType: 'event',
  entityId: '00000000-0000-4000-8000-0000000000aa',
  operation: 'update',
  action: 'Move pottery class',
  date: '2031-05-09',
  time: '17:00–18:00',
  changes: { startAt: '2031-05-09T17:00:00Z', endAt: '2031-05-09T18:00:00Z' },
  version: VERSION,
}
/** A card from before cards carried a version: the model makes its change. */
const LEGACY = { entityType: 'event', action: 'Delete the old reading slot' }

interface Rendered {
  readonly append: ReturnType<typeof vi.fn>
  readonly onItemConfirmed: ReturnType<typeof vi.fn>
}

function renderCards(results: readonly unknown[], batched = true): Rendered {
  const append = vi.fn()
  const onItemConfirmed = vi.fn()
  const cards = results.map((result, i) => (
    <ToolResultRenderer
      key={`c${i}`}
      toolInvocation={{ toolCallId: `c${i}`, toolName: 'proposeAction', result }}
      append={append}
      onItemConfirmed={onItemConfirmed}
    />
  ))
  render(
    batched ? (
      <ActionCardBatch append={append} onItemConfirmed={onItemConfirmed}>
        {cards}
      </ActionCardBatch>
    ) : (
      <>{cards}</>
    ),
  )
  return { append, onItemConfirmed }
}

function confirmAllButton(): HTMLElement {
  return screen.getByRole('button', { name: CONFIRM_ALL })
}

/** The card holding an action's words. */
function cardOf(action: string): HTMLElement {
  return screen.getByText(action).closest('[class*="shadow-sm"]') as HTMLElement
}

beforeEach(() => {
  confirmAllMock.mockReset()
  noticeActionErrorMock.mockReset()
})

describe('ActionCardBatch: when "Confirm all" shows', () => {
  it('shows nothing for one open card', () => {
    renderCards([deleteCard(1)])
    expect(screen.queryByRole('button', { name: CONFIRM_ALL })).not.toBeInTheDocument()
  })

  it('counts the open versioned cards; a legacy card is not one', () => {
    renderCards([deleteCard(1), LEGACY, MOVE])
    expect(confirmAllButton()).toHaveTextContent('Confirm all (2)')
  })

  it('shows nothing outside a batch', () => {
    renderCards([deleteCard(1), deleteCard(2)], false)
    expect(screen.queryByRole('button', { name: CONFIRM_ALL })).not.toBeInTheDocument()
  })

  it('drops a card the person starts to decline', async () => {
    renderCards([deleteCard(1), deleteCard(2), deleteCard(3)])
    await userEvent.click(screen.getByRole('button', { name: 'Deny: Delete book club 1' }))
    expect(confirmAllButton()).toHaveTextContent('Confirm all (2)')
    await userEvent.click(screen.getByRole('button', { name: 'Deny: Delete book club 2' }))
    expect(screen.queryByRole('button', { name: CONFIRM_ALL })).not.toBeInTheDocument()
  })

  it('names at most one batch of cards', () => {
    renderCards(Array.from({ length: MAX_BULK_ACTIONS + 1 }, (_, i) => deleteCard(i + 1)))
    expect(confirmAllButton()).toHaveTextContent(`Confirm all (${MAX_BULK_ACTIONS})`)
  })
})

describe('ActionCardBatch: Confirm all', () => {
  it("sends an update's sharing mark back, and none for a delete", async () => {
    confirmAllMock.mockResolvedValue({ results: [{ done: true }, { done: true }] })
    renderCards([
      { ...deleteCard(1), sharingAsked: true },
      { ...MOVE, sharingAsked: true },
    ])
    await userEvent.click(confirmAllButton())
    const items = confirmAllMock.mock.calls[0]?.[0]
    expect(items).not.toHaveProperty([0, 'sharingAsked'])
    expect(items).toHaveProperty([1, 'sharingAsked'], true)
  })

  it('makes every change in one call, sending only target, operation, version and changes', async () => {
    confirmAllMock.mockResolvedValue({ results: [{ done: true }, { done: true }] })
    const { append, onItemConfirmed } = renderCards([deleteCard(1), MOVE])
    await userEvent.click(confirmAllButton())
    expect(confirmAllMock).toHaveBeenCalledExactlyOnceWith([
      { entityId: deleteCard(1).entityId, operation: 'delete', version: VERSION },
      { entityId: MOVE.entityId, operation: 'update', version: VERSION, changes: MOVE.changes },
    ])
    expect(screen.getAllByText('Confirmed')).toHaveLength(2)
    expect(append).toHaveBeenCalledExactlyOnceWith({
      role: 'user',
      content:
        '[CONFIRMED] Delete book club 1 · 2031-05-10\n' +
        '[CONFIRMED] Move pottery class · 2031-05-09 · 17:00–18:00',
    })
    expect(onItemConfirmed).toHaveBeenCalledTimes(2)
    expect(onItemConfirmed).toHaveBeenCalledWith(
      'Move pottery class',
      'event',
      '2031-05-09',
      '17:00–18:00',
    )
    // A settled card leaves in its effect, just after it draws its outcome.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: CONFIRM_ALL })).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('status')).toHaveTextContent('Saved 2 of 2.')
  })

  it('marks done what was made and leaves a refused card open with its line', async () => {
    confirmAllMock.mockResolvedValue({ results: [{ done: true }, { refused: 'fixed' }] })
    const { append, onItemConfirmed } = renderCards([deleteCard(1), deleteCard(2)])
    await userEvent.click(confirmAllButton())
    expect(within(cardOf('Delete book club 1')).getByText('Confirmed')).toBeInTheDocument()
    const refused = cardOf('Delete book club 2')
    expect(within(refused).getByRole('alert')).toHaveTextContent(ACTION_REFUSAL_LINES.fixed)
    expect(
      within(refused).getByRole('button', { name: 'Confirm: Delete book club 2' }),
    ).toBeEnabled()
    expect(append).toHaveBeenCalledExactlyOnceWith({
      role: 'user',
      content: '[CONFIRMED] Delete book club 1 · 2031-05-10',
    })
    expect(onItemConfirmed).toHaveBeenCalledOnce()
    expect(screen.getByRole('status')).toHaveTextContent('Saved 1 of 2; 1 not saved.')
  })

  it('says which cards were refused and why, each on its own card, and how many saved', async () => {
    confirmAllMock.mockResolvedValue({
      results: [{ refused: 'changed' }, { done: true }, { refused: 'fixed' }],
    })
    renderCards([deleteCard(1), deleteCard(2), deleteCard(3)])
    await userEvent.click(confirmAllButton())
    expect(within(cardOf('Delete book club 1')).getByRole('alert')).toHaveTextContent(
      ACTION_REFUSAL_LINES.changed,
    )
    expect(within(cardOf('Delete book club 2')).getByText('Confirmed')).toBeInTheDocument()
    expect(within(cardOf('Delete book club 3')).getByRole('alert')).toHaveTextContent(
      ACTION_REFUSAL_LINES.fixed,
    )
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: CONFIRM_ALL })).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('status')).toHaveTextContent('Saved 1 of 3; 2 not saved.')
  })

  it('shows no count before the first Confirm all', () => {
    renderCards([deleteCard(1), deleteCard(2)])
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('treats a card the answer left out as failed', async () => {
    confirmAllMock.mockResolvedValue({ results: [{ done: true }] })
    renderCards([deleteCard(1), deleteCard(2)])
    await userEvent.click(confirmAllButton())
    expect(within(cardOf('Delete book club 2')).getByRole('alert')).toHaveTextContent(
      ACTION_REFUSAL_LINES.failed,
    )
  })

  it('sends at most one batch; the rest stay open', async () => {
    confirmAllMock.mockResolvedValue({
      results: Array.from({ length: MAX_BULK_ACTIONS }, () => ({ done: true })),
    })
    renderCards(Array.from({ length: MAX_BULK_ACTIONS + 1 }, (_, i) => deleteCard(i + 1)))
    await userEvent.click(confirmAllButton())
    expect(confirmAllMock.mock.calls[0]![0]).toHaveLength(MAX_BULK_ACTIONS)
    expect(screen.getAllByText('Confirmed')).toHaveLength(MAX_BULK_ACTIONS)
    expect(
      screen.getByRole('button', { name: `Confirm: Delete book club ${MAX_BULK_ACTIONS + 1}` }),
    ).toBeEnabled()
  })

  it.each([
    ['the limiter', { refused: 'failed' }, ACTION_REFUSAL_LINES.failed],
    ['no session', { error: 'Unauthorized' }, SIGNED_OUT_NOTICE],
    ['another error', { error: 'Nope' }, ACTION_REFUSAL_LINES.failed],
  ])('shows every card the refusal when %s refuses the batch', async (_label, made, line) => {
    confirmAllMock.mockResolvedValue(made as never)
    const { append } = renderCards([deleteCard(1), deleteCard(2)])
    await userEvent.click(confirmAllButton())
    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(2)
    for (const alert of alerts) expect(alert).toHaveTextContent(line)
    expect(append).not.toHaveBeenCalled()
    expect(screen.getByRole('status')).toHaveTextContent('Saved 0 of 2; 2 not saved.')
  })

  it('leaves every card open when the call throws a noticed error, toasting once', async () => {
    const thrown = new Error('Server Action unavailable.')
    confirmAllMock.mockRejectedValue(thrown)
    noticeActionErrorMock.mockReturnValue(true)
    const { append, onItemConfirmed } = renderCards([deleteCard(1), deleteCard(2)])
    await userEvent.click(confirmAllButton())
    expect(noticeActionErrorMock).toHaveBeenCalledExactlyOnceWith(thrown)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('Confirmed')).not.toBeInTheDocument()
    expect(append).not.toHaveBeenCalled()
    expect(onItemConfirmed).not.toHaveBeenCalled()
    expect(confirmAllButton()).toHaveTextContent('Confirm all (2)')
  })

  it('shows every card the failure line when the call throws anything else', async () => {
    confirmAllMock.mockRejectedValue(new Error('network'))
    noticeActionErrorMock.mockReturnValue(false)
    renderCards([deleteCard(1), deleteCard(2)])
    await userEvent.click(confirmAllButton())
    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(2)
    for (const alert of alerts) expect(alert).toHaveTextContent(ACTION_REFUSAL_LINES.failed)
  })

  it('takes no clicks on the batch or its cards while it runs', async () => {
    let finish: (made: { results: Array<{ done: true }> }) => void = () => undefined
    confirmAllMock.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    renderCards([deleteCard(1), deleteCard(2)])
    await userEvent.click(confirmAllButton())
    expect(confirmAllButton()).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Confirm: Delete book club 1' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Deny: Delete book club 2' })).toBeDisabled()
    await React.act(async () => finish({ results: [{ done: true }, { done: true }] }))
    expect(screen.getAllByText('Confirmed')).toHaveLength(2)
  })
})

// cybond-specs#60: one proposeChanges call draws a card per change; every card
// joins the message's batch, so "Confirm all" takes them a batch at a time.
describe('ActionCardBatch: the cards of one proposeChanges call', () => {
  const COUNT = MAX_BULK_ACTIONS + 5
  const CHANGES = {
    cards: Array.from({ length: COUNT }, (_, i) => deleteCard(i + 1)),
    notes: ['Choir warmup · 2031-05-11 18:00 is fixed; you can change it yourself.'],
    leftOut: { fixed: ['e40'], done: [], unknown: [], invalid: [] },
  }

  function renderChanges(): Rendered {
    const append = vi.fn()
    const onItemConfirmed = vi.fn()
    render(
      <ActionCardBatch append={append} onItemConfirmed={onItemConfirmed}>
        <ToolResultRenderer
          toolInvocation={{ toolCallId: 'c1', toolName: 'proposeChanges', result: CHANGES }}
          append={append}
          onItemConfirmed={onItemConfirmed}
        />
      </ActionCardBatch>,
    )
    return { append, onItemConfirmed }
  }

  it('draws every card and the note on what was left out', () => {
    renderChanges()
    for (let n = 1; n <= COUNT; n++) expect(screen.getByText(`Delete book club ${n}`)).toBeVisible()
    expect(screen.getByText(CHANGES.notes[0]!)).toBeVisible()
    expect(confirmAllButton()).toHaveTextContent(`Confirm all (${MAX_BULK_ACTIONS})`)
  })

  it('confirms a batch per press until none is left, each press one line', async () => {
    confirmAllMock.mockImplementation(async (sent) => ({
      results: (sent as unknown[]).map(() => ({ done: true })),
    }))
    const { append } = renderChanges()
    await userEvent.click(confirmAllButton())
    expect(confirmAllMock.mock.calls[0]![0]).toHaveLength(MAX_BULK_ACTIONS)
    await waitFor(() => expect(confirmAllButton()).toHaveTextContent('Confirm all (5)'))
    await userEvent.click(confirmAllButton())
    expect(confirmAllMock.mock.calls[1]![0]).toHaveLength(5)
    expect(screen.getAllByText('Confirmed')).toHaveLength(COUNT)
    expect(append).toHaveBeenCalledTimes(2)
    const sentIds = confirmAllMock.mock.calls.flatMap(([sent]) =>
      (sent as Array<{ entityId: string }>).map(({ entityId }) => entityId),
    )
    expect(new Set(sentIds).size).toBe(COUNT)
  })
})
