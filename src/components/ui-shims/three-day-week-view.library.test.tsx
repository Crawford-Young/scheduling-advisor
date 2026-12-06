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

function daysNavButton(name: string | RegExp): HTMLElement {
  return within(screen.getByRole('navigation', { name: 'Days' })).getByRole('button', { name })
}

/** Opens the date picker from the Days nav label and picks a day of the month it shows. */
async function pickDate(day: RegExp): Promise<void> {
  await userEvent.click(daysNavButton(/^Choose date/))
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: day }))
}

function expandedDays(): HTMLElement[] {
  return within(screen.getByRole('region', { name: 'Week calendar' })).queryAllByRole('button', {
    pressed: true,
  })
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

  it('names the window label as the date picker trigger, keeping the label live', () => {
    render(<ThreeDayWeekView events={[]} />)

    const trigger = daysNavButton('Choose date Dec 9 – 11')
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
    expect(screen.getByText('Dec 9 – 11')).toHaveAttribute('aria-live', 'polite')
  })

  it('opens the picker from the keyboard and closes it back onto the label', async () => {
    render(<ThreeDayWeekView events={[]} />)
    const trigger = daysNavButton(/^Choose date/)

    trigger.focus()
    await userEvent.keyboard('{Enter}')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('a picked date in the shown week moves only the window', async () => {
    const onWeekChange = vi.fn()
    render(<ThreeDayWeekView events={[]} onWeekChange={onWeekChange} />)

    await pickDate(/December 7th, 2026/)

    expect(onWeekChange).not.toHaveBeenCalled()
    expect(windowStart()).toBe('1')
    expect(screen.getByText('Dec 7 – 9')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('picking the selected first day again (which clears the picker) keeps the window', async () => {
    const onWeekChange = vi.fn()
    render(<ThreeDayWeekView events={[]} onWeekChange={onWeekChange} />)

    await pickDate(/December 9th, 2026/)

    expect(onWeekChange).not.toHaveBeenCalled()
    expect(windowStart()).toBe('3')
    expect(screen.getByText('Dec 9 – 11')).toBeInTheDocument()
  })

  it('a picked date in another week moves the library there once, with no day expanded', async () => {
    const onWeekChange = vi.fn()
    render(<ThreeDayWeekView events={[]} onWeekChange={onWeekChange} />)

    await pickDate(/December 22nd, 2026/)

    expect(onWeekChange).toHaveBeenCalledExactlyOnceWith('2026-12-20')
    expect(windowStart()).toBe('2')
    expect(screen.getByText('Dec 22 – 24')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Day', hidden: true })).toHaveValue('22')
    expect(expandedDays()).toEqual([])
  })

  it('a picked date in another year reaches its week and clamps a late weekday', async () => {
    const onWeekChange = vi.fn()
    render(
      <ThreeDayWeekView events={[]} defaultWeekStart="2027-03-07" onWeekChange={onWeekChange} />,
    )

    await pickDate(/December 31st, 2026/)

    expect(onWeekChange).toHaveBeenCalledExactlyOnceWith('2026-12-27')
    expect(windowStart()).toBe('4')
    expect(screen.getByText('Dec 31 – Jan 2')).toBeInTheDocument()
    expect(expandedDays()).toEqual([])
  })

  it('keeps a day expanded from its header when the picked date stays in the week', async () => {
    render(<ThreeDayWeekView events={[]} />)
    const region = screen.getByRole('region', { name: 'Week calendar' })
    await userEvent.click(within(region).getAllByRole('button', { pressed: false })[4]!)

    await pickDate(/December 6th, 2026/)

    expect(expandedDays()).toHaveLength(1)
    expect(windowStart()).toBe('0')
  })

  // The library fades outside days to 25% opacity, under AA contrast (axe).
  it("shows the picker's outside days in the muted text token, not faded", async () => {
    render(<ThreeDayWeekView events={[]} />)

    await userEvent.click(daysNavButton(/^Choose date/))

    const outside = within(screen.getByRole('dialog'))
      .getByRole('button', { name: /November 29th, 2026/ })
      .closest('td')!
    expect(outside).toHaveClass('text-muted-foreground')
    expect(outside).not.toHaveClass('opacity-25')
  })

  // Saturday 2 January 2027: the window is Thu 31 Dec - Sat 2 Jan and the
  // picker opens on January, so the selected first day is an outside day.
  it('keeps a selected outside day in the selected text colour, not the muted one', async () => {
    vi.setSystemTime(new Date(2027, 0, 2, 12))
    render(<ThreeDayWeekView events={[]} />)

    await userEvent.click(daysNavButton(/^Choose date/))

    const selected = within(screen.getByRole('dialog'))
      .getByRole('button', { name: /December 31st, 2026/ })
      .closest('td')!
    expect(selected).toHaveAttribute('data-outside', 'true')
    expect(selected).toHaveAttribute('aria-selected', 'true')
    expect(selected).toHaveClass('aria-selected:text-accent-foreground')
  })
})
