import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { localDayRange } from '@/lib/chat/day-range'
import { DayProposalPreview, type DayEvent } from './day-proposal-preview'

// The preview no longer fetches: its parent (ProposeEventResult) looks the day
// up once and passes the events and the local day range down (cybond-specs#9).
const DATE = '2026-06-02'
const RANGE = localDayRange(DATE)
const proposal = { title: 'Standup', start: '09:00', end: '10:00' } as const
const HOUR_HEIGHT_PX = 28

function dayEvent(id: string, title: string, start: Date, end: Date): DayEvent {
  return {
    id,
    title,
    start: start.toISOString(),
    end: end.toISOString(),
    fixed: false,
    allDay: false,
  }
}

const meeting = dayEvent(
  'e1',
  'Existing meeting',
  new Date(2026, 5, 2, 8, 0),
  new Date(2026, 5, 2, 9),
)

const work: DayEvent = {
  ...dayEvent('e2', 'Work', new Date(2026, 5, 2, 10), new Date(2026, 5, 2, 12)),
  fixed: true,
}

function renderPreview(
  state: 'ghost' | 'confirmed' | 'removed' = 'ghost',
  events: readonly DayEvent[] = [meeting],
) {
  return render(
    <DayProposalPreview range={RANGE} events={events} proposal={proposal} state={state} />,
  )
}

function blockFor(title: string): HTMLElement {
  return screen.getByText(title).closest('[data-testid="day-block"]') as HTMLElement
}

describe('DayProposalPreview', () => {
  it('renders the passed events and the proposal as a ghost block', () => {
    renderPreview('ghost')
    expect(screen.getByText('Existing meeting')).toBeInTheDocument()
    expect(blockFor('Standup')).toHaveAttribute('data-variant', 'ghost')
  })

  it('clips an overnight event from the previous evening to the start of the day', () => {
    const overnight = dayEvent(
      'night',
      'Night shift',
      new Date(2026, 5, 1, 22, 0),
      new Date(2026, 5, 2, 2, 0),
    )
    renderPreview('ghost', [overnight])
    const block = blockFor('Night shift')
    expect(block.style.top).toBe('0px')
    expect(block.style.height).toBe(`${2 * HOUR_HEIGHT_PX}px`)
  })

  it('clips an event running past midnight to the end of the day', () => {
    const late = dayEvent('late', 'Late', new Date(2026, 5, 2, 23, 0), new Date(2026, 5, 3, 1, 0))
    renderPreview('removed', [late])
    expect(blockFor('Late').style.height).toBe(`${HOUR_HEIGHT_PX}px`)
  })

  it('shows a recurrence badge for a recurring proposal', () => {
    render(
      <DayProposalPreview
        range={RANGE}
        events={[]}
        proposal={proposal}
        state="ghost"
        recurrence="weekly"
      />,
    )
    expect(screen.getByTestId('recurrence-badge')).toHaveTextContent('repeats weekly')
  })

  it('shows no recurrence badge for a single proposal', () => {
    renderPreview('ghost')
    expect(screen.queryByTestId('recurrence-badge')).not.toBeInTheDocument()
  })

  it('hides the recurrence badge once the proposal is removed', () => {
    render(
      <DayProposalPreview
        range={RANGE}
        events={[meeting]}
        proposal={proposal}
        state="removed"
        recurrence="weekly"
      />,
    )
    expect(screen.getByText('Existing meeting')).toBeInTheDocument()
    expect(screen.queryByTestId('recurrence-badge')).not.toBeInTheDocument()
  })

  it('renders the proposal as a confirmed block when state is confirmed', () => {
    renderPreview('confirmed', [])
    expect(blockFor('Standup')).toHaveAttribute('data-variant', 'confirmed')
  })

  it('hides the proposal but keeps existing events when state is removed', () => {
    renderPreview('removed')
    expect(screen.getByText('Existing meeting')).toBeInTheDocument()
    expect(screen.queryByText('Standup')).not.toBeInTheDocument()
  })

  // cybond-specs#9: the user's fixed events are marked in Cy's day preview the
  // same way as everywhere else outside the grid — the shared "Fixed" lock.
  it('marks a fixed event with the shared Fixed lock, once', () => {
    renderPreview('ghost', [meeting, work])

    const fixedBlock = blockFor('Work')
    expect(within(fixedBlock).getAllByRole('img', { name: 'Fixed' })).toHaveLength(1)
    // Announced once: the lock's name is the only "fixed" in the block's text.
    expect(fixedBlock.textContent).toBe('Work')
  })

  it('leaves non-fixed events and the proposal unmarked', () => {
    renderPreview('ghost')

    expect(screen.queryByRole('img', { name: 'Fixed' })).not.toBeInTheDocument()
  })

  // At narrow widths the title gives way (truncates) and the lock stays whole,
  // in a row that keeps the block's single line.
  it('keeps the lock whole and truncates the title in a narrow block', () => {
    renderPreview('ghost', [work])

    const lock = within(blockFor('Work')).getByRole('img', { name: 'Fixed' })
    const title = screen.getByText('Work')
    expect(lock).toHaveClass('shrink-0')
    expect(title).toHaveClass('min-w-0', 'truncate')
    expect(title.parentElement).toBe(lock.parentElement)
    expect(lock.parentElement).toHaveClass('flex', 'items-center')
  })

  it('renders nothing when there are no events and the proposal is removed', () => {
    const { container } = renderPreview('removed', [])
    expect(container).toBeEmptyDOMElement()
  })
})
