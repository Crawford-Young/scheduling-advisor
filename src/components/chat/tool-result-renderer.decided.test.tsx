import { render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { getEventsForDay } from '@/server/actions/day-events'
import { ProposeEventResult, ProposeHabitResult } from './tool-result-renderer'

vi.mock('@/server/actions/day-events', () => ({
  getEventsForDay: vi.fn(),
  getEventsForWeek: async () => [],
}))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/chat-action', () => ({ confirmProposedAction: vi.fn() }))
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: vi.fn() }))
vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({ saveWalkCheckIn: vi.fn() }))

const getEventsForDayMock = vi.mocked(getEventsForDay)

describe('a card restored as decided (no second proposal to the host)', () => {
  const event = { title: 'Dentist', date: '2027-01-05', start: '14:00', end: '15:00' }
  const createId = '22222222-2222-4222-8222-222222222222'
  // What the day holds once the card's own event is made.
  const made = {
    id: createId,
    title: 'Dentist',
    start: '2027-01-05T14:00:00.000Z',
    end: '2027-01-05T15:00:00.000Z',
    fixed: false,
    allDay: false,
  }

  it.each([
    { outcome: 'confirmed', badge: 'Added', blocks: ['confirmed'] },
    { outcome: 'denied', badge: 'Declined', blocks: ['solid'] },
  ] as const)('draws an event card as $badge', async ({ outcome, badge, blocks }) => {
    getEventsForDayMock.mockResolvedValue([made])
    const proposed = vi.fn()
    render(
      <ProposeEventResult
        toolCallId="call-1"
        createId={createId}
        result={event}
        outcome={outcome}
        onEventProposed={proposed}
        inlineDayPreview
      />,
    )
    expect(screen.getByText(badge)).toBeInTheDocument()
    await waitFor(() => expect(screen.getAllByTestId('day-block')).toHaveLength(1))
    expect(screen.getByTestId('day-block')).toHaveAttribute('data-variant', blocks[0])
    expect(screen.queryByRole('button')).toBeNull()
    expect(proposed).not.toHaveBeenCalled()
  })

  it('draws a habit card with its outcome', () => {
    const proposed = vi.fn()
    render(
      <ProposeHabitResult
        toolCallId="call-1"
        proposal={{
          title: 'Reading',
          date: '2027-01-04',
          weeklyTarget: 1,
          sessions: [{ day: 'Mon', date: '2027-01-04', start: '21:00', end: '21:20', minutes: 20 }],
        }}
        outcome="confirmed"
        onHabitProposed={proposed}
      />,
    )
    expect(screen.getByText('Added')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm: Reading' })).toBeNull()
    expect(proposed).not.toHaveBeenCalled()
  })
})
