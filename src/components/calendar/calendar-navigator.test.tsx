import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FOCUS_BANDS } from '@/lib/ui'
import {
  CalendarNavigator,
  HOVER_CLOSE_DELAY_MS,
  HOVER_OPEN_DELAY_MS,
  type CalendarNav,
} from './calendar-navigator'
import { calendarViewStorageKey } from '@/lib/calendar-view'

const PHONE_KEY = calendarViewStorageKey(true)
const DESKTOP_KEY = calendarViewStorageKey(false)
/** The one key every width shared before cybond-specs#18's per-width ruling. */
const RETIRED_SHARED_KEY = 'cybond:calendar-view'

const replaceMock = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: replaceMock, refresh: vi.fn(), push: vi.fn() }),
}))

// Wed 9 Dec 2026, local noon.
const TODAY = new Date(2026, 11, 9, 12)

let lastNav: CalendarNav | null = null

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

// A render prop, not a component: it records the nav the navigator handed it.
function renderGrid(nav: CalendarNav): React.JSX.Element {
  lastNav = nav
  return (
    <div
      data-testid="grid"
      data-view={nav.view}
      data-anchor={localDayKey(nav.anchor)}
      data-picked={nav.picked === null ? 'none' : localDayKey(nav.picked)}
      data-expanded={nav.expandedDate ?? 'none'}
    />
  )
}

interface Options {
  readonly view?: 'day' | '3day' | 'week' | 'month'
  readonly date?: string
  readonly eventStarts?: readonly string[]
  readonly onCreate?: () => void
  readonly showSleep?: boolean
  readonly onShowSleepChange?: (show: boolean) => void
  readonly grid?: (nav: CalendarNav) => React.JSX.Element
}

// One bordered control: square inner corners, each border shared with the next.
const JOINED = [
  'gap-0',
  '[&>button]:relative',
  '[&>button]:border',
  '[&>button]:border-input',
  '[&>button]:rounded-none',
  '[&>button:first-child]:rounded-l',
  '[&>button:last-child]:rounded-r',
  '[&>button:not(:first-child)]:border-l-0',
  '[&>button:focus-visible]:z-10',
  '[@media(hover:hover)]:[&>button:hover]:bg-secondary',
  '[@media(hover:hover)]:[&>button:hover]:text-foreground',
]
const MARKED = [
  'border-input',
  'bg-secondary',
  'text-foreground',
  'after:absolute',
  'after:inset-x-2',
  'after:bottom-0',
  'after:border-b-2',
  'after:border-accent-text',
].map((utility) => `[&>button:is([aria-checked=true],[aria-pressed=true])]:${utility}`)

const ADD_MENU = (
  <button type="button" className="h-11 w-11">
    add-menu
  </button>
)

function navigatorElement(options: Options): React.JSX.Element {
  return (
    <CalendarNavigator
      initialView={options.view}
      initialDate={options.date}
      eventStarts={options.eventStarts ?? []}
      onCreate={options.onCreate ?? vi.fn()}
      showSleep={options.showSleep ?? false}
      onShowSleepChange={options.onShowSleepChange ?? vi.fn()}
      addMenu={ADD_MENU}
    >
      {options.grid ?? renderGrid}
    </CalendarNavigator>
  )
}

/** Renders, returning `visit`: the server page handing a new URL's view and date. */
function renderNavigator(options: Options = {}): (next: Options) => void {
  const { rerender } = render(navigatorElement(options))
  return (next) => rerender(navigatorElement(next))
}

function grid(): HTMLElement {
  return screen.getByTestId('grid')
}

function stubPhone(matches: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }) as unknown as MediaQueryList,
  )
}

function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(TODAY)
  replaceMock.mockClear()
  window.localStorage.clear()
  window.history.replaceState({}, '', '/calendar')
  lastNav = null
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('CalendarNavigator — first view and date', () => {
  it('opens on the URL view and date', () => {
    renderNavigator({ view: 'day', date: '2026-12-14' })
    expect(grid()).toHaveAttribute('data-view', 'day')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-14')
    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveTextContent(
      'Mon, Dec 14, 2026',
    )
  })

  it('opens on the view this device remembered when the URL names none', () => {
    stubPhone(false)
    window.localStorage.setItem(DESKTOP_KEY, 'month')
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', 'month')
  })

  it('opens a phone on the view it remembered at phone width', () => {
    stubPhone(true)
    window.localStorage.setItem(PHONE_KEY, 'day')
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', 'day')
  })

  it("never opens one width on the other width's remembered view", () => {
    stubPhone(false)
    window.localStorage.setItem(PHONE_KEY, 'day')
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', 'week')
  })

  it('opens a phone on its default when only the desktop remembered a view', () => {
    stubPhone(true)
    window.localStorage.setItem(DESKTOP_KEY, 'month')
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', '3day')
  })

  it('ignores the retired shared key: a desktop opens on Week', () => {
    stubPhone(false)
    window.localStorage.setItem(RETIRED_SHARED_KEY, 'day')
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', 'week')
  })

  it('removes the retired shared key on load, leaving the per-width keys alone', () => {
    stubPhone(false)
    window.localStorage.setItem(RETIRED_SHARED_KEY, 'day')
    window.localStorage.setItem(DESKTOP_KEY, 'month')
    window.localStorage.setItem(PHONE_KEY, 'day')
    renderNavigator()
    expect(window.localStorage.getItem(RETIRED_SHARED_KEY)).toBeNull()
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBe('month')
    expect(window.localStorage.getItem(PHONE_KEY)).toBe('day')
  })

  it('ignores a remembered value that names no view', () => {
    stubPhone(false)
    window.localStorage.setItem(DESKTOP_KEY, 'agenda')
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', 'week')
  })

  it("prefers the URL's view over the one this width remembered", () => {
    stubPhone(false)
    window.localStorage.setItem(DESKTOP_KEY, 'day')
    renderNavigator({ view: 'month' })
    expect(grid()).toHaveAttribute('data-view', 'month')
  })

  it('opens on Week on desktop, at today', () => {
    stubPhone(false)
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', 'week')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-9')
  })

  it('opens on 3 days on a phone: yesterday, today and tomorrow', () => {
    stubPhone(true)
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', '3day')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-9')
    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveTextContent(
      'Dec 8 – 10, 2026',
    )
  })

  it('opens a remembered 3 days with no date around today too', () => {
    window.localStorage.setItem(DESKTOP_KEY, '3day')
    stubPhone(false)
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', '3day')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-9')
  })

  // The 3-day date is the middle day: a link, bookmark or old ?view=3day URL.
  it("centres 3 days on the URL's date when it names one", () => {
    renderNavigator({ view: '3day', date: '2026-12-14' })
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-14')
    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveTextContent(
      'Dec 13 – 15, 2026',
    )
  })

  it('opens a date-only link on a phone around that date, and Day on that date', () => {
    stubPhone(true)
    renderNavigator({ date: '2026-12-14' })
    expect(grid()).toHaveAttribute('data-view', '3day')
    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveTextContent(
      'Dec 13 – 15, 2026',
    )
    press('d')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-14')
    expect(replaceMock).toHaveBeenLastCalledWith('?view=day&date=2026-12-14', { scroll: false })
  })

  it('opens a remembered retired 4-day view as 3 days, labelled so', () => {
    stubPhone(false)
    window.localStorage.setItem(DESKTOP_KEY, '4day')
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', '3day')
    expect(screen.getByRole('radio', { name: '3 days' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByRole('radio', { name: '4 days' })).not.toBeInTheDocument()
  })

  it('does not write the URL on mount', () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    expect(replaceMock).not.toHaveBeenCalled()
  })
})

describe('CalendarNavigator — blocked storage', () => {
  it('opens on the width default when reading the remembered view throws', () => {
    const getItem = vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    stubPhone(true)
    try {
      renderNavigator()
      expect(getItem).toHaveBeenCalledWith(PHONE_KEY)
      expect(grid()).toHaveAttribute('data-view', '3day')
    } finally {
      // happy-dom's Storage proxy: restoreAllMocks alone leaves the stub in place.
      getItem.mockRestore()
    }
  })

  it('still navigates when remembering the view throws', () => {
    const setItem = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError')
    })
    stubPhone(false)
    try {
      // A Week URL's date is its window's first day (#754): this one is anchored on 9 Dec.
      renderNavigator({ view: 'week', date: '2026-12-08' })
      press('d')
      // The write comes before the move, so a throw that escaped would leave Week showing.
      expect(setItem).toHaveBeenCalledWith(DESKTOP_KEY, 'day')
      expect(grid()).toHaveAttribute('data-view', 'day')
      expect(replaceMock).toHaveBeenLastCalledWith('?view=day&date=2026-12-09', { scroll: false })
    } finally {
      setItem.mockRestore()
    }
  })

  it('still opens when removing the retired shared key throws', () => {
    const removeItem = vi.spyOn(window.localStorage, 'removeItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    stubPhone(false)
    try {
      renderNavigator()
      expect(removeItem).toHaveBeenCalledWith(RETIRED_SHARED_KEY)
      expect(grid()).toHaveAttribute('data-view', 'week')
    } finally {
      removeItem.mockRestore()
    }
  })
})

// cybond-specs#25: the navigator passes the page's height down to the grid, so
// a grid that grows (Month) fills it; a grid that does not keeps its own height.
describe('CalendarNavigator — height', () => {
  it('grows into the page and hands the extra height to the grid column', () => {
    renderNavigator()
    const column = grid().parentElement!
    expect(column).toHaveClass('@container', 'flex', 'grow', 'flex-col')
    expect(column.parentElement).toHaveClass('flex', 'grow', 'flex-col')
    // cybond-specs#47: no sidebar month-calendar column any more; the grid takes its width.
    expect(column.parentElement).not.toHaveClass('xl:grid')
    expect(screen.queryByRole('complementary', { name: 'Mini calendar' })).not.toBeInTheDocument()
  })
})

describe('CalendarNavigator — header', () => {
  it('switches view from the switcher, remembers it and writes view and date to the URL', async () => {
    window.history.replaceState({}, '', '/calendar?q=gym&week=2026-12-06')
    stubPhone(false)
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-08' })
    const switcher = screen.getByRole('radiogroup', { name: 'Calendar view' })
    await user.click(within(switcher).getByRole('radio', { name: 'Month' }))
    expect(grid()).toHaveAttribute('data-view', 'month')
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBe('month')
    expect(window.localStorage.getItem(PHONE_KEY)).toBeNull()
    expect(replaceMock).toHaveBeenLastCalledWith('?q=gym&view=month&date=2026-12-09', {
      scroll: false,
    })
  })

  it("remembers a phone's pick for phone width only, leaving the desktop's alone", () => {
    stubPhone(true)
    window.localStorage.setItem(DESKTOP_KEY, 'week')
    renderNavigator()
    press('m')
    expect(grid()).toHaveAttribute('data-view', 'month')
    expect(window.localStorage.getItem(PHONE_KEY)).toBe('month')
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBe('week')
  })

  // Only a deliberate pick is remembered (owner ruling, #246): a window that
  // crossed the breakpoint keeps its view, and moving it there by a step,
  // Today, a swipe or a picked date must not store that view for the new width.
  it('remembers nothing for a step, Today, a swipe or a picked date', async () => {
    stubPhone(true)
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.click(screen.getByRole('button', { name: 'Next week' }))
    await user.click(screen.getByRole('button', { name: 'Today' }))
    press('j')
    press('t')
    act(() => lastNav!.goTo(new Date(2026, 11, 16)))
    await user.click(screen.getByRole('button', { name: /^Choose date/ }))
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /December 23/ }),
    )
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-23')
    expect(grid()).toHaveAttribute('data-view', 'week')
    expect(window.localStorage.getItem(PHONE_KEY)).toBeNull()
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBeNull()
  })

  // The width is read when the pick happens, not when the navigator mounted:
  // a window opened wide and since narrowed stores its pick for the phone.
  it('remembers a pick of the view already showing, for the width at the pick', () => {
    stubPhone(false)
    renderNavigator({ view: 'week', date: '2026-12-09' })
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBeNull()
    stubPhone(true)
    press('w')
    expect(grid()).toHaveAttribute('data-view', 'week')
    expect(window.localStorage.getItem(PHONE_KEY)).toBe('week')
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBeNull()
  })

  it('remembers a click on the switcher option already showing, and only then', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    stubPhone(false)
    renderNavigator({ view: 'day', date: '2026-12-09' })
    const group = screen.getByRole('radiogroup', { name: 'Calendar view' })
    await user.click(group)
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBeNull()
    const day = within(group).getByRole('radio', { name: 'Day' })
    expect(day).toHaveAttribute('aria-checked', 'true')
    await user.click(day)
    expect(grid()).toHaveAttribute('data-view', 'day')
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBe('day')
    await user.click(within(group).getByRole('radio', { name: 'Month' }))
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBe('month')
  })

  it('offers 44px view, step and Today controls', () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    for (const name of ['Previous week', 'Next week', 'Today']) {
      expect(screen.getByRole('button', { name })).toHaveClass('h-11')
    }
    for (const radio of screen.getAllByRole('radio')) expect(radio).toHaveClass('h-11')
  })

  it('steps by the view and names the step', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: '3day', date: '2026-12-09' })
    await user.click(screen.getByRole('button', { name: 'Next 3 days' }))
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-12')
    await user.click(screen.getByRole('button', { name: 'Previous 3 days' }))
    await user.click(screen.getByRole('button', { name: 'Previous 3 days' }))
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-6')
    expect(replaceMock).toHaveBeenLastCalledWith('?view=3day&date=2026-12-06', { scroll: false })
  })

  it('switches to 3 days from the switcher centred on the focus day, writing view=3day', async () => {
    stubPhone(false)
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-08' })
    await user.click(screen.getByRole('radio', { name: '3 days' }))
    expect(grid()).toHaveAttribute('data-view', '3day')
    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveTextContent(
      'Dec 8 – 10, 2026',
    )
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBe('3day')
    expect(replaceMock).toHaveBeenLastCalledWith('?view=3day&date=2026-12-09', { scroll: false })
  })

  // #803: the whole toolbar is one row from md (owner: save vertical space).
  it('puts the steps, title, switcher, sleeping-hours switch and Add in one unwrapped row, in that order', () => {
    stubPhone(false)
    renderNavigator({ view: 'week', date: '2026-12-09' })
    const switcher = screen.getByRole('radiogroup', { name: 'Calendar view' })
    const row = switcher.parentElement!
    const order = [
      screen.getByRole('button', { name: 'Previous week' }),
      screen.getByRole('button', { name: /^Choose date/ }),
      switcher,
      screen.getByRole('switch', { name: 'Show sleeping hours' }),
      screen.getByRole('button', { name: 'add-menu' }),
    ]
    for (const control of order) expect(row).toContainElement(control)
    for (const [i, control] of order.slice(1).entries()) {
      expect(order[i]!.compareDocumentPosition(control)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    }
    expect(row).toHaveClass('flex', 'items-center')
    expect(row).not.toHaveClass('flex-wrap')
  })

  it('joins Previous, Today and Next into one bordered group', () => {
    stubPhone(false)
    renderNavigator({ view: 'week', date: '2026-12-09' })
    const steps = screen.getByRole('button', { name: 'Today' }).parentElement!
    expect(steps.children).toHaveLength(3)
    expect(steps).toHaveClass(...JOINED, ...MARKED)
  })

  // The Add button is the header's one filled control: the view that is showing
  // takes a neutral fill and an accent bar instead of the library's accent fill.
  it('joins the view options into one bordered group and marks the checked one without a solid fill', () => {
    stubPhone(false)
    renderNavigator({ view: 'week', date: '2026-12-09' })
    expect(screen.getByRole('radiogroup', { name: 'Calendar view' })).toHaveClass(
      ...JOINED,
      ...MARKED,
    )
  })

  // #803, browser-measured: beside the switcher a long range wraps to two
  // lines, which fit the 44px title only at a tight line height (text-base's
  // own is 24px), and only in a flex slot (an inline box adds the strut's
  // descender, so the row grew to 46px).
  it('sets a two-line title tight, in a flex slot, so the row stays 44px', () => {
    stubPhone(false)
    renderNavigator({ view: '3day', date: '2026-12-31' })
    const title = screen.getByRole('button', { name: /^Choose date/ })
    expect(title).toHaveClass('h-11', 'text-base', 'leading-tight')
    expect(title.parentElement).toHaveClass('flex', 'min-w-0', 'flex-1')
  })

  it('shows the sleeping-hours switch on desktop, reflecting and reporting it', async () => {
    stubPhone(false)
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const onShowSleepChange = vi.fn()
    renderNavigator({ view: 'week', date: '2026-12-09', onShowSleepChange })
    const sleep = screen.getByRole('switch', { name: 'Show sleeping hours' })
    expect(sleep).toHaveAttribute('aria-checked', 'false')
    await user.click(sleep)
    expect(onShowSleepChange).toHaveBeenCalledWith(true)
  })

  // Under 53rem the label folds to a moon (the switch keeps its name) and the
  // switcher's options pad tighter, so a 1024px window keeps them in the row.
  it("folds the switch's label to a moon under a 53rem header, keeping its name", () => {
    stubPhone(false)
    renderNavigator({ view: 'week', date: '2026-12-09', showSleep: true })
    const sleep = screen.getByRole('switch', { name: 'Show sleeping hours' })
    expect(sleep).toHaveAttribute('aria-checked', 'true')
    const label = document.querySelector(`label[for="${sleep.id}"]`)!
    expect(within(label as HTMLElement).getByText('Show sleeping hours')).toHaveClass(
      '@max-[53rem]:sr-only',
    )
    const moon = label.querySelector('svg')
    expect(moon).toHaveAttribute('aria-hidden', 'true')
    expect(moon).toHaveClass('@min-[53rem]:hidden')
    const switcher = screen.getByRole('radiogroup', { name: 'Calendar view' })
    expect(switcher).toHaveClass('[&>button]:px-2', '@min-[53rem]:[&>button]:px-3')
  })

  // A header under 43rem (a tablet beside the expanded sidebar) has a phone's
  // room: the switcher and the switch fold into the phone's view menu, so the
  // header stays one row instead of giving the switcher a row of its own.
  it('folds the switcher and the switch into the view menu under a 43rem header', async () => {
    stubPhone(false)
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const onShowSleepChange = vi.fn()
    renderNavigator({ view: 'week', date: '2026-12-09', onShowSleepChange })
    const menuButton = screen.getByRole('button', { name: 'Calendar view, Week' })
    expect(menuButton).toHaveClass('h-11', 'w-11', '@min-[43rem]:hidden')
    expect(screen.getByRole('radiogroup', { name: 'Calendar view' })).toHaveClass(
      '@max-[43rem]:hidden',
    )
    const sleep = screen.getByRole('switch', { name: 'Show sleeping hours' })
    expect(sleep.parentElement).toHaveClass('@max-[43rem]:hidden')
    // The menu trigger sits where the switcher does, before Add.
    expect(
      menuButton.compareDocumentPosition(screen.getByRole('button', { name: 'add-menu' })),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING)

    await user.click(menuButton)
    const menu = await screen.findByRole('menu')
    await user.click(within(menu).getByRole('menuitemcheckbox', { name: 'Show sleeping hours' }))
    expect(onShowSleepChange).toHaveBeenCalledWith(true)
  })

  it('re-centres 3 days on today from Today and t', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: '3day', date: '2027-03-01' })
    await user.click(screen.getByRole('button', { name: 'Today' }))
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-9')
    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveTextContent(
      'Dec 8 – 10, 2026',
    )
    expect(replaceMock).toHaveBeenLastCalledWith('?view=3day&date=2026-12-09', { scroll: false })
    act(() => lastNav!.goTo(new Date(2027, 0, 20)))
    press('t')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-9')
  })

  it('centres 3 days on a day picked in the title date picker, and Day opens it', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: '3day', date: '2026-12-09' })
    await user.click(screen.getByRole('button', { name: /^Choose date/ }))
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    await user.click(within(picker).getByRole('button', { name: /December 24/ }))
    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveTextContent(
      'Dec 23 – 25, 2026',
    )
    press('d')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-24')
  })

  it('names the day and month steps', () => {
    renderNavigator({ view: 'day', date: '2026-12-09' })
    expect(screen.getByRole('button', { name: 'Next day' })).toBeInTheDocument()
    act(() => lastNav!.openDay(new Date(2026, 11, 1)))
    act(() => {
      fireEvent.click(screen.getByRole('radio', { name: 'Month' }))
    })
    // The month step is the header's own (the picker's, closed, has none).
    expect(screen.getAllByRole('button', { name: 'Previous month' })).toHaveLength(1)
  })

  it('returns to today', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'day', date: '2027-03-01' })
    await user.click(screen.getByRole('button', { name: 'Today' }))
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-9')
  })

  it('opens the month calendar from the title and jumps to the picked day', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.click(screen.getByRole('button', { name: /^Choose date/ }))
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    await user.click(within(picker).getByRole('button', { name: /December 24/ }))
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-24')
    expect(grid()).toHaveAttribute('data-view', 'week')
    expect(screen.queryByRole('dialog', { name: 'Choose date' })).not.toBeInTheDocument()
  })
})

// Owner ruling (cybond-specs#18): below md the header is ONE row: the steps
// and Today, the title, a view menu (which also holds the sleeping-hours
// switch) and the Add menu the page hands over.
describe('CalendarNavigator — phone header', () => {
  beforeEach(() => stubPhone(true))

  function viewMenuButton(): HTMLElement {
    return screen.getByRole('button', { name: /^Calendar view/ })
  }

  it('puts the steps, Today, the title, the view menu and Add in one unwrapped row', () => {
    renderNavigator({ view: '3day', date: '2026-12-08' })
    const row = viewMenuButton().parentElement!
    for (const name of ['Previous 3 days', 'Today', 'Next 3 days', 'add-menu']) {
      expect(row).toContainElement(screen.getByRole('button', { name }))
    }
    expect(row).toContainElement(screen.getByRole('button', { name: /^Choose date/ }))
    expect(row).toHaveClass('flex', 'items-center')
    expect(row).not.toHaveClass('flex-wrap')
    expect(screen.queryByRole('radiogroup', { name: 'Calendar view' })).not.toBeInTheDocument()
    // The sleeping hours are the view menu's item only.
    expect(screen.queryByRole('switch', { name: 'Show sleeping hours' })).not.toBeInTheDocument()
    // Nothing in a phone's row hides by the header's width.
    expect(viewMenuButton()).not.toHaveClass('@min-[43rem]:hidden')
  })

  it('keeps every header control 44px tall, and the view menu 44px square', () => {
    renderNavigator({ view: '3day', date: '2026-12-08' })
    for (const name of ['Previous 3 days', 'Today', 'Next 3 days']) {
      expect(screen.getByRole('button', { name })).toHaveClass('h-11')
    }
    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveClass('h-11')
    expect(viewMenuButton()).toHaveClass('h-11', 'w-11')
  })

  it('joins Previous, Today and Next into one bordered group', () => {
    renderNavigator({ view: '3day', date: '2026-12-08' })
    expect(screen.getByRole('button', { name: 'Today' }).parentElement).toHaveClass(
      ...JOINED,
      ...MARKED,
    )
  })

  it('names the current view on the view menu button', () => {
    renderNavigator({ view: '3day', date: '2026-12-08' })
    expect(viewMenuButton()).toHaveAccessibleName('Calendar view, 3 days')
  })

  it('lists the four views with the current one checked, and switches from there', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: '3day', date: '2026-12-09' })
    await user.click(viewMenuButton())
    const menu = await screen.findByRole('menu')
    const views = within(menu).getAllByRole('menuitemradio')
    expect(views.map((item) => item.textContent)).toEqual(['Day', '3 days', 'Week', 'Month'])
    expect(within(menu).getByRole('menuitemradio', { name: '3 days' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    await user.click(within(menu).getByRole('menuitemradio', { name: 'Month' }))
    expect(grid()).toHaveAttribute('data-view', 'month')
    expect(window.localStorage.getItem(PHONE_KEY)).toBe('month')
    // Leaving 3 days keeps their middle day.
    expect(replaceMock).toHaveBeenLastCalledWith('?view=month&date=2026-12-09', { scroll: false })
    expect(viewMenuButton()).toHaveAccessibleName('Calendar view, Month')
  })

  it('enters 3 days from the menu centred on today', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'day', date: '2026-12-09' })
    await user.click(viewMenuButton())
    await user.click(await screen.findByRole('menuitemradio', { name: '3 days' }))
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-9')
    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveTextContent(
      'Dec 8 – 10, 2026',
    )
  })

  it('holds the sleeping-hours switch, reflecting and reporting it', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const onShowSleepChange = vi.fn()
    renderNavigator({ view: '3day', date: '2026-12-08', showSleep: true, onShowSleepChange })
    await user.click(viewMenuButton())
    const sleep = await screen.findByRole('menuitemcheckbox', { name: 'Show sleeping hours' })
    expect(sleep).toHaveAttribute('aria-checked', 'true')
    await user.click(sleep)
    expect(onShowSleepChange).toHaveBeenCalledWith(false)
  })

  it('sets the title in a flex slot, so no text line adds a baseline gap under its 44px', () => {
    renderNavigator({ view: '3day', date: '2026-12-08' })
    const title = screen.getByRole('button', { name: /^Choose date/ })
    expect(title.parentElement).toHaveClass('flex', 'min-w-0', 'flex-1')
  })

  it('leaves the rest of the page in the accessibility tree while the view menu is open', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: '3day', date: '2026-12-08' })
    await user.click(viewMenuButton())
    await screen.findByRole('menu')
    // A modal menu would aria-hide its siblings while they keep focusable buttons.
    expect(screen.getByRole('button', { name: 'Today' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'add-menu' })).toBeInTheDocument()
  })

  it('hands focus back to the view menu button after a keyboard pick', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: '3day', date: '2026-12-08' })
    viewMenuButton().focus()
    await user.keyboard('{Enter}')
    await screen.findByRole('menu')
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    expect(grid()).toHaveAttribute('data-view', 'week')
    await vi.waitFor(() => expect(viewMenuButton()).toHaveFocus())
  })

  it('keeps the shortcuts: a view key switches while the menu is closed', () => {
    renderNavigator({ view: '3day', date: '2026-12-08' })
    press('w')
    expect(grid()).toHaveAttribute('data-view', 'week')
    expect(viewMenuButton()).toHaveAccessibleName('Calendar view, Week')
  })
})

// #754: Week is a rolling window, yesterday to today + 5. Its anchor is the
// window's second day; its URL's date is the window's first (owner spec).
describe('CalendarNavigator — rolling week', () => {
  // Sat 12 Dec 2026: a Sunday-first week would have started on 6 Dec.
  const SATURDAY = new Date(2026, 11, 12, 12)

  function title(): HTMLElement {
    return screen.getByRole('button', { name: /^Choose date/ })
  }

  /** Opens the title's month calendar. */
  async function openPicker(
    user: ReturnType<typeof userEvent.setup> = userEvent.setup({
      advanceTimers: vi.advanceTimersByTime,
    }),
  ): Promise<HTMLElement> {
    if (screen.queryByRole('dialog', { name: 'Choose date' }) === null) {
      await user.click(title())
    }
    return screen.findByRole('dialog', { name: 'Choose date' })
  }

  /** The days the open month calendar highlights, by their day of the month. */
  function highlightedDays(): string[] {
    const picker = screen.getByRole('dialog', { name: 'Choose date' })
    return Array.from(picker.querySelectorAll('[data-in-range="true"]'), (el) =>
      (el.getAttribute('aria-label') ?? '').replace(/^\w+, \w+ (\d+), \d+$/, '$1'),
    )
  }

  beforeEach(() => {
    vi.setSystemTime(SATURDAY)
  })

  it('opens on yesterday to today + 5 on a Saturday, highlighting those days', async () => {
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', 'week')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-12')
    expect(title()).toHaveTextContent('Dec 11 – 17, 2026')
    await openPicker()
    expect(highlightedDays()).toEqual(['11', '12', '13', '14', '15', '16', '17'])
  })

  it('shifts the window 7 days with Next and Previous, and Today resets it', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week' })
    await user.click(screen.getByRole('button', { name: 'Next week' }))
    expect(title()).toHaveTextContent('Dec 18 – 24, 2026')
    expect(replaceMock).toHaveBeenLastCalledWith('?view=week&date=2026-12-18', { scroll: false })
    await user.click(screen.getByRole('button', { name: 'Previous week' }))
    await user.click(screen.getByRole('button', { name: 'Previous week' }))
    expect(title()).toHaveTextContent('Dec 4 – 10, 2026')
    await openPicker(user)
    expect(highlightedDays()).toEqual(['4', '5', '6', '7', '8', '9', '10'])
    expect(replaceMock).toHaveBeenLastCalledWith('?view=week&date=2026-12-04', { scroll: false })
    await user.click(screen.getByRole('button', { name: 'Today' }))
    expect(title()).toHaveTextContent('Dec 11 – 17, 2026')
    expect(replaceMock).toHaveBeenLastCalledWith('?view=week&date=2026-12-11', { scroll: false })
  })

  it('steps 7 days with j and k, and t resets the window to yesterday', () => {
    renderNavigator({ view: 'week', date: '2027-01-15' })
    press('j')
    expect(title()).toHaveTextContent('Jan 22 – 28, 2027')
    press('k')
    press('k')
    expect(title()).toHaveTextContent('Jan 8 – 14, 2027')
    press('t')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-12')
    expect(replaceMock).toHaveBeenLastCalledWith('?view=week&date=2026-12-11', { scroll: false })
  })

  it("makes a date-picker pick the window's second day, and marks it", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week' })
    const picker = await openPicker(user)
    await user.click(within(picker).getByRole('button', { name: /December 20/ }))
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-20')
    expect(grid()).toHaveAttribute('data-picked', '2026-12-20')
    expect(title()).toHaveTextContent('Dec 19 – 25, 2026')
    await openPicker(user)
    expect(highlightedDays()).toEqual(['19', '20', '21', '22', '23', '24', '25'])
    expect(replaceMock).toHaveBeenLastCalledWith('?view=week&date=2026-12-19', { scroll: false })
  })

  it('opens a Week URL on the window starting at its date, a Friday included', async () => {
    renderNavigator({ view: 'week', date: '2026-12-11' })
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-12')
    expect(title()).toHaveTextContent('Dec 11 – 17, 2026')
    await openPicker()
    expect(highlightedDays()).toEqual(['11', '12', '13', '14', '15', '16', '17'])
  })

  it('reopens the same window from the URL it wrote', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week' })
    await user.click(screen.getByRole('button', { name: 'Next week' }))
    const written = new URLSearchParams(replaceMock.mock.lastCall![0] as string)
    cleanup()
    renderNavigator({ view: 'week', date: written.get('date')! })
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-19')
    expect(title()).toHaveTextContent('Dec 18 – 24, 2026')
  })

  // A date-only link (search, a session breadcrumb) names the day to show.
  it('puts the date of a link that names no view second in a Week window', () => {
    stubPhone(false)
    renderNavigator({ date: '2026-12-20' })
    expect(grid()).toHaveAttribute('data-view', 'week')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-20')
    expect(title()).toHaveTextContent('Dec 19 – 25, 2026')
  })

  it("keeps the anchor across view switches, writing each view's own date", () => {
    renderNavigator({ view: 'week', date: '2026-12-11' })
    press('d')
    expect(replaceMock).toHaveBeenLastCalledWith('?view=day&date=2026-12-12', { scroll: false })
    press('w')
    expect(title()).toHaveTextContent('Dec 11 – 17, 2026')
    expect(replaceMock).toHaveBeenLastCalledWith('?view=week&date=2026-12-11', { scroll: false })
    press('x')
    expect(replaceMock).toHaveBeenLastCalledWith('?view=3day&date=2026-12-12', { scroll: false })
  })

  it('names both months, and both years, for a window across them', () => {
    renderNavigator({ view: 'week', date: '2026-11-30' })
    expect(title()).toHaveTextContent('Nov 30 – Dec 6, 2026')
    cleanup()
    renderNavigator({ view: 'week', date: '2026-12-27' })
    expect(title()).toHaveTextContent('Dec 27, 2026 – Jan 2, 2027')
  })

  describe('across a DST change (America/New_York)', () => {
    beforeEach(() => {
      vi.stubEnv('TZ', 'America/New_York')
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    // 8 Mar 2026 is 23 hours long and 1 Nov 2026 is 25: each window is still
    // seven local days, and stepping across the change lands on its local midnight.
    // The month calendar shows the anchor's month, so 31 Oct is not on it.
    it.each([
      ['2026-03-07', 'Mar 7 – 13, 2026', '7 8 9 10 11 12 13', '2026-03-14', 'Mar 14 – 20, 2026'],
      ['2026-10-31', 'Oct 31 – Nov 6, 2026', '1 2 3 4 5 6', '2026-11-07', 'Nov 7 – 13, 2026'],
    ])(
      'opens the window starting %s and steps it 7 days',
      async (date, shown, lit, next, nextShown) => {
        renderNavigator({ view: 'week', date })
        expect(title()).toHaveTextContent(shown)
        await openPicker()
        expect(highlightedDays()).toEqual(lit.split(' '))
        press('j')
        expect(title()).toHaveTextContent(nextShown)
        expect(replaceMock).toHaveBeenLastCalledWith(`?view=week&date=${next}`, { scroll: false })
        press('k')
        expect(title()).toHaveTextContent(shown)
        expect(replaceMock).toHaveBeenLastCalledWith(`?view=week&date=${date}`, { scroll: false })
      },
    )
  })
})

describe('CalendarNavigator — title month calendar', () => {
  it('jumps to the picked day and dots days with events', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({
      view: 'week',
      date: '2026-12-09',
      eventStarts: [new Date(2026, 11, 17, 9).toISOString()],
    })
    await user.click(screen.getByRole('button', { name: /^Choose date/ }))
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    expect(within(picker).getByRole('button', { name: /December 17/ })).toHaveAttribute(
      'data-marked',
      'true',
    )
    expect(within(picker).getByRole('button', { name: /December 16/ })).not.toHaveAttribute(
      'data-marked',
    )
    await user.click(within(picker).getByRole('button', { name: /December 17/ }))
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-17')
  })
})

// cybond-specs#27: a date-picker pick keeps the view, jumps there and marks the
// picked day for the grid; any other move clears the mark.
describe('CalendarNavigator — picked day', () => {
  async function pickInTitle(dayName: RegExp): Promise<void> {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    await user.click(screen.getByRole('button', { name: /^Choose date/ }))
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    await user.click(within(picker).getByRole('button', { name: dayName }))
  }

  it('marks no day on open', () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    expect(grid()).toHaveAttribute('data-picked', 'none')
    expect(lastNav!.picked).toBeNull()
  })

  it('marks a day picked in the title month calendar, inside the week already shown', async () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await pickInTitle(/December 11/)
    expect(grid()).toHaveAttribute('data-view', 'week')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-11')
    expect(grid()).toHaveAttribute('data-picked', '2026-12-11')
  })

  it('marks a day picked in the title date picker, keeping Month view', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'month', date: '2026-12-09' })
    await user.click(screen.getByRole('button', { name: /^Choose date/ }))
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    await user.click(within(picker).getByRole('button', { name: /December 24/ }))
    expect(grid()).toHaveAttribute('data-view', 'month')
    expect(grid()).toHaveAttribute('data-picked', '2026-12-24')
  })

  it('moves the mark to the next picked day', async () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await pickInTitle(/December 11/)
    await pickInTitle(/December 7/)
    expect(grid()).toHaveAttribute('data-picked', '2026-12-7')
  })

  it.each([
    ['Today', 'Today'],
    ['Next', 'Next week'],
    ['Previous', 'Previous week'],
  ])('clears the mark on %s', async (_label, name) => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await pickInTitle(/December 11/)
    await user.click(screen.getByRole('button', { name }))
    expect(grid()).toHaveAttribute('data-picked', 'none')
  })

  it('clears the mark on a view switch, even though the day stays in range', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await pickInTitle(/December 11/)
    await user.click(screen.getByRole('radio', { name: 'Day' }))
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-11')
    expect(grid()).toHaveAttribute('data-picked', 'none')
  })

  it.each(['j', 'k', 't', 'm'])('clears the mark on the %s shortcut', async (key) => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await pickInTitle(/December 11/)
    press(key)
    expect(grid()).toHaveAttribute('data-picked', 'none')
  })

  it('clears the mark on a library swipe (goTo) and on openDay', async () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await pickInTitle(/December 11/)
    act(() => lastNav!.goTo(new Date(2026, 11, 16)))
    expect(grid()).toHaveAttribute('data-picked', 'none')
    await pickInTitle(/December 11/)
    act(() => lastNav!.openDay(new Date(2026, 11, 11)))
    expect(grid()).toHaveAttribute('data-picked', 'none')
  })

  it('keeps the mark while a shortcut that does not navigate runs', async () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await pickInTitle(/December 11/)
    press('c')
    expect(grid()).toHaveAttribute('data-picked', '2026-12-11')
  })
})

describe('CalendarNavigator — grid callbacks', () => {
  it('goTo moves the anchor in the current view', () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    act(() => lastNav!.goTo(new Date(2026, 11, 16)))
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-16')
    expect(grid()).toHaveAttribute('data-view', 'week')
    // A Week URL stores the window's first day, the day before the anchor (#754).
    expect(replaceMock).toHaveBeenLastCalledWith('?view=week&date=2026-12-15', { scroll: false })
  })

  it('openDay moves focus to the title, since the Month day that held it is gone', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(
      <CalendarNavigator
        initialView="month"
        initialDate="2026-12-09"
        eventStarts={[]}
        onCreate={vi.fn()}
        showSleep={false}
        onShowSleepChange={vi.fn()}
        addMenu={ADD_MENU}
      >
        {(nav) =>
          nav.view === 'month' ? (
            <button type="button" onClick={() => nav.openDay(new Date(2026, 11, 3))}>
              December 3
            </button>
          ) : (
            <div data-testid="grid" />
          )
        }
      </CalendarNavigator>,
    )
    screen.getByRole('button', { name: 'December 3' }).focus()
    await user.keyboard('{Enter}')
    expect(screen.getByTestId('grid')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveFocus()
  })

  it('goTo leaves focus where it is', () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    const today = screen.getByRole('button', { name: 'Today' })
    today.focus()
    act(() => lastNav!.goTo(new Date(2026, 11, 16)))
    expect(today).toHaveFocus()
  })

  it('openDay switches to Day view on that day', () => {
    renderNavigator({ view: 'month', date: '2026-12-09' })
    act(() => lastNav!.openDay(new Date(2026, 11, 3)))
    expect(grid()).toHaveAttribute('data-view', 'day')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-3')
  })

  // Owner ruling (#246), "No, keep Month": drilling into a day from Month is
  // not a pick, so a calendar opened fresh afterwards is still on Month.
  it('openDay stores no view: a fresh calendar still opens on the remembered Month', () => {
    stubPhone(false)
    window.localStorage.setItem(DESKTOP_KEY, 'month')
    const { unmount } = render(
      <CalendarNavigator
        eventStarts={[]}
        onCreate={vi.fn()}
        showSleep={false}
        onShowSleepChange={vi.fn()}
        addMenu={ADD_MENU}
      >
        {renderGrid}
      </CalendarNavigator>,
    )
    expect(grid()).toHaveAttribute('data-view', 'month')
    act(() => lastNav!.openDay(new Date(2026, 11, 3)))
    expect(grid()).toHaveAttribute('data-view', 'day')
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBe('month')
    expect(window.localStorage.getItem(PHONE_KEY)).toBeNull()
    unmount()
    renderNavigator()
    expect(grid()).toHaveAttribute('data-view', 'month')
  })
})

describe('CalendarNavigator — keyboard shortcuts', () => {
  it('switches views with d, x, w and m', () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    for (const [key, view] of [
      ['d', 'day'],
      ['x', '3day'],
      ['m', 'month'],
      ['w', 'week'],
    ] as const) {
      press(key)
      expect(grid()).toHaveAttribute('data-view', view)
    }
  })

  describe('leaving the default 3 days, centred on today', () => {
    function title(): HTMLElement {
      return screen.getByRole('button', { name: /^Choose date/ })
    }

    it('d opens Day on today, not yesterday', () => {
      stubPhone(true)
      renderNavigator()
      press('d')
      expect(grid()).toHaveAttribute('data-anchor', '2026-12-9')
      expect(title()).toHaveTextContent('Wed, Dec 9, 2026')
      expect(replaceMock).toHaveBeenLastCalledWith('?view=day&date=2026-12-09', { scroll: false })
    })

    it('w on a Sunday opens the rolling week from yesterday, anchored on today', () => {
      vi.setSystemTime(new Date(2026, 11, 13, 12))
      stubPhone(true)
      renderNavigator()
      press('w')
      expect(grid()).toHaveAttribute('data-anchor', '2026-12-13')
      expect(title()).toHaveTextContent('Dec 12 – 18, 2026')
    })

    it('m on the 1st opens the month holding today, not last month', () => {
      vi.setSystemTime(new Date(2027, 0, 1, 12))
      stubPhone(true)
      renderNavigator()
      press('m')
      expect(title()).toHaveTextContent('January 2027')
    })

    it("the phone's view menu opens Day, Week and Month on today, and 3 days around it", async () => {
      vi.setSystemTime(new Date(2027, 0, 3, 12))
      stubPhone(true)
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      async function pickView(name: string): Promise<void> {
        await user.click(screen.getByRole('button', { name: /^Calendar view/ }))
        await user.click(await screen.findByRole('menuitemradio', { name }))
      }
      renderNavigator()
      expect(title()).toHaveTextContent('Jan 2 – 4, 2027')
      await pickView('Day')
      expect(title()).toHaveTextContent('Sun, Jan 3, 2027')
      await pickView('3 days')
      expect(title()).toHaveTextContent('Jan 2 – 4, 2027')
      await pickView('Week')
      expect(title()).toHaveTextContent('Jan 2 – 8, 2027')
      await pickView('3 days')
      expect(title()).toHaveTextContent('Jan 2 – 4, 2027')
      await pickView('Month')
      expect(title()).toHaveTextContent('January 2027')
    })

    it('opens Day on the middle day of 3 days moved away from today, and comes back', () => {
      renderNavigator({ view: '3day', date: '2026-12-20' })
      expect(title()).toHaveTextContent('Dec 19 – 21, 2026')
      press('d')
      expect(grid()).toHaveAttribute('data-anchor', '2026-12-20')
      press('x')
      expect(grid()).toHaveAttribute('data-anchor', '2026-12-20')
      expect(title()).toHaveTextContent('Dec 19 – 21, 2026')
    })

    it('keeps the date when 3 days show today first or last', () => {
      renderNavigator({ view: '3day', date: '2026-12-10' })
      press('d')
      expect(grid()).toHaveAttribute('data-anchor', '2026-12-10')
    })

    it('x on today, in any view, enters yesterday, today and tomorrow', () => {
      // Each URL holding today: a Week URL names its window's first day (#754).
      for (const [view, date] of [
        ['day', '2026-12-09'],
        ['week', '2026-12-08'],
        ['month', '2026-12-09'],
      ] as const) {
        const { unmount } = render(
          <CalendarNavigator
            initialView={view}
            initialDate={date}
            eventStarts={[]}
            onCreate={vi.fn()}
            showSleep={false}
            onShowSleepChange={vi.fn()}
            addMenu={ADD_MENU}
          >
            {renderGrid}
          </CalendarNavigator>,
        )
        press('x')
        expect(grid()).toHaveAttribute('data-anchor', '2026-12-9')
        expect(title()).toHaveTextContent('Dec 8 – 10, 2026')
        unmount()
      }
    })
  })

  it('steps with j, k and the arrows, and t returns to today', () => {
    renderNavigator({ view: 'day', date: '2026-12-20' })
    press('j')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-21')
    press('ArrowLeft')
    press('k')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-19')
    press('ArrowRight')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-20')
    const event = press('t')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-9')
    expect(event.defaultPrevented).toBe(true)
  })

  it('c starts a new event', () => {
    const onCreate = vi.fn()
    renderNavigator({ view: 'week', date: '2026-12-09', onCreate })
    press('c')
    expect(onCreate).toHaveBeenCalledOnce()
  })

  it('/ opens the global search the way Ctrl+K does', () => {
    const seen = vi.fn()
    const listener = (e: KeyboardEvent): void => {
      if (e.key === 'k' && e.ctrlKey) seen()
    }
    window.addEventListener('keydown', listener)
    renderNavigator({ view: 'week', date: '2026-12-09' })
    press('/')
    window.removeEventListener('keydown', listener)
    expect(seen).toHaveBeenCalledOnce()
  })

  it('? opens the shortcut sheet, which lists every key', async () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    press('?')
    const sheet = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })
    for (const label of ['Day view', '3-day view', 'Week view', 'Month view', 'Today']) {
      expect(within(sheet).getByText(label)).toBeInTheDocument()
    }
    expect(within(sheet).getByText('New event')).toBeInTheDocument()
    expect(within(sheet).getByText('Search')).toBeInTheDocument()
    // A shortcut does nothing while a dialog is open.
    press('m', {}, sheet)
    expect(grid()).toHaveAttribute('data-view', 'week')
  })

  it('ignores keys typed into a field, with a modifier, or already handled', () => {
    const onCreate = vi.fn()
    renderNavigator({ view: 'week', date: '2026-12-09', onCreate })
    const input = document.createElement('input')
    document.body.append(input)
    press('m', {}, input)
    press('m', { ctrlKey: true })
    press('m', { metaKey: true })
    press('m', { altKey: true })
    const handled = new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true })
    handled.preventDefault()
    act(() => {
      document.body.dispatchEvent(handled)
    })
    press('Enter')
    input.remove()
    expect(grid()).toHaveAttribute('data-view', 'week')
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('stops listening once unmounted', () => {
    const onCreate = vi.fn()
    const view = render(
      <CalendarNavigator
        eventStarts={[]}
        onCreate={onCreate}
        showSleep={false}
        onShowSleepChange={vi.fn()}
        addMenu={ADD_MENU}
      >
        {renderGrid}
      </CalendarNavigator>,
    )
    view.unmount()
    press('c')
    expect(onCreate).not.toHaveBeenCalled()
  })
})

// #762: Today widens today's column in Week and 3 days; Today again, or any
// other move, restores equal widths. Transient: never in the URL or storage.
describe('CalendarNavigator — Today widens today', () => {
  // Sat 12 Dec 2026: the rolling week is Fri 11 – Thu 17.
  const SATURDAY = new Date(2026, 11, 12, 12)

  function today(): HTMLElement {
    return screen.getByRole('button', { name: 'Today' })
  }

  /** Today, then proof that it widened today, so a later clear is a real change. */
  async function widen(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(today())
    expect(grid()).toHaveAttribute('data-expanded', '2026-12-12')
  }

  function setup(options: Options): ReturnType<typeof userEvent.setup> {
    vi.setSystemTime(SATURDAY)
    renderNavigator(options)
    return userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  }

  it.each(['week', '3day'] as const)(
    'widens today in %s, from another window too, and says so with aria-pressed',
    async (view) => {
      const user = setup({ view, date: '2027-02-10' })
      expect(today()).toHaveAttribute('aria-pressed', 'false')
      expect(grid()).toHaveAttribute('data-expanded', 'none')
      await user.click(today())
      expect(grid()).toHaveAttribute('data-anchor', '2026-12-12')
      expect(grid()).toHaveAttribute('data-expanded', '2026-12-12')
      expect(today()).toHaveAttribute('aria-pressed', 'true')
    },
  )

  it('restores equal widths on a second Today, keeping the window and the URL', async () => {
    const user = setup({ view: 'week' })
    await user.click(today())
    await user.click(today())
    expect(grid()).toHaveAttribute('data-expanded', 'none')
    expect(today()).toHaveAttribute('aria-pressed', 'false')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-12')
    expect(replaceMock).toHaveBeenLastCalledWith('?view=week&date=2026-12-11', { scroll: false })
  })

  it('toggles the same way from the t shortcut', () => {
    setup({ view: '3day', date: '2026-12-01' })
    press('t')
    expect(grid()).toHaveAttribute('data-expanded', '2026-12-12')
    press('t')
    expect(grid()).toHaveAttribute('data-expanded', 'none')
  })

  it('keeps the widening out of the URL and storage', async () => {
    const user = setup({ view: 'week' })
    await user.click(today())
    expect(replaceMock).toHaveBeenLastCalledWith('?view=week&date=2026-12-11', { scroll: false })
    expect(window.localStorage.length).toBe(0)
  })

  it.each(['day', 'month'] as const)(
    'leaves %s as it was: Today returns to today, widens nothing and is no toggle',
    async (view) => {
      const user = setup({ view, date: '2027-02-10' })
      expect(today()).not.toHaveAttribute('aria-pressed')
      await user.click(today())
      await user.click(today())
      expect(grid()).toHaveAttribute('data-anchor', '2026-12-12')
      expect(grid()).toHaveAttribute('data-expanded', 'none')
      expect(today()).not.toHaveAttribute('aria-pressed')
    },
  )

  it.each([
    ['Next', 'Next week'],
    ['Previous', 'Previous week'],
  ])('restores equal widths on %s', async (_label, name) => {
    const user = setup({ view: 'week' })
    await widen(user)
    await user.click(screen.getByRole('button', { name }))
    expect(grid()).toHaveAttribute('data-expanded', 'none')
    expect(today()).toHaveAttribute('aria-pressed', 'false')
  })

  it('restores equal widths on a picked date, even today itself', async () => {
    const user = setup({ view: 'week' })
    await widen(user)
    await user.click(screen.getByRole('button', { name: /^Choose date/ }))
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    await user.click(within(picker).getByRole('button', { name: /December 12/ }))
    expect(grid()).toHaveAttribute('data-expanded', 'none')
  })

  it.each(['j', 'k', 'x', 'd'])('restores equal widths on the %s shortcut', async (key) => {
    const user = setup({ view: 'week' })
    await widen(user)
    press(key)
    expect(grid()).toHaveAttribute('data-expanded', 'none')
  })

  it('restores equal widths on a library swipe (goTo) and on openDay', async () => {
    const user = setup({ view: '3day' })
    await widen(user)
    act(() => lastNav!.goTo(new Date(2026, 11, 15)))
    expect(grid()).toHaveAttribute('data-expanded', 'none')
    await widen(user)
    act(() => lastNav!.openDay(new Date(2026, 11, 12)))
    expect(grid()).toHaveAttribute('data-expanded', 'none')
  })

  // At 390 px the six other columns hold at the library's 40 px floor (about
  // 44 px unwidened), so a phone keeps Week and widens today there too.
  it('widens today in Week on a phone too, keeping the view', async () => {
    stubPhone(true)
    const user = setup({ view: 'week' })
    await user.click(today())
    expect(grid()).toHaveAttribute('data-view', 'week')
    expect(grid()).toHaveAttribute('data-expanded', '2026-12-12')
    expect(today()).toHaveAttribute('aria-pressed', 'true')
  })

  // #784: a pressed Today never outlives its day.
  describe('across midnight', () => {
    const ONE_MINUTE_MS = 60_000
    // Two minutes before Sunday 13 Dec 2026.
    const SATURDAY_LATE = new Date(2026, 11, 12, 23, 58)

    it('lets go of the old day at midnight, and the next Today widens the new one', () => {
      // fireEvent, not userEvent: Testing Library's async wrapper waits on a
      // real setTimeout, which these fake timers hold.
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      vi.setSystemTime(SATURDAY_LATE)
      renderNavigator({ view: 'week' })
      fireEvent.click(today())
      expect(grid()).toHaveAttribute('data-expanded', '2026-12-12')
      act(() => vi.advanceTimersByTime(ONE_MINUTE_MS))
      expect(today()).toHaveAttribute('aria-pressed', 'true')
      act(() => vi.advanceTimersByTime(ONE_MINUTE_MS))
      expect(grid()).toHaveAttribute('data-expanded', 'none')
      expect(today()).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(today())
      expect(grid()).toHaveAttribute('data-expanded', '2026-12-13')
      expect(today()).toHaveAttribute('aria-pressed', 'true')
    })

    // A sleeping laptop or a throttled tab can run the midnight reset late.
    it('widens the new day on a Today pressed after midnight before the reset ran', async () => {
      vi.setSystemTime(SATURDAY_LATE)
      renderNavigator({ view: '3day' })
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      await user.click(today())
      vi.setSystemTime(new Date(2026, 11, 13, 0, 1))
      await user.click(today())
      expect(grid()).toHaveAttribute('data-expanded', '2026-12-13')
      expect(today()).toHaveAttribute('aria-pressed', 'true')
    })

    // Today pressed in the last ms of Saturday, the effect running after midnight:
    // the key names Saturday, so the reset is due now, not a day on.
    function pressTodayAsMidnightPasses(): void {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      vi.setSystemTime(new Date(2026, 11, 12, 23, 59, 59, 999))
      renderNavigator({ view: 'week' })
      replaceMock.mockImplementationOnce(() => vi.setSystemTime(new Date(2026, 11, 13, 0, 0, 0, 1)))
      fireEvent.click(today())
    }

    it('clears a day already past when the reset is set, not a day later', () => {
      pressTodayAsMidnightPasses()
      expect(grid()).toHaveAttribute('data-expanded', '2026-12-12')
      act(() => vi.advanceTimersByTime(0))
      expect(grid()).toHaveAttribute('data-expanded', 'none')
    })

    it('reads not pressed while a past day is still the wide one, then widens today', () => {
      pressTodayAsMidnightPasses()
      expect(today()).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(today())
      expect(grid()).toHaveAttribute('data-expanded', '2026-12-13')
      expect(today()).toHaveAttribute('aria-pressed', 'true')
    })
  })

  // #784, #791: a library day-header click (its own `expandedDayIndex`, 3fr)
  // wins over `expandedDate` while it holds a column, so Today reads not
  // pressed then. The library reports that hold through `onExpandedDayChange`
  // (ui 0.50.0), the navigator's only channel: the stand-in draws no library
  // header markup, so nothing but the callback can tell the navigator. Like
  // the library it reports from an effect, only on a change, never on mount;
  // a new view (dayCount), range or `expandedDate` drops the hold and reports
  // null; and unmounting (a switch to Month) reports nothing.
  describe('under a library day-header click', () => {
    const HEADER_DAYS: readonly Date[] = [new Date(2026, 11, 12), new Date(2026, 11, 13)]

    interface DayHeadersProps {
      readonly nav: CalendarNav
    }

    function DayHeaders({ nav }: DayHeadersProps): React.JSX.Element {
      const [held, setHeld] = React.useState<number | null>(null)
      const propsKey = `${nav.view}|${localDayKey(nav.anchor)}|${nav.expandedDate ?? ''}`
      const [seenKey, setSeenKey] = React.useState(propsKey)
      if (seenKey !== propsKey) {
        setSeenKey(propsKey)
        setHeld(null)
      }
      const reported = React.useRef<number | null>(null)
      const { onExpandedDayChange } = nav
      React.useEffect(() => {
        if (held === reported.current) return
        reported.current = held
        onExpandedDayChange(held === null ? null : HEADER_DAYS[held]!)
      }, [held, onExpandedDayChange])
      return (
        <div>
          {['Sat 12', 'Sun 13'].map((label, i) => (
            <button
              key={label}
              type="button"
              aria-pressed={held === i}
              onClick={() => setHeld((prev) => (prev === i ? null : i))}
            >
              {label}
            </button>
          ))}
          {renderGrid(nav)}
        </div>
      )
    }

    // Like the library: Month draws no day headers.
    function withHeaders(nav: CalendarNav): React.JSX.Element {
      return nav.view === 'month' ? renderGrid(nav) : <DayHeaders nav={nav} />
    }

    function header(): HTMLElement {
      return screen.getByRole('button', { name: 'Sun 13' })
    }

    it('reads not pressed while a header click holds a column, and pressed once it lets go', async () => {
      const user = setup({ view: 'week', grid: withHeaders })
      await widen(user)
      await user.click(header())
      await waitFor(() => expect(today()).toHaveAttribute('aria-pressed', 'false'))
      expect(grid()).toHaveAttribute('data-expanded', '2026-12-12')
      await user.click(header())
      await waitFor(() => expect(today()).toHaveAttribute('aria-pressed', 'true'))
    })

    // The one press that leaves the hold: today already widened, same range,
    // so no prop of the grid changes and the library keeps the header held.
    it('keeps Today a widen, not a clear, while the header holds, so it shows once it lets go', async () => {
      const user = setup({ view: 'week', grid: withHeaders })
      await widen(user)
      await user.click(header())
      await waitFor(() => expect(today()).toHaveAttribute('aria-pressed', 'false'))
      await user.click(today())
      await user.click(today())
      expect(header()).toHaveAttribute('aria-pressed', 'true')
      expect(today()).toHaveAttribute('aria-pressed', 'false')
      expect(grid()).toHaveAttribute('data-expanded', '2026-12-12')
      await user.click(header())
      await waitFor(() => expect(today()).toHaveAttribute('aria-pressed', 'true'))
    })

    it('reads pressed again once the view drops the held header', async () => {
      const user = setup({ view: 'week', grid: withHeaders })
      await widen(user)
      await user.click(header())
      await waitFor(() => expect(today()).toHaveAttribute('aria-pressed', 'false'))
      // Month draws no day headers; Today there is no toggle. The library's
      // grid unmounts without reporting, so the navigator drops the hold
      // itself. Back in Week the widening is gone (a view switch clears it)
      // and nothing holds a column.
      press('m')
      press('w')
      await user.click(today())
      expect(today()).toHaveAttribute('aria-pressed', 'true')
    })

    it('reads pressed again once a change of view reports the hold gone', async () => {
      const user = setup({ view: 'week', grid: withHeaders })
      await user.click(header())
      await waitFor(() => expect(header()).toHaveAttribute('aria-pressed', 'true'))
      press('x')
      expect(header()).toHaveAttribute('aria-pressed', 'false')
      await user.click(today())
      expect(grid()).toHaveAttribute('data-expanded', '2026-12-12')
      expect(today()).toHaveAttribute('aria-pressed', 'true')
    })
  })
})

// cybond-specs#47: the header's date range IS the month calendar's trigger:
// a real button that opens on click, Enter or Space and, for a mouse, on hover
// after a short delay; month and year are selects inside it.
describe('CalendarNavigator — date range picker', () => {
  /** Real time past both hover delays, so a timer that was due has fired. */
  function pastHoverDelays(): Promise<void> {
    return new Promise((resolve) =>
      setTimeout(resolve, HOVER_OPEN_DELAY_MS + HOVER_CLOSE_DELAY_MS + 100),
    )
  }

  function trigger(): HTMLElement {
    return screen.getByRole('button', { name: /^Choose date/ })
  }

  it('has no sidebar month calendar: the picker is the only month calendar', () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    expect(screen.queryByRole('complementary', { name: 'Mini calendar' })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Choose date' })).not.toBeInTheDocument()
  })

  it('opens with month and year selects and the arrows, picking a day navigates', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.click(trigger())
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    expect(within(picker).getByRole('combobox', { name: 'Month' })).toBeInTheDocument()
    expect(within(picker).getByRole('combobox', { name: 'Year' })).toBeInTheDocument()
    expect(within(picker).getByRole('button', { name: 'Previous month' })).toBeInTheDocument()
    expect(within(picker).getByRole('button', { name: 'Next month' })).toBeInTheDocument()
    await user.click(within(picker).getByRole('button', { name: /December 20/ }))
    expect(replaceMock).toHaveBeenLastCalledWith('?view=week&date=2026-12-19', { scroll: false })
  })

  it.each(['{Enter}', ' '])(
    'opens from the keyboard (%j), Escape closes it and refocuses',
    async (key) => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      renderNavigator({ view: 'week', date: '2026-12-09' })
      trigger().focus()
      await user.keyboard(key)
      await screen.findByRole('dialog', { name: 'Choose date' })
      await user.keyboard('{Escape}')
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Choose date' })).not.toBeInTheDocument(),
      )
      expect(trigger()).toHaveFocus()
    },
  )

  // #871: the picker is the library's MiniMonth (touch size, select header), so
  // its controls carry the library's own focus bands, which forced colours keep.
  it("draws the library's FOCUS_BANDS on its days and month arrows", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.click(trigger())
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    for (const control of [
      within(picker).getByRole('button', { name: /December 9, 2026/ }),
      within(picker).getByRole('button', { name: 'Previous month' }),
      within(picker).getByRole('button', { name: 'Next month' }),
    ]) {
      expect(control).toHaveClass(...FOCUS_BANDS.split(' '))
    }
  })

  it('has 44px days, arrows and month and year selects', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.click(trigger())
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    expect(within(picker).getByRole('button', { name: /December 9, 2026/ })).toHaveClass('size-11')
    expect(within(picker).getByRole('button', { name: 'Next month' })).toHaveClass('size-11')
    expect(within(picker).getByRole('combobox', { name: 'Month' })).toHaveClass('h-11')
    expect(within(picker).getByRole('combobox', { name: 'Year' })).toHaveClass('h-11')
  })

  it('announces the shown month politely as the arrows change it, and picks nothing', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.click(trigger())
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    const live = within(picker).getByText('December 2026')
    expect(live).toHaveAttribute('aria-live', 'polite')
    replaceMock.mockClear()
    await user.click(within(picker).getByRole('button', { name: 'Next month' }))
    expect(live).toHaveTextContent('January 2027')
    expect(within(picker).getByRole('combobox', { name: 'Month' })).toHaveTextContent('January')
    expect(within(picker).getByRole('combobox', { name: 'Year' })).toHaveTextContent('2027')
    expect(replaceMock).not.toHaveBeenCalled()
  })

  it('has no axe violations while open', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.click(trigger())
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    expect(await axe(picker)).toHaveNoViolations()
  })

  it('closes on an outside click', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.click(trigger())
    await screen.findByRole('dialog', { name: 'Choose date' })
    await user.click(document.body)
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Choose date' })).not.toBeInTheDocument(),
    )
  })

  // The hover open leaves focus alone, so a press on the open title must pull
  // it into the picker as an ordinary open does (the selected day).
  it.each(['click', '{Enter}', ' '])(
    'a %j on the title of a hover-opened picker moves focus into it',
    async (how) => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      renderNavigator({ view: 'week', date: '2026-12-09' })
      await user.hover(trigger())
      const picker = await screen.findByRole('dialog', { name: 'Choose date' })
      expect(picker).not.toContainElement(document.activeElement as HTMLElement)
      if (how === 'click') await user.click(trigger())
      else {
        trigger().focus()
        await user.keyboard(how)
      }
      expect(screen.getByRole('dialog', { name: 'Choose date' })).toBeInTheDocument()
      await waitFor(() => expect(picker).toContainElement(document.activeElement as HTMLElement))
      expect(document.activeElement).toHaveAttribute('data-date')
    },
  )

  it('opens on a mouse hover after a short delay, without taking focus', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.hover(trigger())
    expect(screen.queryByRole('dialog', { name: 'Choose date' })).not.toBeInTheDocument()
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    expect(picker).not.toContainElement(document.activeElement as HTMLElement)
    expect(trigger()).toHaveAttribute('aria-expanded', 'true')
  })

  it('never opens when the pointer leaves before the delay', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.hover(trigger())
    await user.unhover(trigger())
    await pastHoverDelays()
    expect(screen.queryByRole('dialog', { name: 'Choose date' })).not.toBeInTheDocument()
  })

  it('closes a hover-opened picker when the pointer leaves, after a short delay', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.hover(trigger())
    await screen.findByRole('dialog', { name: 'Choose date' })
    await user.unhover(trigger())
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Choose date' })).not.toBeInTheDocument(),
    )
  })

  it('keeps a hover-opened picker while the pointer moves onto it', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.hover(trigger())
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    await user.unhover(trigger())
    await user.hover(picker)
    await pastHoverDelays()
    expect(screen.getByRole('dialog', { name: 'Choose date' })).toBeInTheDocument()
  })

  it('a click on the trigger after a hover keeps it open, and then it stays on leave', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.hover(trigger())
    await screen.findByRole('dialog', { name: 'Choose date' })
    await user.click(trigger())
    await user.unhover(trigger())
    await pastHoverDelays()
    expect(screen.getByRole('dialog', { name: 'Choose date' })).toBeInTheDocument()
  })

  it('a click-opened picker stays open when the pointer leaves', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.click(trigger())
    await screen.findByRole('dialog', { name: 'Choose date' })
    await user.unhover(trigger())
    await pastHoverDelays()
    expect(screen.getByRole('dialog', { name: 'Choose date' })).toBeInTheDocument()
  })

  it('does not hover-open for a touch or pen pointer', async () => {
    renderNavigator({ view: 'week', date: '2026-12-09' })
    fireEvent.pointerEnter(trigger(), { pointerType: 'touch' })
    await pastHoverDelays()
    expect(screen.queryByRole('dialog', { name: 'Choose date' })).not.toBeInTheDocument()
  })

  it('a pen leaving a click-opened picker changes nothing', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.click(trigger())
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    fireEvent.pointerLeave(picker, { pointerType: 'pen' })
    await pastHoverDelays()
    expect(screen.getByRole('dialog', { name: 'Choose date' })).toBeInTheDocument()
  })

  it('keeps a hover-opened picker open once focus moves into it', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.hover(trigger())
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    await user.click(within(picker).getByRole('button', { name: 'Next month' }))
    await user.unhover(picker)
    await pastHoverDelays()
    expect(screen.getByRole('dialog', { name: 'Choose date' })).toBeInTheDocument()
  })

  // The keyboard path to the same "ordinary open": focus lands in the picker
  // (Tab or a screen reader's cursor) with no pointer press at all.
  it('keeps a hover-opened picker open once keyboard focus moves into it', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.hover(trigger())
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    act(() => within(picker).getByRole('button', { name: 'Next month' }).focus())
    await user.unhover(trigger())
    await pastHoverDelays()
    expect(screen.getByRole('dialog', { name: 'Choose date' })).toBeInTheDocument()
  })

  it('Escape on a hover-opened picker closes it and returns focus to the trigger', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.hover(trigger())
    await screen.findByRole('dialog', { name: 'Choose date' })
    expect(trigger()).not.toHaveFocus()
    await user.keyboard('{Escape}')
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Choose date' })).not.toBeInTheDocument(),
    )
    expect(trigger()).toHaveFocus()
  })

  it('leaves focus alone when a hover-opened picker closes by itself', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.hover(trigger())
    await screen.findByRole('dialog', { name: 'Choose date' })
    screen.getByRole('button', { name: 'Today' }).focus()
    await user.unhover(trigger())
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Choose date' })).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: 'Today' })).toHaveFocus()
  })
})

/** The view and date the last URL write named, as the server page would hand them back. */
function writtenUrl(): Options {
  const params = new URLSearchParams(String(replaceMock.mock.lastCall![0]))
  return {
    view: params.get('view') as NonNullable<Options['view']>,
    date: params.get('date')!,
  }
}

// cybond-specs#59: a search result, a link or Back changes the URL while the
// calendar stays mounted; the grid must follow it.
describe('CalendarNavigator — follows the URL', () => {
  it('moves to a date the URL changes to, keeping the view and storing nothing', () => {
    stubPhone(false)
    const visit = renderNavigator({ view: 'day', date: '2026-12-09' })
    visit({ date: '2027-03-18' })
    expect(grid()).toHaveAttribute('data-view', 'day')
    expect(grid()).toHaveAttribute('data-anchor', '2027-3-18')
    expect(replaceMock).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(DESKTOP_KEY)).toBeNull()
  })

  it("takes the URL's view, reading a Week date as the window's first day", () => {
    const visit = renderNavigator({ view: 'day', date: '2026-12-09' })
    visit({ view: 'week', date: '2027-03-18' })
    expect(grid()).toHaveAttribute('data-view', 'week')
    expect(grid()).toHaveAttribute('data-anchor', '2027-3-19')
  })

  it('returns to the same search result picked again after paging away', () => {
    stubPhone(false)
    const visit = renderNavigator()
    const result = { date: '2027-03-18' }
    visit(result)
    press('j')
    expect(grid()).toHaveAttribute('data-anchor', '2027-3-25')
    visit(writtenUrl())
    expect(grid()).toHaveAttribute('data-anchor', '2027-3-25')
    visit(result)
    expect(grid()).toHaveAttribute('data-anchor', '2027-3-18')
  })

  it('follows Back and Forward between two URLs', () => {
    const first = { view: 'day', date: '2026-12-14' } as const
    const second = { date: '2027-03-18' }
    const visit = renderNavigator(first)
    for (const [url, anchor] of [
      [second, '2027-3-18'],
      [first, '2026-12-14'],
      [second, '2027-3-18'],
    ] as const) {
      visit(url)
      expect(grid()).toHaveAttribute('data-anchor', anchor)
    }
  })

  it('shows today when the URL changes to one naming no date', () => {
    const visit = renderNavigator({ view: 'day', date: '2027-03-18' })
    visit({})
    expect(grid()).toHaveAttribute('data-view', 'day')
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-9')
  })

  it('clears the widened Today column when it moves', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const visit = renderNavigator({ view: 'week', date: '2026-12-09' })
    await user.click(screen.getByRole('button', { name: 'Today' }))
    expect(grid()).toHaveAttribute('data-expanded', '2026-12-09')
    visit(writtenUrl())
    expect(grid()).toHaveAttribute('data-expanded', '2026-12-09')
    visit({ date: '2027-03-18' })
    expect(grid()).toHaveAttribute('data-expanded', 'none')
  })

  it('stays put when an earlier write of its own arrives after a later move', () => {
    const visit = renderNavigator({ view: 'day', date: '2026-12-09' })
    press('j')
    const firstWrite = writtenUrl()
    press('j')
    const secondWrite = writtenUrl()
    visit(firstWrite)
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-11')
    visit(secondWrite)
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-11')
  })

  it('follows a URL it wrote earlier once a later write has echoed', () => {
    const visit = renderNavigator({ view: 'day', date: '2026-12-09' })
    press('j')
    const firstWrite = writtenUrl()
    press('j')
    visit(writtenUrl())
    visit(firstWrite)
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-10')
  })

  it('follows a URL it wrote once an outside visit has come between', () => {
    const visit = renderNavigator({ view: 'day', date: '2026-12-09' })
    press('j')
    const ownWrite = writtenUrl()
    visit({ view: 'day', date: '2027-03-18' })
    visit(ownWrite)
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-10')
  })

  it('follows a URL it wrote twice once the repeat has echoed', () => {
    const visit = renderNavigator({ view: 'day', date: '2026-12-09' })
    press('j')
    press('j')
    const passed = writtenUrl()
    press('k')
    visit(writtenUrl())
    visit(passed)
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-11')
  })

  it('still follows a URL it passed over before returning to where it was', () => {
    const start = { view: 'day', date: '2026-12-09' } as const
    const visit = renderNavigator(start)
    press('j')
    const passed = writtenUrl()
    press('k')
    visit(passed)
    expect(grid()).toHaveAttribute('data-anchor', '2026-12-10')
  })

  it("moves a phone's 3 days to centre on the date", () => {
    stubPhone(true)
    const visit = renderNavigator()
    visit({ date: '2027-03-18' })
    expect(grid()).toHaveAttribute('data-view', '3day')
    expect(grid()).toHaveAttribute('data-anchor', '2027-3-18')
    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveTextContent(
      'Mar 17 – 19, 2027',
    )
  })
})

describe('CalendarNavigator: a title across New Year', () => {
  it('shows short years where narrow, full ones where wide and in the button name', () => {
    renderNavigator({ view: 'week', date: '2026-12-31' })
    const button = screen.getByRole('button', { name: /^Choose date/ })
    // The name holds whichever title shows (WCAG 2.5.3).
    expect(button).toHaveAccessibleName(
      'Choose date, Dec 31, 2026 – Jan 6, 2027 (Dec 31, ’26 – Jan 6, ’27)',
    )
    expect(within(button).getByText('Dec 31, ’26 – Jan 6, ’27')).toHaveClass('@min-[43rem]:hidden')
    expect(within(button).getByText('Dec 31, 2026 – Jan 6, 2027')).toHaveClass(
      '@max-[43rem]:hidden',
    )
  })
})

describe('CalendarNavigator — step control', () => {
  function stepGroup(): HTMLElement {
    return screen.getByRole('group', { name: 'Move the date' })
  }

  it.each([false, true])('names the joined steps as one group (phone: %s)', (phone) => {
    stubPhone(phone)
    renderNavigator({ view: 'week', date: '2026-12-09' })
    const group = stepGroup()
    const buttons = within(group).getAllByRole('button')
    expect(buttons.map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual([
      'Previous week',
      'Today',
      'Next week',
    ])
    // Direct children, or the joined look's `[&>button]` rules miss them.
    expect([...group.children]).toEqual(buttons)
    // Clipping would cut the focus ring; the focused button is raised instead.
    expect(group).not.toHaveClass('overflow-hidden')
  })

  it.each([false, true])('names the steps in tooltips (phone: %s)', (phone) => {
    stubPhone(phone)
    renderNavigator({ view: 'week', date: '2026-12-09' })
    for (const name of ['Previous week', 'Next week']) {
      const button = screen.getByRole('button', { name })
      act(() => button.focus())
      expect(screen.getByRole('tooltip')).toHaveTextContent(name)
      act(() => button.blur())
    }
  })

  it('gives the view menu trigger a tooltip', () => {
    stubPhone(true)
    renderNavigator({ view: 'week', date: '2026-12-09' })
    act(() => screen.getByRole('button', { name: /^Calendar view/ }).focus())
    expect(screen.getByRole('tooltip')).toHaveTextContent(/^Calendar view/)
  })

  it('makes the phone steps 44px wide', () => {
    stubPhone(true)
    renderNavigator({ view: '3day', date: '2026-12-08' })
    for (const name of ['Previous 3 days', 'Next 3 days']) {
      const tokens = screen.getByRole('button', { name }).className.split(' ')
      expect(tokens).toContain('w-11')
      expect(tokens).not.toContain('w-9')
    }
  })

  it('has no axe violations with the joined control', async () => {
    stubPhone(true)
    renderNavigator({ view: '3day', date: '2026-12-08' })
    expect(stepGroup()).toBeInTheDocument()
    // `region` is a page rule; a component on its own has no landmarks.
    const results = await axe(document.body, { rules: { region: { enabled: false } } })
    expect(results).toHaveNoViolations()
  })
})
