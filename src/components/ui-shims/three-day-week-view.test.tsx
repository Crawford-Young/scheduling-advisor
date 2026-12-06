import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WeekCalendarViewProps } from '@/lib/ui'
import { ThreeDayWeekView } from './three-day-week-view'

// The library's own nav bar: each button reports the Sunday its week change
// lands on, synchronously inside the click, as the real WeekCalendarView does.
// The markup mirrors @crawfordyoung/ui 0.43.0's CalendarNavBar (the region's
// first child): Previous and Next carry aria-labels around arrow glyphs, Today
// has only its text. three-day-week-view.library.test.tsx runs the real one.
const LIBRARY_WEEKS = {
  'Previous week': '2026-11-29',
  Today: '2026-12-06',
  'Next week': '2026-12-13',
} as const
const received: { props?: WeekCalendarViewProps } = {}

vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  WeekCalendarView: (props: WeekCalendarViewProps) => {
    received.props = props
    return (
      <div role="region" aria-label="Week calendar">
        <div>
          <div>
            <button
              type="button"
              aria-label="Previous week"
              onClick={() => props.onWeekChange?.(LIBRARY_WEEKS['Previous week'])}
            >
              ←
            </button>
            <button type="button" onClick={() => props.onWeekChange?.(LIBRARY_WEEKS.Today)}>
              Today
            </button>
          </div>
          <button
            type="button"
            aria-label="Next week"
            onClick={() => props.onWeekChange?.(LIBRARY_WEEKS['Next week'])}
          >
            →
          </button>
        </div>
      </div>
    )
  },
}))

function libraryButton(label: keyof typeof LIBRARY_WEEKS): HTMLElement {
  return within(screen.getByRole('region')).getByRole('button', { name: label })
}

function windowStart(): string | null {
  return screen.getByRole('region').parentElement!.getAttribute('data-day-range-start')
}

describe('ThreeDayWeekView', () => {
  beforeEach(() => {
    // Wednesday 9 December 2026, local noon.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 9, 12))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('renders the library once with every prop, starting the window on today', () => {
    render(<ThreeDayWeekView events={[]} hourStart={7} />)

    expect(received.props).toMatchObject({ events: [], hourStart: 7 })
    expect(windowStart()).toBe('3')
    expect(screen.getByText('Dec 9 – 11')).toBeInTheDocument()
  })

  it('puts a phone-only Days nav above the calendar', () => {
    render(<ThreeDayWeekView events={[]} />)

    const nav = screen.getByRole('navigation', { name: 'Days' })
    expect(nav).toHaveClass('md:hidden')
    expect(nav.nextElementSibling).toBe(screen.getByRole('region'))
  })

  it('starts on a linked ?week= day', () => {
    render(<ThreeDayWeekView events={[]} defaultWeekStart="2026-12-15" />)

    expect(windowStart()).toBe('2')
    expect(screen.getByText('Dec 15 – 17')).toBeInTheDocument()
  })

  it('steps three days inside the week without changing the week', async () => {
    const onWeekChange = vi.fn()
    render(<ThreeDayWeekView events={[]} onWeekChange={onWeekChange} />)

    await userEvent.click(screen.getByRole('button', { name: 'Previous 3 days' }))

    expect(windowStart()).toBe('0')
    expect(screen.getByText('Dec 6 – 8')).toBeInTheDocument()
    expect(onWeekChange).not.toHaveBeenCalled()
  })

  it("crosses into the next week through the library's own week navigation", async () => {
    const onWeekChange = vi.fn()
    render(<ThreeDayWeekView events={[]} onWeekChange={onWeekChange} />)

    await userEvent.click(screen.getByRole('button', { name: 'Next 3 days' }))
    expect(screen.getByText('Dec 10 – 12')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Next 3 days' }))

    expect(onWeekChange).toHaveBeenCalledExactlyOnceWith('2026-12-13')
    expect(windowStart()).toBe('0')
    expect(screen.getByText('Dec 13 – 15')).toBeInTheDocument()
  })

  it('crosses into the previous week onto its last window', async () => {
    const onWeekChange = vi.fn()
    render(<ThreeDayWeekView events={[]} onWeekChange={onWeekChange} />)

    await userEvent.click(screen.getByRole('button', { name: 'Previous 3 days' }))
    await userEvent.click(screen.getByRole('button', { name: 'Previous 3 days' }))

    expect(onWeekChange).toHaveBeenCalledExactlyOnceWith('2026-11-29')
    expect(windowStart()).toBe('4')
    expect(screen.getByText('Dec 3 – 5')).toBeInTheDocument()
  })

  it("resets the window when the library's own nav changes the week", async () => {
    render(<ThreeDayWeekView events={[]} />)

    await userEvent.click(libraryButton('Next week'))
    expect(windowStart()).toBe('0')

    await userEvent.click(libraryButton('Today'))
    expect(windowStart()).toBe('3')
  })

  it("jumps back to today's window, crossing weeks when needed", async () => {
    const onWeekChange = vi.fn()
    render(
      <ThreeDayWeekView events={[]} defaultWeekStart="2026-12-13" onWeekChange={onWeekChange} />,
    )
    const today = within(screen.getByRole('navigation')).getByRole('button', { name: 'Today' })

    await userEvent.click(today)
    expect(onWeekChange).toHaveBeenCalledExactlyOnceWith('2026-12-06')
    expect(windowStart()).toBe('3')
    expect(today).toBeDisabled()

    await userEvent.click(screen.getByRole('button', { name: 'Previous 3 days' }))
    expect(today).toBeEnabled()
    await userEvent.click(today)

    expect(onWeekChange).toHaveBeenCalledTimes(1)
    expect(windowStart()).toBe('3')
  })

  it('keeps 44px touch targets on the Days nav', () => {
    render(<ThreeDayWeekView events={[]} />)

    for (const name of ['Previous 3 days', 'Next 3 days', 'Today']) {
      expect(within(screen.getByRole('navigation')).getByRole('button', { name })).toHaveClass(
        'h-11',
      )
    }
  })
})
