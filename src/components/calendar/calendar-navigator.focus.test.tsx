import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MonthCalendarView, WeekCalendarView } from '@/lib/ui'
import { gridStart, VIEW_DAYS, type CalendarView } from '@/lib/calendar-view'
import { CalendarNavigator, type CalendarNav } from './calendar-navigator'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
}))

// Wed 9 Dec 2026, local noon.
const TODAY = new Date(2026, 11, 9, 12)

const at = (day: number, hour: number): string => new Date(2026, 11, day, hour).toISOString()

const EVENTS = [
  { id: 'swim', title: 'Swim', start: at(9, 10), end: at(9, 11) },
  { id: 'fair', title: 'Fair', start: at(10, 0), end: at(11, 0), allDay: true },
  { id: 'dawn', title: 'Dawn walk', start: at(9, 3), end: at(9, 4) },
  // Two of one name on one day.
  { id: 'tea1', title: 'Tea', start: at(11, 9), end: at(11, 10) },
  { id: 'tea2', title: 'Tea', start: at(11, 15), end: at(11, 16) },
  // One more than a month day shows.
  { id: 'run', title: 'Run', start: at(11, 17), end: at(11, 18) },
  { id: 'swim2', title: 'Laps', start: at(11, 19), end: at(11, 20) },
]

// The wrappers the calendar page puts around the library's two views.
function renderGrid(nav: CalendarNav): React.JSX.Element {
  if (nav.view === 'month') {
    return (
      <div data-testid="month-calendar">
        <MonthCalendarView date={nav.anchor} events={EVENTS} onDayClick={nav.openDay} />
      </div>
    )
  }
  return (
    <div data-testid="week-calendar">
      <WeekCalendarView
        dayCount={VIEW_DAYS[nav.view]}
        date={gridStart(nav.view, nav.anchor)}
        weekAlign="date"
        hideNav
        events={EVENTS}
        hourStart={7}
        hourCount={15}
        sleepEnabled={false}
        fixedWindow
        onEventClick={() => {}}
        onEventEdit={() => {}}
        onEventDelete={() => {}}
      />
    </div>
  )
}

function show(view: CalendarView): void {
  render(
    <CalendarNavigator
      initialView={view}
      initialDate="2026-12-09"
      eventStarts={[]}
      onCreate={() => {}}
      showSleep={false}
      onShowSleepChange={() => {}}
      addMenu={null}
    >
      {renderGrid}
    </CalendarNavigator>,
  )
}

/** Presses a key where focus is; false when the app claimed it. */
function press(key: string): boolean {
  let unclaimed = true
  act(() => {
    unclaimed = fireEvent.keyDown(document.activeElement ?? document.body, { key })
  })
  return unclaimed
}

function focus(element: HTMLElement): HTMLElement {
  act(() => element.focus())
  return element
}

const button = (name: RegExp | string): HTMLElement => screen.getAllByRole('button', { name })[0]!
const title = (): HTMLElement => screen.getByRole('button', { name: /^Choose date/ })
const monthDay = (name: string): HTMLElement => screen.getByRole('button', { name })
const viewName = (): string =>
  screen.getByRole('button', { name: /^Calendar view/ }).getAttribute('aria-label')!

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(TODAY)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.localStorage.clear()
})

describe('CalendarNavigator — arrow keys on the calendar', () => {
  it.each([
    ['an event', 'week', /Swim/],
    ['an event action', 'week', 'Quick edit'],
    ['an all-day event', 'week', /Fair/],
    ['a month day', 'month', 'Wednesday, December 9'],
    ['a month pill', 'month', /Swim/],
  ] as const)('leaves Left and Right alone on %s', (_, view, name) => {
    show(view)
    const target = focus(button(name))
    const before = title().getAttribute('aria-label')

    expect(press('ArrowRight')).toBe(true)
    expect(press('ArrowLeft')).toBe(true)

    expect(title().getAttribute('aria-label')).toBe(before)
    expect(document.activeElement).toBe(target)
  })

  it.each(['ArrowRight', 'ArrowLeft'])('moves the range on %s from elsewhere', (key) => {
    show('week')
    focus(title())
    const before = title().getAttribute('aria-label')

    expect(press(key)).toBe(false)

    expect(title().getAttribute('aria-label')).not.toBe(before)
    expect(document.activeElement).toBe(title())
  })
})

describe('CalendarNavigator — focus after a letter key', () => {
  it('follows an event from view to view', () => {
    show('week')
    focus(button(/Swim/))

    press('m')
    expect(viewName()).toBe('Calendar view, Month')
    expect(document.activeElement).toBe(button(/Swim/))

    press('x')
    expect(viewName()).toBe('Calendar view, 3 days')
    expect(document.activeElement).toBe(button(/Swim/))
  })

  it('returns to the same action on an event', () => {
    show('week')
    focus(button('Quick edit'))
    const before = document.activeElement

    press('x')

    expect(document.activeElement?.getAttribute('aria-label')).toBe('Quick edit')
    expect(document.activeElement).toBe(before)
  })

  it('goes from an event action to the event where the view has no actions', () => {
    show('week')
    focus(button('Quick edit'))

    press('m')

    expect(document.activeElement?.closest('[role="gridcell"]')).not.toBeNull()
    expect(document.activeElement?.textContent).toMatch(/Dawn walk|Swim/)
  })

  it('follows an all-day event', () => {
    show('week')
    focus(button(/Fair/))

    press('m')
    expect(document.activeElement).toBe(button(/Fair/))

    press('w')
    expect(document.activeElement).toBe(button(/Fair/))
  })

  it('tells two events of one name apart by their time', () => {
    show('week')
    focus(screen.getAllByRole('button', { name: /^Tea/ })[1]!)

    press('x')
    press('w')

    expect(document.activeElement).toBe(screen.getAllByRole('button', { name: /^Tea/ })[1])
  })

  it('goes to the date title when two events of one name cannot be told apart', () => {
    show('week')
    focus(screen.getAllByRole('button', { name: /^Tea/ })[1]!)

    press('m')

    expect(document.activeElement).toBe(title())
  })

  it('follows a day between Month and Week', () => {
    show('month')
    focus(monthDay('Thursday, December 10'))

    press('w')
    expect(document.activeElement?.textContent).toMatch(/Thu.*10/)
    expect(document.activeElement?.getAttribute('aria-pressed')).toBe('false')

    press('m')
    expect(document.activeElement).toBe(monthDay('Thursday, December 10'))
  })

  it('keeps a month day that is still drawn after a step', () => {
    show('month')
    // December's grid runs into January, which the next month draws too.
    focus(monthDay('Friday, January 1'))

    press('j')

    expect(document.activeElement).toBe(monthDay('Friday, January 1'))
  })

  it('goes to the date title from "+N more" when its day is not shown', () => {
    show('month')
    focus(button(/more event/))

    press('w')
    expect(document.activeElement?.textContent).toMatch(/Fri.*11/)
  })

  it.each([
    ['an event that left the range', 'week', /Swim/, 'j'],
    ['a month pill that left the month', 'month', /Swim/, 'k'],
    ['a day that is not shown', 'month', 'Tuesday, December 1', 'w'],
    ['a month day that left the month', 'month', 'Tuesday, December 1', 'j'],
    ['a day header that left the range', 'week', /Wed/, 'j'],
    ['the button for events outside the shown hours', 'week', /outside hours/, 'j'],
  ] as const)('goes to the date title from %s', (_, view, name, key) => {
    show(view)
    focus(button(name))

    press(key)

    expect(document.activeElement).toBe(title())
  })

  it('leaves focus where it has moved since the key', () => {
    show('week')
    const chip = focus(button(/Swim/))

    act(() => {
      fireEvent.keyDown(chip, { key: 'j' })
      button('Previous week').focus()
    })

    expect(document.activeElement).toBe(button('Previous week'))
  })

  it('still steps on an arrow pressed on the window itself', () => {
    show('week')
    const before = title().getAttribute('aria-label')

    act(() => {
      fireEvent.keyDown(window, { key: 'ArrowRight' })
    })

    expect(title().getAttribute('aria-label')).not.toBe(before)
  })

  it('comes back to the event when the shortcut list closes', async () => {
    show('week')
    const chip = focus(button(/Swim/))

    press('?')
    const sheet = screen.getByRole('dialog', { name: 'Keyboard shortcuts' })
    expect(sheet.contains(document.activeElement)).toBe(true)
    press('Escape')
    // The dialog hands focus back a tick after it closes.
    await act(() => new Promise((resolve) => setTimeout(resolve)))

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(chip)
  })

  it('leaves focus on a control that stays', () => {
    show('week')
    const next = focus(button('Next week'))

    press('j')

    expect(document.activeElement).toBe(next)
  })

  it('leaves focus on the page body when it was there', () => {
    show('week')

    press('m')

    expect(document.activeElement).toBe(document.body)
  })

  it('keeps focus on Today when the range is already today', () => {
    show('day')
    focus(button(/Swim/))

    press('t')

    expect(document.activeElement).toBe(button(/Swim/))
  })
})
