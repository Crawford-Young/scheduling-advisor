import * as React from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { confirmProposedActions, confirmProposedSeriesChanges } from '@/server/actions/chat-action'
import { noticeActionError } from '@/lib/action-error-notice'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'
import { ActionCardBatch } from './action-card-batch'
import { SeriesCardBatch } from './series-change-card'
import { ToolResultRenderer } from './tool-result-renderer'

// The cards of Cy's proposeSeriesChanges, driven through the real renderer; only
// the server action is stubbed.
vi.mock('@/server/actions/day-events', () => ({ getEventsForDay: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({ saveWalkCheckIn: vi.fn() }))
vi.mock('@/components/chat/event-proposal-card', () => ({ EventProposalCard: () => null }))
vi.mock('@/components/chat/habit-proposal-card', () => ({ HabitProposalCard: () => null }))
vi.mock('@/components/chat/measure-proposal-card', () => ({ MeasureProposalCard: () => null }))
vi.mock('@/components/cards/schedule-suggestion', () => ({ ScheduleSuggestion: () => null }))
vi.mock('@/server/actions/chat-action', () => ({
  confirmProposedAction: vi.fn(),
  confirmProposedActions: vi.fn(),
  confirmProposedSeriesChanges: vi.fn(),
}))
vi.mock('@/lib/action-error-notice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/action-error-notice')>()),
  noticeActionError: vi.fn(),
}))
const confirmMock = vi.mocked(confirmProposedSeriesChanges)
const noticeMock = vi.mocked(noticeActionError)

const VERSION = 'c'.repeat(64)
const UPCOMING = 'Applies to upcoming sessions.'
const LEFT_OUT = 'Chess: Nothing to change.'

function seriesCard(n: number, title: string): Record<string, unknown> {
  return {
    seriesId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    title,
    lines: ['Start: 07:00 → 06:30', 'Days: Mon → Mon, Wed'],
    notes: [UPCOMING],
    changes: { startMinutes: 390, weekdays: [1, 3] },
    version: VERSION,
  }
}
const KITES = seriesCard(1, 'Kite practice')
const CHOIR = seriesCard(2, 'Choir')
const KITES_SENT = {
  seriesId: KITES.seriesId,
  version: VERSION,
  changes: { startMinutes: 390, weekdays: [1, 3] },
}
const KITES_LINE = 'Change series Kite practice · Start: 07:00 → 06:30 · Days: Mon → Mon, Wed'
const CHOIR_LINE = 'Change series Choir · Start: 07:00 → 06:30 · Days: Mon → Mon, Wed'
const session = (n: number, title: string): object => ({
  id: `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  title,
  date: '2031-06-04',
  startAt: null,
})
const editedPlans = (...sessions: readonly object[]): never =>
  ({ results: [{ refused: 'edited_plans', sessions }] }) as never

interface Rendered {
  readonly append: ReturnType<typeof vi.fn>
  readonly onItemConfirmed: ReturnType<typeof vi.fn>
  readonly container: HTMLElement
}

function renderCards(cards: readonly object[], beside: React.ReactNode = null): Rendered {
  const append = vi.fn()
  const onItemConfirmed = vi.fn()
  const { container } = render(
    <SeriesCardBatch append={append} onItemConfirmed={onItemConfirmed}>
      {beside}
      <ToolResultRenderer
        toolInvocation={{
          toolCallId: 'c1',
          toolName: 'proposeSeriesChanges',
          result: { cards, notes: [LEFT_OUT], leftOut: {}, zones: {} },
        }}
        append={append}
        onItemConfirmed={onItemConfirmed}
      />
    </SeriesCardBatch>,
  )
  return { append, onItemConfirmed, container }
}

const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name })
const press = (name: string | RegExp): Promise<void> => userEvent.click(button(name))
const cardOf = (title: string): HTMLElement =>
  screen.getByText(title).closest('[class*="shadow-sm"]') as HTMLElement

beforeEach(() => {
  confirmMock.mockReset()
  noticeMock.mockReset()
})

describe('a series card', () => {
  it('shows the series, a line per field, its notes and what was left out', async () => {
    const { container } = renderCards([KITES])
    for (const text of ['Kite practice', ...(KITES.lines as string[]), UPCOMING, LEFT_OUT]) {
      expect(screen.getByText(text)).toBeVisible()
    }
    expect(screen.queryByRole('button', { name: /^Confirm all/ })).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('draws nothing for a refusal', () => {
    const { container } = render(
      <ToolResultRenderer
        toolInvocation={{
          toolCallId: 'c1',
          toolName: 'proposeSeriesChanges',
          result: { error: 'No card drawn.' },
        }}
      />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('sends exactly the series, version and changes, says so, and records it once', async () => {
    let answer!: (value: never) => void
    confirmMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { append, onItemConfirmed } = renderCards([KITES])
    await press('Confirm: Kite practice')
    expect(screen.getByText('Saving…')).toBeVisible()
    expect(button('Confirm: Kite practice')).toBeDisabled()
    expect(append).not.toHaveBeenCalled()
    await React.act(async () => answer({ results: [{ done: true }] } as never))
    expect(confirmMock.mock.calls).toEqual([[[KITES_SENT]]])
    expect(screen.getByText('Confirmed')).toBeVisible()
    expect(screen.queryByText('Saving…')).not.toBeInTheDocument()
    expect(screen.getByText('Confirmed').parentElement).toHaveFocus()
    expect(append.mock.calls).toEqual([[{ role: 'user', content: `[CONFIRMED] ${KITES_LINE}` }]])
    expect(onItemConfirmed).toHaveBeenCalledExactlyOnceWith('Change series Kite practice', 'event')
  })

  it('declines with a reason, writing nothing', async () => {
    const { append } = renderCards([KITES])
    await press('Deny: Kite practice')
    await userEvent.type(screen.getByRole('textbox', { name: /Why not/ }), 'Too early')
    await press('Send')
    expect(screen.getByText('Declined')).toBeVisible()
    expect(append.mock.calls).toEqual([
      [{ role: 'user', content: `[DENY] ${KITES_LINE} reason: Too early`, reason: 'Too early' }],
    ])
    expect(confirmMock).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', "That series isn't on your calendar any more. Ask Cy again."],
    ['merged', 'That series was merged into another one. Ask Cy again.'],
    ['fixed', "That series is fixed, so Cy can't change it. You can on the Events page."],
    ['changed', 'This series changed since. Ask Cy again.'],
    ['invalid', "This change can't be made as Cy wrote it. Ask Cy again."],
    ['failed', "Couldn't make the change. Try again."],
    ['unheard of', "Couldn't make the change. Try again."],
  ])('says in plain words why nothing changed: %s', async (refused, line) => {
    confirmMock.mockResolvedValue({ results: [{ refused }] } as never)
    const { append, onItemConfirmed } = renderCards([KITES])
    await press('Confirm: Kite practice')
    expect(screen.getByRole('alert')).toHaveTextContent(line)
    expect(button('Confirm: Kite practice')).toBeEnabled()
    expect(append).not.toHaveBeenCalled()
    expect(onItemConfirmed).not.toHaveBeenCalled()
  })

  it('shows the sentence naming a fixed session in the way', async () => {
    const message = 'Swim meet on Jun 4 is fixed.'
    confirmMock.mockResolvedValue({ results: [{ refused: 'blocked', message }] })
    renderCards([KITES])
    await press('Confirm: Kite practice')
    expect(screen.getByRole('alert')).toHaveTextContent(message)
  })

  it.each([
    ['a refusal of the whole list', { refused: 'failed' }, "Couldn't make the change. Try again."],
    ['a list with no answer', { results: [] }, "Couldn't make the change. Try again."],
    ['no session', { error: 'Unauthorized' }, SIGNED_OUT_NOTICE],
  ])('stays open after %s', async (_name, answer, line) => {
    confirmMock.mockResolvedValue(answer as never)
    renderCards([KITES])
    await press('Confirm: Kite practice')
    expect(screen.getByRole('alert')).toHaveTextContent(line)
    expect(button('Confirm: Kite practice')).toBeEnabled()
  })

  it('leaves an ended session or an older build to the notice, and gives focus back', async () => {
    noticeMock.mockReturnValue(true)
    confirmMock.mockRejectedValue(new Error('Unauthorized'))
    renderCards([KITES])
    await press('Confirm: Kite practice')
    expect(noticeMock).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(button('Confirm: Kite practice')).toBeEnabled()
    expect(button('Confirm: Kite practice')).toHaveFocus()
  })

  it('says a request that threw failed', async () => {
    noticeMock.mockReturnValue(false)
    confirmMock.mockRejectedValue(new Error('offline'))
    renderCards([KITES])
    await press('Confirm: Kite practice')
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't make the change. Try again.")
  })
})

describe('a series card that would lose edited plans', () => {
  const LOST = 'This change would lose the edited plan on these 2 sessions. Nothing was saved.'

  it('lists the sessions, and "Save anyway" agrees to exactly those', async () => {
    const first = session(1, 'Hill kites')
    const second = session(2, 'Wind kites')
    const third = session(3, 'Night kites')
    confirmMock.mockResolvedValueOnce(editedPlans(first, second))
    const { append, container } = renderCards([KITES])
    await press('Confirm: Kite practice')
    expect(screen.getByRole('alert')).toHaveTextContent(LOST)
    expect(screen.getByText('Hill kites, Wed, Jun 4')).toBeVisible()
    expect(screen.getByText('Wind kites, Wed, Jun 4')).toBeVisible()
    expect(append).not.toHaveBeenCalled()
    expect(await axe(container)).toHaveNoViolations()

    // Another session was edited meanwhile: asked again, about the new list.
    confirmMock.mockResolvedValueOnce(editedPlans(third))
    await press('Save anyway: Kite practice')
    const agreed = [first, second].map((asked) => (asked as { id: string }).id)
    expect(confirmMock).toHaveBeenLastCalledWith([{ ...KITES_SENT, replaceEditedPlans: agreed }])
    expect(screen.queryByText('Hill kites, Wed, Jun 4')).not.toBeInTheDocument()
    expect(screen.getByText('Night kites, Wed, Jun 4')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This change would lose the edited plan on this session. Nothing was saved.',
    )
    // Focus reads the new question; an Enter in haste must not agree to it.
    expect(screen.getByRole('alert')).toHaveFocus()

    confirmMock.mockResolvedValueOnce({ results: [{ done: true }] })
    await press('Save anyway: Kite practice')
    const { id } = third as { id: string }
    expect(confirmMock).toHaveBeenLastCalledWith([{ ...KITES_SENT, replaceEditedPlans: [id] }])
    expect(screen.getByText('Confirmed')).toBeVisible()
    expect(append).toHaveBeenCalledOnce()
  })
})

describe('"Confirm all" for the series cards of one answer', () => {
  it('sends one call, records the done ones in one line, and leaves a refused card open', async () => {
    const CHESS = seriesCard(3, 'Chess')
    confirmMock.mockResolvedValue({
      results: [{ done: true }, { refused: 'changed' }, { done: true }],
    })
    const { append, onItemConfirmed } = renderCards([KITES, CHESS, CHOIR])
    await press('Confirm all series (3)')
    expect(confirmMock).toHaveBeenCalledOnce()
    expect(confirmMock.mock.calls[0]![0]).toHaveLength(3)
    expect((confirmMock.mock.calls[0]![0] as object[])[0]).toEqual(KITES_SENT)
    expect(append.mock.calls).toEqual([
      [{ role: 'user', content: `[CONFIRMED] ${KITES_LINE}\n[CONFIRMED] ${CHOIR_LINE}` }],
    ])
    expect(onItemConfirmed).toHaveBeenCalledTimes(2)
    expect(within(cardOf('Chess')).getByRole('alert')).toHaveTextContent(/changed since/)
    expect(button('Confirm: Chess')).toBeEnabled()
    expect(screen.getByRole('status')).toHaveTextContent('Saved 2 of 3; 1 not saved.')
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^Confirm all/ })).not.toBeInTheDocument(),
    )
  })

  it.each([
    ['the whole list is refused', { refused: 'failed' }, /^Couldn't make the change/],
    ['the session ended', { error: 'Unauthorized' }, SIGNED_OUT_NOTICE],
  ])('every card says why when %s', async (_name, answer, line) => {
    confirmMock.mockResolvedValue(answer as never)
    const { append } = renderCards([KITES, CHOIR])
    await press(/^Confirm all/)
    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(2)
    alerts.forEach((alert) => expect(alert).toHaveTextContent(line))
    expect(append).not.toHaveBeenCalled()
  })

  it('takes no click on a card meanwhile, and says why', async () => {
    confirmMock.mockReturnValue(new Promise(() => {}))
    renderCards([KITES, CHOIR])
    await press(/^Confirm all/)
    expect(button('Confirm: Choir')).toBeDisabled()
    expect(within(cardOf('Choir')).getByText('Saving…')).toBeVisible()
  })

  it('never counts the event cards of the answer, nor they these', async () => {
    const event = (n: number): React.JSX.Element => (
      <ToolResultRenderer
        toolInvocation={{
          toolCallId: `e${n}`,
          toolName: 'proposeAction',
          result: { entityType: 'event', action: `Delete chess ${n}`, version: VERSION },
        }}
      />
    )
    confirmMock.mockResolvedValue({ results: [{ done: true }, { done: true }] })
    render(
      <ActionCardBatch>
        {event(1)}
        {event(2)}
        {event(3)}
      </ActionCardBatch>,
    )
    renderCards([KITES, CHOIR], <ActionCardBatch>{event(4)}</ActionCardBatch>)
    expect(button('Confirm all (3)')).toBeEnabled()
    await press('Confirm all series (2)')
    expect(confirmMock).toHaveBeenCalledOnce()
    expect(vi.mocked(confirmProposedActions)).not.toHaveBeenCalled()
  })

  it('holds the cards it does not send, and says "Saving…" on the ones it does alone', async () => {
    renderCards([KITES, CHOIR, seriesCard(3, 'Chess'), seriesCard(4, 'Darts')])
    await press('Deny: Darts')
    confirmMock.mockResolvedValueOnce(editedPlans(session(1, 'Hill kites')))
    await press('Confirm: Kite practice')
    confirmMock.mockReturnValue(new Promise(() => {}))
    await press('Confirm all series (2)')
    expect(button('Save anyway: Kite practice')).toBeDisabled()
    expect(button('Confirm: Darts')).toBeDisabled()
    for (const [title, saving] of [
      ['Kite practice', false],
      ['Darts', false],
      ['Choir', true],
      ['Chess', true],
    ] as const) {
      expect(within(cardOf(title)).queryAllByText('Saving…')).toHaveLength(saving ? 1 : 0)
    }
  })
})
