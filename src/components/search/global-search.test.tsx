import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { GlobalSearch, SEARCH_FAILED_MESSAGE } from '@/components/search/global-search'

const pushMock = vi.fn()
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: pushMock }),
}))

const requestFocusMock = vi.fn()
vi.mock('@/components/search/event-focus-request', () => ({
  requestEventFocus: (request: unknown) => requestFocusMock(request),
}))

const globalSearchMock = vi.fn()
const searchUsersGlobalMock = vi.fn()
vi.mock('@/server/actions/search', () => ({
  globalSearch: (input: unknown) => globalSearchMock(input),
  searchUsersGlobal: (input: unknown) => searchUsersGlobalMock(input),
}))

const EVENT = {
  id: 'ev-1',
  title: 'Team dinner',
  startAt: new Date(2026, 6, 25, 19, 0),
  endAt: new Date(2026, 6, 25, 20, 0),
  allDay: false,
  location: 'Downtown',
}
const SEARCH_DATA = {
  events: [EVENT],
  habits: [{ id: 'ser-1', title: 'Dinner prep' }],
  reflections: [{ id: 'conv-1', title: 'Weekly review' }],
}
const USERS = [{ username: 'sam', name: 'Sam Lee', image: null }]

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 6, 20, 12, 0))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  globalSearchMock.mockResolvedValue({ data: SEARCH_DATA })
  searchUsersGlobalMock.mockResolvedValue({ data: USERS })
})

afterEach(() => {
  vi.useRealTimers() // never call runOnlyPendingTimers here — the axe test runs on real timers and it would throw
  vi.clearAllMocks()
  document.documentElement.className = ''
})

function getInput(): HTMLElement {
  return screen.getByPlaceholderText(/search events/i)
}

// The dropdown opens on focus — the primary open path most tests exercise.
// The dedicated Ctrl+K toggle test below covers the global hotkey separately.
async function openViaFocus(): Promise<void> {
  fireEvent.focus(getInput())
  await act(async () => {})
}

async function typeQuery(text: string): Promise<void> {
  fireEvent.input(getInput(), { target: { value: text } })
  await act(async () => {
    vi.advanceTimersByTime(300)
  })
}

describe('GlobalSearch', () => {
  it('renders a persistent search input with a keyboard hint', () => {
    render(<GlobalSearch username="crawford" />)
    expect(getInput()).toBeInTheDocument()
    expect(screen.getByText('⌘K')).toBeInTheDocument()
    // The dropdown is closed until the input is focused.
    expect(screen.queryByText('Calendar')).not.toBeInTheDocument()
  })

  it('hides the ⌘K hint below sm and only reserves its input padding from sm up', () => {
    render(<GlobalSearch username="crawford" />)

    const hint = screen.getByText('⌘K')
    const hintTokens = hint.className.split(/\s+/)
    expect(hintTokens).toContain('hidden')
    expect(hintTokens.some((t) => /^sm:(inline|inline-flex|block|flex)$/.test(t))).toBe(true)
    const inputTokens = getInput().className.split(/\s+/)
    expect(inputTokens).not.toContain('pr-12')
    expect(inputTokens).toContain('sm:pr-12')
  })

  it('opens the dropdown on focus and shows the pages list at empty query', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    expect(screen.getByText('Calendar')).toBeInTheDocument()
  })

  it('toggles the dropdown open and closed with Ctrl+K and Meta+K', async () => {
    render(<GlobalSearch username="crawford" />)
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    await act(async () => {})
    expect(screen.getByText('Calendar')).toBeInTheDocument()
    expect(getInput()).toHaveFocus()
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    await act(async () => {})
    expect(screen.queryByText('Calendar')).not.toBeInTheDocument()
    expect(getInput()).not.toHaveFocus()
  })

  it('closes on Escape and blurs the input', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    expect(screen.getByText('Calendar')).toBeInTheDocument()
    fireEvent.keyDown(getInput(), { key: 'Escape' })
    await act(async () => {})
    expect(screen.queryByText('Calendar')).not.toBeInTheDocument()
    expect(getInput()).not.toHaveFocus()
  })

  it('stays open on a press inside the search', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    fireEvent.pointerDown(getInput())
    expect(getInput()).toHaveAttribute('aria-expanded', 'true')
  })

  it('closes on an outside pointerdown', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    expect(screen.getByText('Calendar')).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    await act(async () => {})
    expect(screen.queryByText('Calendar')).not.toBeInTheDocument()
  })

  it('shows all pages at empty query and filters them from the first character', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    expect(screen.getByText('Calendar')).toBeInTheDocument()
    expect(screen.getByText('My profile')).toBeInTheDocument()
    fireEvent.input(getInput(), { target: { value: 'c' } })
    await act(async () => {})
    expect(screen.getByText('Calendar')).toBeInTheDocument()
    // 'Friends' is the PAGE_INDEX entry with no 'c' anywhere in its label or
    // keywords, so it demonstrates the filter excluding a non-match.
    expect(screen.queryByText('Friends')).not.toBeInTheDocument()
    expect(globalSearchMock).not.toHaveBeenCalled()
  })

  it('omits the My profile entry when username is null', async () => {
    render(<GlobalSearch username={null} />)
    await openViaFocus()
    expect(screen.getByText('Calendar')).toBeInTheDocument()
    expect(screen.queryByText('My profile')).not.toBeInTheDocument()
  })

  it('debounces and fires both actions once at >=2 chars', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    fireEvent.input(getInput(), { target: { value: 'din' } })
    await act(async () => {
      vi.advanceTimersByTime(299)
    })
    expect(globalSearchMock).not.toHaveBeenCalled()
    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(globalSearchMock).toHaveBeenCalledTimes(1)
    expect(globalSearchMock).toHaveBeenCalledWith({ query: 'din' })
    expect(searchUsersGlobalMock).toHaveBeenCalledWith({ query: 'din' })
  })

  it('renders groups progressively as each action resolves', async () => {
    const users = deferred<{ data: typeof USERS }>()
    searchUsersGlobalMock.mockReturnValue(users.promise)
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    expect(screen.getByText('Team dinner')).toBeInTheDocument()
    expect(screen.getByText('Dinner prep')).toBeInTheDocument()
    expect(screen.queryByText('Sam Lee')).not.toBeInTheDocument()
    await act(async () => {
      users.resolve({ data: USERS })
    })
    expect(screen.getByText('Sam Lee')).toBeInTheDocument()
  })

  it('discards stale responses when a newer query is in flight', async () => {
    const first = deferred<{ data: typeof SEARCH_DATA }>()
    globalSearchMock.mockReturnValueOnce(first.promise)
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('din')
    await typeQuery('lunch meeting')
    await act(async () => {
      first.resolve({
        data: { events: [{ ...EVENT, title: 'STALE EVENT' }], habits: [], reflections: [] },
      })
    })
    expect(screen.queryByText('STALE EVENT')).not.toBeInTheDocument()
  })

  it.each([
    ['fails', null],
    ['finds something', { data: SEARCH_DATA }],
  ])('drops an answer that %s after the query was cut short', async (_name, answer) => {
    const late = deferred<{ data: typeof SEARCH_DATA } | null>()
    globalSearchMock.mockReturnValueOnce(late.promise)
    searchUsersGlobalMock.mockReturnValueOnce(late.promise.then(() => null))
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    await typeQuery('d')
    await act(async () => late.resolve(answer))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('Team dinner')).not.toBeInTheDocument()
  })

  it('navigates to the event day (?date=) and closes the dropdown on event select', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    fireEvent.click(screen.getByText('Team dinner'))
    expect(pushMock).toHaveBeenCalledWith('/calendar?date=2026-07-25')
    expect(requestFocusMock).toHaveBeenCalledWith({
      title: 'Team dinner',
      start: expect.any(Date),
      date: '2026-07-25',
    })
    expect(screen.queryByText('Team dinner')).not.toBeInTheDocument()
  })

  it('dates an all-day event made in another zone by its own day, and opens that day', async () => {
    const zone = process.env['TZ']
    process.env['TZ'] = 'America/Chicago'
    try {
      // January 5 in New York.
      const allDay = {
        ...EVENT,
        startAt: new Date('2027-01-05T05:00:00Z'),
        endAt: new Date('2027-01-06T04:59:00Z'),
        allDay: true,
      }
      globalSearchMock.mockResolvedValue({
        data: { events: [allDay], habits: [], reflections: [] },
      })
      render(<GlobalSearch username="crawford" />)
      await openViaFocus()
      await typeQuery('dinner')
      expect(screen.getByText(/Jan 5/)).toBeInTheDocument()
      fireEvent.click(screen.getByText('Team dinner'))
      expect(pushMock).toHaveBeenCalledWith('/calendar?date=2027-01-05')
    } finally {
      if (zone === undefined) delete process.env['TZ']
      else process.env['TZ'] = zone
    }
  })

  it('navigates to bare /calendar for an event without startAt', async () => {
    globalSearchMock.mockResolvedValue({
      data: { events: [{ ...EVENT, startAt: null }], habits: [], reflections: [] },
    })
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    fireEvent.click(screen.getByText('Team dinner'))
    expect(pushMock).toHaveBeenCalledWith('/calendar')
  })

  it('renders a Recurring group and deep-links the series editor on select', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    expect(screen.getByText('Recurring')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Dinner prep'))
    expect(pushMock).toHaveBeenCalledWith('/events?edit=ser-1')
  })

  it('renders a Reflections group and navigates to the conversation on select', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('weekly')
    expect(screen.getByText('Weekly review')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Weekly review'))
    expect(pushMock).toHaveBeenCalledWith('/chat/conv-1')
  })

  it('navigates to the user profile on user select', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('sam')
    // Deviation: the brief's waitFor deadlocks under vi.useFakeTimers() (waitFor's
    // internal polling relies on real timers) — typeQuery's `act` already flushes
    // the resolved-promise state update, so the assertion runs directly.
    expect(screen.getByText('Sam Lee')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Sam Lee'))
    expect(pushMock).toHaveBeenCalledWith('/u/sam')
  })

  it('navigates on page select', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    fireEvent.click(screen.getByText('Calendar'))
    expect(pushMock).toHaveBeenCalledWith('/calendar')
  })

  it('selects the highlighted item with Enter (cmdk auto-selects the first item)', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    fireEvent.keyDown(getInput(), { key: 'Enter' })
    expect(pushMock).toHaveBeenCalledWith('/calendar')
  })

  it('moves the selection with ArrowDown before Enter', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    const input = getInput()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(pushMock).toHaveBeenCalledWith('/events')
  })

  it('fetches fresh after Escape-close then reopen — no stale results, input reset', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    expect(screen.getByText('Team dinner')).toBeInTheDocument()
    fireEvent.keyDown(getInput(), { key: 'Escape' })
    await act(async () => {})
    await openViaFocus()
    expect(screen.queryByText('Team dinner')).not.toBeInTheDocument()
    expect(getInput()).toHaveValue('')
    await typeQuery('dinner')
    expect(globalSearchMock).toHaveBeenCalledTimes(2)
  })

  it('fetches fresh after an outside-click close then reopen — no stale results, input reset', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    expect(screen.getByText('Team dinner')).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    await act(async () => {})
    await openViaFocus()
    expect(screen.queryByText('Team dinner')).not.toBeInTheDocument()
    expect(getInput()).toHaveValue('')
    await typeQuery('dinner')
    expect(globalSearchMock).toHaveBeenCalledTimes(2)
  })

  it('shows the empty state when everything resolves empty and no page matches', async () => {
    globalSearchMock.mockResolvedValue({ data: { events: [], habits: [], reflections: [] } })
    searchUsersGlobalMock.mockResolvedValue({ data: [] })
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('zzzz')
    expect(screen.getByText('No results found.')).toBeInTheDocument()
  })

  it('says a search failed instead of "No results found.", then clears it on the next one', async () => {
    globalSearchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    searchUsersGlobalMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('zzzz')
    expect(screen.getByRole('alert')).toHaveTextContent(SEARCH_FAILED_MESSAGE)
    expect(screen.queryByText('No results found.')).not.toBeInTheDocument()
    expect(screen.queryByText('Searching…')).not.toBeInTheDocument()

    await typeQuery('dinner')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Team dinner')).toBeInTheDocument()
  })

  it('still lists what one lookup found when the other failed', async () => {
    globalSearchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('sam')
    expect(screen.getByText('Sam Lee')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(SEARCH_FAILED_MESSAGE)
  })

  it('keeps results absent when an action returns an error shape', async () => {
    globalSearchMock.mockResolvedValue({ error: 'Too many requests' })
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    expect(screen.queryByText('Team dinner')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(SEARCH_FAILED_MESSAGE)
  })

  it('has no axe violations with the dropdown open in dark and light themes', async () => {
    vi.useRealTimers()
    // Rendered inside a <header> to mirror the real app tree: the (app) layout
    // wraps the topbar (and this permanently-visible search input) in a
    // <header> landmark. Without that wrapper here, a standalone unit render
    // would be unlandmarked content and fail axe's `region` rule for real —
    // that's a component-scoped test-tree gap, not a suppressible false
    // positive, so the fix is to mirror the app tree rather than disable the
    // rule. The old test's `aria-hidden-focus` disable is also gone — it was
    // there for Radix Dialog focus guards, which no longer exist.
    render(
      <header>
        <GlobalSearch username="crawford" />
      </header>,
    )
    fireEvent.focus(getInput())
    await screen.findByText('Calendar')
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })

  it('points the closed input at a list that exists, so its aria-controls is valid', async () => {
    vi.useRealTimers()
    render(
      <header>
        <GlobalSearch username="crawford" />
      </header>,
    )
    const controls = getInput().getAttribute('aria-controls')
    expect(controls).toBeTruthy()
    expect(document.getElementById(controls as string)).not.toBeNull()
    // Nothing is listed until the dropdown opens.
    expect(screen.queryByText('Calendar')).not.toBeInTheDocument()
    expect(await axe(document.body)).toHaveNoViolations()
  })

  it('clears the highlighted item on close, so no aria-activedescendant dangles', async () => {
    vi.useRealTimers()
    render(
      <header>
        <GlobalSearch username="crawford" />
      </header>,
    )
    fireEvent.focus(getInput())
    await screen.findByText('Calendar')
    fireEvent.keyDown(getInput(), { key: 'ArrowDown' })
    fireEvent.keyDown(getInput(), { key: 'Escape' })
    await act(async () => {})
    for (const el of document.querySelectorAll('[aria-activedescendant]')) {
      const ref = el.getAttribute('aria-activedescendant')
      if (ref) expect(document.getElementById(ref)).not.toBeNull()
    }
    expect(await axe(document.body)).toHaveNoViolations()
  })

  it('hides the panel while closed and shows it while open', async () => {
    render(<GlobalSearch username="crawford" />)
    const list = document.getElementById(getInput().getAttribute('aria-controls') as string)
    const panel = list?.closest('[hidden]')
    expect(panel).not.toBeNull()
    await openViaFocus()
    expect(list?.closest('[hidden]')).toBeNull()
  })

  it('keeps user results absent when the user search action returns an error shape', async () => {
    searchUsersGlobalMock.mockResolvedValue({ error: 'Too many requests' })
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    expect(screen.queryByText('Sam Lee')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(SEARCH_FAILED_MESSAGE)
  })

  it('renders an event result without a location suffix when location is null', async () => {
    globalSearchMock.mockResolvedValue({
      data: { events: [{ ...EVENT, location: null }], habits: [], reflections: [] },
    })
    const { container } = render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    expect(screen.getByText('Team dinner')).toBeInTheDocument()
    expect(container.textContent).not.toContain('·')
  })

  it('names the year of an event in another year only', async () => {
    globalSearchMock.mockResolvedValue({
      data: {
        events: [
          EVENT,
          { ...EVENT, id: 'ev-2', startAt: new Date(2025, 2, 5, 9, 0), location: null },
        ],
        habits: [],
        reflections: [],
      },
    })
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    expect(screen.getByText('Jul 25 · Downtown')).toBeInTheDocument()
    expect(screen.getByText('Mar 5, 2025')).toBeInTheDocument()
  })

  it('ends a full Events group with a way to the same search on the Events page', async () => {
    const full = Array.from({ length: 8 }, (_, i) => ({
      ...EVENT,
      id: `ev-${i}`,
      title: `Dinner ${i}`,
    }))
    globalSearchMock.mockResolvedValue({ data: { events: full, habits: [], reflections: [] } })
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('fish & chips ')
    const options = within(screen.getByRole('group', { name: 'Events' })).getAllByRole('option')
    expect(options).toHaveLength(9)
    expect(options.at(-1)).toHaveTextContent('Search titles on the Events page')
    await act(async () => options.at(-1)!.click())
    expect(pushMock).toHaveBeenCalledWith('/events?q=fish+%26+chips&past=1')
  })

  it('offers no such way while every event found is listed', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('dinner')
    expect(screen.getByText('Team dinner')).toBeInTheDocument()
    expect(screen.queryByText('Search titles on the Events page')).not.toBeInTheDocument()
  })

  it('shows the username as fallback display text when a user has no name', async () => {
    searchUsersGlobalMock.mockResolvedValue({
      data: [{ username: 'noname', name: null, image: null }],
    })
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    await typeQuery('zz')
    expect(screen.getByText('noname')).toBeInTheDocument()
  })

  it('closes once focus leaves the box and its list', async () => {
    render(
      <>
        <GlobalSearch username="crawford" />
        <button type="button">After</button>
      </>,
    )
    await act(async () => getInput().focus())
    expect(screen.getByText('Calendar')).toBeInTheDocument()
    await act(async () => screen.getByRole('button', { name: 'After' }).focus())
    expect(screen.queryByText('Calendar')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus()
  })

  it('stays open while focus moves inside its own box', async () => {
    const { container } = render(<GlobalSearch username="crawford" />)
    await act(async () => getInput().focus())
    await act(async () => container.querySelector<HTMLElement>('[cmdk-root]')!.focus())
    expect(screen.getByText('Calendar')).toBeInTheDocument()
  })

  it('stays open when the window, not the box, loses focus', async () => {
    render(<GlobalSearch username="crawford" />)
    await act(async () => getInput().focus())
    // Another tab or app: focusout with nowhere to go, the input still active.
    fireEvent.focusOut(getInput())
    await act(async () => {})
    expect(screen.getByText('Calendar')).toBeInTheDocument()
  })

  it('stays open when a phone puts its keyboard away', async () => {
    render(<GlobalSearch username="crawford" />)
    await act(async () => getInput().focus())
    await act(async () => getInput().blur())
    expect(document.body).toHaveFocus()
    expect(screen.getByText('Calendar')).toBeInTheDocument()
  })

  it('keeps focus in the input when the list is pressed', async () => {
    render(<GlobalSearch username="crawford" />)
    await openViaFocus()
    expect(fireEvent.mouseDown(screen.getByText('Calendar'))).toBe(false)
  })

  it('says whether the list is expanded, across closes', async () => {
    render(<GlobalSearch username="crawford" />)
    expect(getInput()).toHaveAttribute('aria-expanded', 'false')
    await openViaFocus()
    expect(getInput()).toHaveAttribute('aria-expanded', 'true')
    await typeQuery('di')
    expect(getInput()).toHaveAttribute('aria-expanded', 'true')
    fireEvent.keyDown(getInput(), { key: 'Escape' })
    await act(async () => {})
    expect(getInput()).toHaveAttribute('aria-expanded', 'false')
  })
})
