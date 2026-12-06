import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreeDayWeekView } from './three-day-week-view'

// The shim drives the library's own week nav bar by clicking its buttons, so
// these run against the real @crawfordyoung/ui WeekCalendarView, unmocked: a
// mock that guesses the library's markup hid a Today lookup that never matched.

function windowStart(): string | null {
  return screen
    .getByRole('region', { name: 'Week calendar' })
    .parentElement!.getAttribute('data-day-range-start')
}

function daysNavButton(name: string): HTMLElement {
  return within(screen.getByRole('navigation', { name: 'Days' })).getByRole('button', { name })
}

describe('ThreeDayWeekView with the real library', () => {
  beforeEach(() => {
    // Wednesday 9 December 2026, local noon.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 9, 12))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("Today crosses back to this week through the library's Today button", async () => {
    const onWeekChange = vi.fn()
    render(
      <ThreeDayWeekView events={[]} defaultWeekStart="2026-12-13" onWeekChange={onWeekChange} />,
    )

    await userEvent.click(daysNavButton('Today'))

    expect(onWeekChange).toHaveBeenCalledExactlyOnceWith('2026-12-06')
    expect(windowStart()).toBe('3')
    expect(screen.getByText('Dec 9 – 11')).toBeInTheDocument()
  })

  it("Previous 3 days crosses into last week through the library's Previous week", async () => {
    const onWeekChange = vi.fn()
    render(<ThreeDayWeekView events={[]} onWeekChange={onWeekChange} />)

    await userEvent.click(daysNavButton('Previous 3 days'))
    await userEvent.click(daysNavButton('Previous 3 days'))

    expect(onWeekChange).toHaveBeenCalledExactlyOnceWith('2026-11-29')
    expect(windowStart()).toBe('4')
    expect(screen.getByText('Dec 3 – 5')).toBeInTheDocument()
  })

  it("Next 3 days crosses into next week through the library's Next week", async () => {
    const onWeekChange = vi.fn()
    render(<ThreeDayWeekView events={[]} onWeekChange={onWeekChange} />)

    await userEvent.click(daysNavButton('Next 3 days'))
    await userEvent.click(daysNavButton('Next 3 days'))

    expect(onWeekChange).toHaveBeenCalledExactlyOnceWith('2026-12-13')
    expect(windowStart()).toBe('0')
    expect(screen.getByText('Dec 13 – 15')).toBeInTheDocument()
  })
})
