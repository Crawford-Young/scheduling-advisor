import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { ClockSettingProvider } from './clock-setting'
import { SchedulePanel } from './schedule-panel'
import type { ScheduleState } from './schedule-panel'

vi.mock('@/lib/ui', () => ({
  Button: (props: React.ComponentProps<'button'>) => (
    <button className={props.className} onClick={props.onClick}>
      {props.children}
    </button>
  ),
  WeekCalendarView: ({
    events,
    resyncToken,
    use24h,
    onDateChange,
  }: {
    events: unknown[]
    resyncToken?: number
    use24h?: boolean
    onDateChange?: (date: Date) => void
  }) => (
    <div
      data-testid="week-calendar"
      data-event-count={events.length}
      data-resync-token={resyncToken}
      data-use24h={use24h}
    >
      <button onClick={() => onDateChange?.(new Date(2026, 5, 17))}>go</button>
    </div>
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

  it('reports the day it opens on, each day it is taken to, and when it goes', () => {
    const onDayShown = vi.fn()
    const { rerender, unmount } = render(
      <SchedulePanel state={baseState} onDayShown={onDayShown} />,
    )
    expect(onDayShown).toHaveBeenLastCalledWith('2026-06-02')
    // A later week in the state does not move a calendar already drawn.
    rerender(
      <SchedulePanel state={{ ...baseState, weekStart: '2026-07-05' }} onDayShown={onDayShown} />,
    )
    expect(onDayShown).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'go' }))
    expect(onDayShown).toHaveBeenLastCalledWith('2026-06-17')
    unmount()
    expect(onDayShown).toHaveBeenLastCalledWith(undefined)
  })

  it('says nothing about its age until a read has failed', () => {
    render(<SchedulePanel state={baseState} />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('says it may be out of date and reads again on a press', async () => {
    const onRetry = vi.fn()
    const { container } = render(<SchedulePanel state={baseState} outOfDate onRetry={onRetry} />)
    expect(screen.getByRole('alert')).toHaveTextContent('May be out of date.')
    expect(screen.getByTestId('week-calendar')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(await axe(container)).toHaveNoViolations()
  })

  it("reports the viewer's today when the state names no week", () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 3, 21, 30))
    const onDayShown = vi.fn()
    render(<SchedulePanel state={{ visible: true, events: [] }} onDayShown={onDayShown} />)
    expect(onDayShown).toHaveBeenLastCalledWith('2026-12-03')
    vi.useRealTimers()
  })
})
