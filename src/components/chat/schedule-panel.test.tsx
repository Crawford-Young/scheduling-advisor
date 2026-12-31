import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ClockSettingProvider } from './clock-setting'
import { SchedulePanel } from './schedule-panel'
import type { ScheduleState } from './schedule-panel'

vi.mock('@/lib/ui', () => ({
  WeekCalendarView: ({
    events,
    resyncToken,
    use24h,
  }: {
    events: unknown[]
    resyncToken?: number
    use24h?: boolean
  }) => (
    <div
      data-testid="week-calendar"
      data-event-count={events.length}
      data-resync-token={resyncToken}
      data-use24h={use24h}
    />
  ),
}))

const baseState: ScheduleState = {
  visible: true,
  weekStart: '2026-06-02',
  events: [],
}

describe('SchedulePanel', () => {
  it('renders WeekCalendarView when visible', () => {
    render(<SchedulePanel state={baseState} />)
    expect(screen.getByTestId('week-calendar')).toBeInTheDocument()
  })

  it('fills the resizable panel width and height when visible', () => {
    render(<SchedulePanel state={baseState} />)
    const root = screen.getByTestId('week-calendar').parentElement?.parentElement
    expect(root).toHaveClass('h-full', 'w-full')
  })

  it.each([true, false])('draws the clock as the setting says (24-hour: %s)', (use24h) => {
    render(
      <ClockSettingProvider use24h={use24h}>
        <SchedulePanel state={baseState} />
      </ClockSettingProvider>,
    )
    expect(screen.getByTestId('week-calendar')).toHaveAttribute('data-use24h', String(use24h))
  })

  it('passes events to WeekCalendarView', () => {
    const events = [
      {
        id: '1',
        title: 'Event',
        start: '2026-06-02T09:00:00',
        end: '2026-06-02T10:00:00',
        color: 'blue' as const,
      },
    ]
    render(<SchedulePanel state={{ ...baseState, events }} />)
    expect(screen.getByTestId('week-calendar')).toHaveAttribute('data-event-count', '1')
  })

  it('threads resyncToken to WeekCalendarView so events re-seed on change', () => {
    render(<SchedulePanel state={baseState} resyncToken={7} />)
    expect(screen.getByTestId('week-calendar')).toHaveAttribute('data-resync-token', '7')
  })
})
