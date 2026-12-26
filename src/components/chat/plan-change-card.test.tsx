import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { PlanChangeCard } from './plan-change-card'
import type { PlanChangeProposal } from '@/lib/chat/plan-change'
import { saveWalkPlanChange } from '@/server/actions/session-walk'

// What this card shares with the check-in card (focus, the save's state, Deny)
// is held by check-in-proposal-card.test.tsx: both are one `WalkProposalCard`.

vi.mock('@/server/actions/session-walk', () => ({
  saveWalkCheckIn: vi.fn(),
  saveWalkPlanChange: vi.fn(),
}))

const saveMock = vi.mocked(saveWalkPlanChange)
const EVENT = '11111111-1111-4111-8111-111111111111'
const SWAP_ID = '22222222-2222-4222-8222-222222222222'
const ONLY_THIS_SESSION = 'This session only. Later sessions keep their plan.'

const PROPOSAL: PlanChangeProposal = {
  eventId: EVENT,
  title: 'Strength',
  startAt: '2026-12-26T09:00:00.000Z',
  planVersion: 'v1',
  afterVersion: 'v2',
  change: {
    changes: [
      { item: 'i1', action: 'swap', name: 'Swim', minutes: 15 },
      { item: 'i2', action: 'lower', sets: 2 },
      { item: 'i3', action: 'drop' },
    ],
    order: ['i2', 'i1'],
  },
  newIds: [SWAP_ID],
  lines: [
    { action: 'swap', name: 'Run', before: 'Run: 20 min', newName: 'Swim', after: 'Swim: 15 min' },
    { action: 'lower', name: 'Squat', before: 'Squat: 3 × 8', after: 'Squat: 2 × 8' },
    { action: 'drop', name: 'Plank', before: 'Plank: 2 × 30 s' },
  ],
  order: { before: ['Swim', 'Squat'], after: ['Squat', 'Swim'] },
}
const SUMMARY = 'Change the plan of Strength: Run to Swim, less Squat, drop Plank, new order'

const confirm = (): void =>
  void fireEvent.click(screen.getByRole('button', { name: `Confirm: ${SUMMARY}` }))

beforeEach(() => {
  saveMock.mockReset()
  saveMock.mockResolvedValue({ data: { success: true } })
})
afterEach(() => {
  document.documentElement.classList.remove('dark')
})

describe('PlanChangeCard', () => {
  it('shows each change before and after, and saves nothing by being shown', () => {
    render(<PlanChangeCard proposal={PROPOSAL} append={vi.fn()} />)
    expect(screen.getByText('Plan change for Strength')).toBeInTheDocument()
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(4)
    const shows = (index: number, ...texts: readonly string[]): void => {
      for (const text of texts) expect(within(rows[index]!).getByText(text)).toBeInTheDocument()
    }
    shows(0, 'Run', 'Swap', 'Run: 20 min', 'Swim: 15 min')
    shows(1, 'Squat', 'Less', 'Squat: 3 × 8', 'Squat: 2 × 8')
    shows(2, 'Plank', 'Drop', 'Plank: 2 × 30 s', 'Not in this session')
    shows(3, 'Order', 'New order', 'Swim, Squat', 'Squat, Swim')
    for (const row of rows) {
      expect(within(row).getByText('Before')).toBeInTheDocument()
      expect(within(row).getByText('After')).toBeInTheDocument()
    }
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('says it is for this session only, before and after it is saved', async () => {
    render(<PlanChangeCard proposal={PROPOSAL} />)
    expect(screen.getByText(ONLY_THIS_SESSION)).toBeInTheDocument()
    confirm()
    expect(await screen.findByText('Saved')).toBeInTheDocument()
    expect(screen.getByText(ONLY_THIS_SESSION)).toBeInTheDocument()
  })

  it('says a swap starts without cues, a picture or a weight, and only when there is a swap', () => {
    const note = 'A swapped exercise starts without cues, a picture or a weight.'
    const { unmount } = render(<PlanChangeCard proposal={PROPOSAL} />)
    expect(screen.getByText(note)).toBeInTheDocument()
    unmount()
    render(<PlanChangeCard proposal={{ ...PROPOSAL, lines: PROPOSAL.lines.slice(1) }} />)
    expect(screen.queryByText(note)).toBeNull()
  })

  it('has no row for the order when it stays, and names the route when there is a choice', () => {
    const proposal = { ...PROPOSAL, order: undefined, routeName: 'Short version' }
    render(<PlanChangeCard proposal={proposal} />)
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.queryByText('New order')).toBeNull()
    expect(screen.getByText('Short version')).toBeInTheDocument()
  })

  it('renders every field as text, never as markup', () => {
    const markup = '<img src=x onerror=alert(1)>'
    const { container } = render(
      <PlanChangeCard
        proposal={{
          ...PROPOSAL,
          title: markup,
          lines: [{ action: 'swap', name: markup, before: markup, newName: markup, after: markup }],
          order: { before: [markup], after: [markup] },
        }}
      />,
    )
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getAllByText(markup).length).toBeGreaterThan(0)
  })

  it('Confirm sends the change and never a plan, then tells Cy and links the session', async () => {
    const append = vi.fn()
    const onDecided = vi.fn()
    render(<PlanChangeCard proposal={PROPOSAL} append={append} onDecided={onDecided} />)
    confirm()
    expect(await screen.findByText('Saved')).toBeInTheDocument()
    expect(saveMock).toHaveBeenCalledExactlyOnceWith({
      eventId: EVENT,
      startAt: PROPOSAL.startAt,
      planVersion: 'v1',
      afterVersion: 'v2',
      change: PROPOSAL.change,
      newIds: [SWAP_ID],
    })
    expect(onDecided).toHaveBeenCalledExactlyOnceWith('confirmed')
    expect(append).toHaveBeenCalledExactlyOnceWith({
      role: 'user',
      content:
        '[CONFIRMED] Changed the plan of Strength: Run to Swim, less Squat, drop Plank, new order',
    })
    expect(screen.getByRole('link', { name: 'Open the session' })).toHaveAttribute(
      'href',
      `/sessions/${EVENT}`,
    )
  })

  it('says why a stale card is refused, with no Retry', async () => {
    saveMock.mockResolvedValue({ error: 'The plan has changed.', refused: 'changed' })
    render(<PlanChangeCard proposal={PROPOSAL} />)
    confirm()
    expect(await screen.findByRole('alert')).toHaveTextContent('The plan has changed.')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('has its own line for a save that failed, with Retry', async () => {
    saveMock.mockRejectedValueOnce(new Error('offline'))
    render(<PlanChangeCard proposal={PROPOSAL} />)
    confirm()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't save the change. Try again.",
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByText('Saved')).toBeInTheDocument())
  })

  it('Deny takes a reason to Cy and saves nothing', () => {
    const append = vi.fn()
    render(<PlanChangeCard proposal={PROPOSAL} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: `Deny: ${SUMMARY}` }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'I like the run' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(append).toHaveBeenCalledExactlyOnceWith({
      role: 'user',
      content: `[DENY] ${SUMMARY} reason: I like the run`,
      reason: 'I like the run',
    })
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('has no Confirm once the session is checked in', () => {
    render(<PlanChangeCard proposal={PROPOSAL} checkedIn />)
    expect(screen.queryByRole('button', { name: /^Confirm/ })).toBeNull()
  })

  it.each(['light', 'dark'])('has no axe violations in the %s theme', async (theme) => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    const { container } = render(<PlanChangeCard proposal={PROPOSAL} />)
    expect(await axe(container)).toHaveNoViolations()
    confirm()
    await screen.findByText('Saved')
    expect(await axe(container)).toHaveNoViolations()
  })
})
