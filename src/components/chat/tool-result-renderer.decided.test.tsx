import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { getEventsForDay, getEventsForWeek } from '@/server/actions/day-events'
import { ProposeEventResult, ProposeHabitResult } from './tool-result-renderer'

vi.mock('@/server/actions/day-events', () => ({
  getEventsForDay: vi.fn(),
  getEventsForWeek: vi.fn(),
}))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/chat-action', () => ({ confirmProposedAction: vi.fn() }))
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: vi.fn() }))
vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({ saveWalkCheckIn: vi.fn() }))

describe('a card restored as decided (no second proposal to the host)', () => {
  const event = { title: 'Dentist', date: '2027-01-05', start: '14:00', end: '15:00' }
  const createId = '22222222-2222-4222-8222-222222222222'
  it.each([
    { outcome: 'confirmed', badge: 'Added' },
    { outcome: 'denied', badge: 'Declined' },
  ] as const)('draws an event card as $badge without reading its day', ({ outcome, badge }) => {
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
    expect(screen.queryAllByTestId('day-block')).toEqual([])
    expect(getEventsForDay).not.toHaveBeenCalled()
    expect(screen.queryByRole('button')).toBeNull()
    expect(proposed).not.toHaveBeenCalled()
  })

  it('draws a habit card with its outcome without reading its week', () => {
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
    expect(getEventsForWeek).not.toHaveBeenCalled()
    expect(proposed).not.toHaveBeenCalled()
  })
})
