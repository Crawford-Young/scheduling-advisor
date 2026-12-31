import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_EVENTS_VIEW, SERIES_EVENTS_FIRST, type EventsView } from '@/lib/events-view'
import {
  eventActionsRow,
  eventTableRow,
  seriesActionsRow,
  seriesTableRow,
} from '../../../tests/mocks/events-table-fixtures'
import type { EventGroupsData, EventListRowData } from './event-table-rows'
import {
  EVENT_GROUP_STORAGE_PREFIX,
  EventsList,
  FIRST_UPCOMING_ROWS,
  resetEventGroupsForTests,
  type EventsListProps,
} from './events-list'
import { forgetSentView, replaceView } from './sent-view'
import { showRow } from './show-row'
import { deleteEvent, updateEvent } from '@/server/actions/events'
import { deleteSeries } from '@/server/actions/series'

const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }))
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ ...router, push: vi.fn(), prefetch: vi.fn() }),
}))
// Asked when a series' delete question opens: nothing was added in these cases.
vi.mock('@/server/actions/series-added', () => ({
  countAddedEvents: () => Promise.resolve({ data: { count: 0, deletable: 0, kept: [] } }),
}))
vi.mock('@/server/actions/series', () => ({
  countKeptFixedOccurrences: () => Promise.resolve({ data: { count: 0 } }),
  updateSeries: vi.fn(),
  deleteSeries: vi.fn(),
}))
vi.mock('@/server/actions/events', () => ({
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/series-merge', () => ({ undoSeriesMerge: vi.fn() }))

function groups(patch: Partial<EventGroupsData> = {}): EventGroupsData {
  return {
    upcoming: {
      rows: [
        eventTableRow({ event: eventActionsRow({ id: 'evt-1', title: 'Dentist' }) }),
        eventTableRow({ event: eventActionsRow({ id: 'evt-2', title: 'Haircut' }) }),
      ],
      count: 2,
    },
    recurring: { rows: [seriesTableRow()], count: 1 },
    past: { rows: [], count: 4 },
    ...patch,
  }
}

function props(
  patch: Partial<EventsListProps> = {},
  view: Partial<EventsView> = {},
): EventsListProps {
  return {
    groups: groups(),
    view: { ...DEFAULT_EVENTS_VIEW, ...view },
    use24h: false,
    shareDetailsByDefault: false,
    timeZone: 'UTC',
    ...patch,
  }
}

/** `n` Upcoming one-offs titled `Errand 01`, `Errand 02`, … in that order. */
function errands(n: number): EventListRowData[] {
  return Array.from({ length: n }, (_, index) => {
    const number = String(index + 1).padStart(2, '0')
    return eventTableRow({
      event: eventActionsRow({ id: `evt-e${number}`, title: `Errand ${number}` }),
    })
  })
}

function titlesIn(list: HTMLElement): string[] {
  return within(list)
    .getAllByRole('heading', { level: 3 })
    .map((heading) => heading.textContent ?? '')
}

function toggle(name: RegExp): HTMLElement {
  return screen.getByRole('button', { name })
}

/** What the live regions say; each series keeps an empty one mounted. */
function announced(): (string | null)[] {
  return screen.queryAllByRole('status').flatMap((node) => node.textContent || [])
}

function listOf(name: RegExp): HTMLElement {
  const controls = toggle(name).getAttribute('aria-controls')
  const region = controls === null ? null : document.getElementById(controls)
  if (region === null) throw new Error(`no region for ${String(name)}`)
  return region
}

beforeEach(() => {
  // Starts in this year name no year.
  vi.setSystemTime(new Date('2026-12-07T12:00:00.000Z'))
  vi.clearAllMocks()
  window.localStorage.clear()
  resetEventGroupsForTests()
  forgetSentView()
  window.history.replaceState(null, '', '/events')
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('EventsList — groups', () => {
  it('lists Recurring, Upcoming and Past in that order, each an h2 toggle naming its count', () => {
    render(<EventsList {...props()} />)
    const headings = screen.getAllByRole('heading', { level: 2 })
    // Each heading holds one toggle, named by its own label.
    const names = headings.map((heading) =>
      within(heading).getByRole('button').getAttribute('aria-label'),
    )
    expect(names).toEqual(['Recurring, 1', 'Upcoming, 2', 'Past, 4'])
    for (const name of names) expect(toggle(new RegExp(`^${name}$`))).toBeInTheDocument()
    expect(toggle(/^Upcoming, 2$/)).toHaveAttribute('aria-expanded', 'true')
    expect(toggle(/^Recurring, 1$/)).toHaveAttribute('aria-expanded', 'true')
    expect(toggle(/^Past, 4$/)).toHaveAttribute('aria-expanded', 'false')
  })

  it('shows each open group as a list of its entries, named by its heading', () => {
    render(<EventsList {...props()} />)
    const upcoming = screen.getByRole('list', { name: 'Upcoming, 2' })
    expect(within(upcoming).getAllByRole('listitem')).toHaveLength(2)
    expect(within(upcoming).getByRole('heading', { level: 3, name: 'Dentist' })).toBeVisible()
    const recurring = screen.getByRole('list', { name: 'Recurring, 1' })
    expect(within(recurring).getByRole('heading', { name: 'Morning run' })).toBeVisible()
  })

  it('draws each group as a card', () => {
    render(<EventsList {...props()} />)
    for (const heading of screen.getAllByRole('heading', { level: 2 })) {
      expect(heading.closest('section')).toHaveClass('bg-card', 'rounded-xl', 'border', 'shadow')
      const button = within(heading).getByRole('button')
      expect(button).toHaveClass('group', 'hover:bg-border/60', 'dark:hover:bg-border')
      // Muted text on the light hover fill is below AA, so the count darkens with it.
      expect(within(button).getByText(/^\d+$/)).toHaveClass('group-hover:text-foreground')
    }
  })

  it('leaves out a group with nothing in it', () => {
    render(
      <EventsList
        {...props({
          groups: groups({ recurring: { rows: [], count: 0 }, past: { rows: [], count: 0 } }),
        })}
      />,
    )
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /^Recurring/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Past/ })).toBeNull()
  })

  it("prints every entry's time in the viewer zone it is given (#208)", () => {
    render(<EventsList {...props({ timeZone: 'Asia/Tokyo' })} />)
    const upcoming = screen.getByRole('list', { name: 'Upcoming, 2' })
    // 15:00Z on Dec 9 is midnight Dec 10 in Tokyo; 07:00Z is 4:00 PM.
    expect(within(upcoming).getAllByTitle('Dec 10, 12:00 AM')).toHaveLength(2)
    expect(within(upcoming).getAllByText('Thu 12:00 AM')).toHaveLength(2)
    const recurring = screen.getByRole('list', { name: 'Recurring, 1' })
    expect(within(recurring).getByText('Next Wed 4:00 PM')).toBeVisible()
  })

  it('keeps every toggle a 44px target', () => {
    render(<EventsList {...props()} />)
    for (const name of [/^Upcoming/, /^Recurring/, /^Past/]) {
      expect(toggle(name)).toHaveClass('min-h-11')
    }
  })
})

describe('EventsList — collapsing Upcoming and Recurring', () => {
  it('collapses and reopens a group in place, without a request', async () => {
    const user = userEvent.setup()
    render(<EventsList {...props()} />)

    await user.click(toggle(/^Upcoming/))
    expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'false')
    expect(listOf(/^Upcoming/)).not.toBeVisible()
    expect(screen.queryByRole('heading', { name: 'Dentist' })).toBeNull()

    await user.click(toggle(/^Upcoming/))
    expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('heading', { name: 'Dentist' })).toBeVisible()
    expect(router.replace).not.toHaveBeenCalled()
  })

  it('remembers a collapsed group on this device', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<EventsList {...props()} />)
    await user.click(toggle(/^Recurring/))
    expect(window.localStorage.getItem(`${EVENT_GROUP_STORAGE_PREFIX}recurring`)).toBe('closed')
    unmount()

    render(<EventsList {...props()} />)
    expect(toggle(/^Recurring/)).toHaveAttribute('aria-expanded', 'false')
    expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'true')

    await user.click(toggle(/^Recurring/))
    expect(window.localStorage.getItem(`${EVENT_GROUP_STORAGE_PREFIX}recurring`)).toBeNull()
  })

  it('keeps a state stored before the reorder: each group is keyed by name, not place', () => {
    window.localStorage.setItem(`${EVENT_GROUP_STORAGE_PREFIX}upcoming`, 'closed')
    render(<EventsList {...props()} />)
    expect(toggle(/^Recurring/)).toHaveAttribute('aria-expanded', 'true')
    expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'false')
  })

  it('reads a group stored closed in its first render, with no open-then-closed flash', () => {
    window.localStorage.setItem(`${EVENT_GROUP_STORAGE_PREFIX}upcoming`, 'closed')
    // Upcoming's state as each commit painted it.
    const painted: (string | null)[] = []
    const record = (): void => {
      const upcoming = screen.queryByRole('button', { name: /^Upcoming/ })
      painted.push(upcoming?.getAttribute('aria-expanded') ?? null)
    }
    render(
      <React.Profiler id="list" onRender={record}>
        <EventsList {...props()} />
      </React.Profiler>,
    )
    expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'false')
    expect(toggle(/^Recurring/)).toHaveAttribute('aria-expanded', 'true')
    expect(painted.length).toBeGreaterThan(0)
    expect(painted).not.toContain('true')
  })

  it('renders every group expanded on the server, whatever this device stored', () => {
    window.localStorage.setItem(`${EVENT_GROUP_STORAGE_PREFIX}upcoming`, 'closed')
    const html = renderToString(<EventsList {...props()} />)
    const host = document.createElement('div')
    host.innerHTML = html
    const expanded = [...host.querySelectorAll('h2 button')].map((button) => [
      button.getAttribute('aria-label'),
      button.getAttribute('aria-expanded'),
    ])
    expect(expanded).toEqual([
      ['Recurring, 1', 'true'],
      ['Upcoming, 2', 'true'],
      ['Past, 4', 'false'],
    ])
  })

  it('still collapses when storage is blocked', async () => {
    const blocked = (): never => {
      throw new Error('blocked')
    }
    // happy-dom's localStorage is a proxy: restoreAllMocks does not undo
    // these, so each is restored here or later tests run with storage blocked.
    const spies = [
      vi.spyOn(window.localStorage, 'getItem').mockImplementation(blocked),
      vi.spyOn(window.localStorage, 'setItem').mockImplementation(blocked),
      vi.spyOn(window.localStorage, 'removeItem').mockImplementation(blocked),
    ]
    try {
      const user = userEvent.setup()
      render(<EventsList {...props()} />)
      expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'true')

      await user.click(toggle(/^Upcoming/))
      expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'false')
      await user.click(toggle(/^Upcoming/))
      expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'true')
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})

interface LoadingProps {
  readonly past: boolean
}

describe('EventsList — Past', () => {
  it('is collapsed by default and opens through the URL, keeping the search and filters', async () => {
    const user = userEvent.setup()
    render(<EventsList {...props({}, { q: 'run', tracking: 'tracked' })} />)

    await user.click(toggle(/^Past/))
    expect(router.replace).toHaveBeenCalledWith('/events?q=run&tracking=tracked&past=1', {
      scroll: false,
    })
  })

  it('open, lists its rows and closes through the URL', async () => {
    const user = userEvent.setup()
    const past = {
      rows: [
        eventTableRow({ event: eventActionsRow({ id: 'evt-9', title: 'Checkup' }) }),
        seriesTableRow({ series: seriesActionsRow({ id: 'ser-9', title: 'Course' }) }),
      ],
      count: 2,
    }
    render(<EventsList {...props({ groups: groups({ past }) }, { past: true })} />)
    expect(toggle(/^Past, 2$/)).toHaveAttribute('aria-expanded', 'true')
    const list = screen.getByRole('list', { name: 'Past, 2' })
    expect(within(list).getByRole('heading', { name: 'Checkup' })).toBeVisible()
    expect(within(list).getByRole('heading', { name: 'Course' })).toBeVisible()

    await user.click(toggle(/^Past/))
    expect(router.replace).toHaveBeenCalledWith('/events', { scroll: false })
  })

  it('a second click while the first is on its way closes it again', async () => {
    const user = userEvent.setup()
    // The URL change suspends while Past's rows load, holding the transition pending.
    const never = new Promise<never>(() => undefined)
    function Loading({ past }: LoadingProps): null {
      if (past) React.use(never)
      return null
    }
    function Page(): React.JSX.Element {
      const [past, setPast] = React.useState(false)
      router.replace.mockImplementation((href: string) => setPast(href.includes('past=1')))
      return (
        <React.Suspense>
          <EventsList {...props({}, { past })} />
          <Loading past={past} />
        </React.Suspense>
      )
    }
    render(<Page />)

    await user.click(toggle(/^Past/))
    expect(toggle(/^Past/)).toHaveAttribute('aria-expanded', 'true')
    expect(router.replace).toHaveBeenLastCalledWith('/events?past=1', { scroll: false })

    await user.click(toggle(/^Past/))
    expect(router.replace).toHaveBeenLastCalledWith('/events', { scroll: false })
    expect(toggle(/^Past/)).toHaveAttribute('aria-expanded', 'false')
  })

  it('says it is loading while its rows are on their way', () => {
    render(<EventsList {...props({}, { past: true })} />)
    expect(announced()).toEqual(['Loading past events…'])
    // Placeholder rows stand in for the entries, beside the sr-only sentence.
    const status = screen.getByText('Loading past events…').parentElement
    const rows = [...(status?.querySelectorAll('div') ?? [])]
    expect(rows.length).toBeGreaterThan(1)
    for (const row of rows) expect(row).toHaveClass('h-14', 'bg-border')
  })
})

describe('EventsList — the Past choice (cybond-specs#89)', () => {
  const past = {
    rows: [eventTableRow({ event: eventActionsRow({ id: 'evt-9', title: 'Checkup' }) })],
    count: 1,
  }
  const none = { rows: [], count: 0 }

  it('shows only the Past group, opened, though Recurring was read for merging', () => {
    render(<EventsList {...props({ groups: groups({ past }) }, { type: 'past' })} />)
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1)
    expect(toggle(/^Past, 1$/)).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('heading', { name: 'Checkup' })).toBeVisible()
  })

  it('folds and unfolds Past in place, without a request', async () => {
    const user = userEvent.setup()
    render(<EventsList {...props({ groups: groups({ past }) }, { type: 'past' })} />)
    await user.click(toggle(/^Past/))
    expect(toggle(/^Past/)).toHaveAttribute('aria-expanded', 'false')
    await user.click(toggle(/^Past/))
    expect(toggle(/^Past/)).toHaveAttribute('aria-expanded', 'true')
    expect(router.replace).not.toHaveBeenCalled()
  })

  it('opens Past again when the type is chosen anew', async () => {
    const user = userEvent.setup()
    const shown = (type: EventsView['type']): React.JSX.Element => (
      <EventsList {...props({ groups: groups({ past }) }, { type })} />
    )
    const { rerender } = render(shown('past'))
    await user.click(toggle(/^Past/))
    rerender(shown('all'))
    rerender(shown('past'))
    expect(toggle(/^Past/)).toHaveAttribute('aria-expanded', 'true')
  })

  it('says it is loading while its rows are on their way', () => {
    render(<EventsList {...props({}, { type: 'past' })} />)
    expect(announced()).toEqual(['Loading past events…'])
  })

  it('with nothing past, says so and offers to clear, whatever else there is', () => {
    render(<EventsList {...props({ groups: groups({ past: none }) }, { type: 'past' })} />)
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.getByText('No events match this search and filters.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Clear filters' })).toHaveAttribute('href', '/events')
  })

  it('has no jump links beside the filter row', () => {
    render(<EventsList {...props()} />)
    expect(screen.queryByRole('navigation')).toBeNull()
  })

  it('keeps each group a target for an old #events- address', () => {
    render(<EventsList {...props()} />)
    for (const name of ['events-recurring', 'events-upcoming', 'events-past']) {
      expect(document.getElementById(name)).toHaveClass('scroll-mt-4')
    }
  })

  it.each([
    ['takes an old address to its group the browser did not reach', '#events-upcoming', 0, 1],
    ['leaves a list the browser already moved', '#events-upcoming', 40, 0],
    ['leaves an address that names no group', '#elsewhere', 0, 0],
  ])('%s', (_, hash, scrolled, times) => {
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
    const main = document.body.appendChild(document.createElement('main'))
    main.scrollTop = scrolled
    window.history.replaceState(null, '', `/events${hash}`)
    try {
      render(<EventsList {...props()} />, { container: main })
      expect(scrollIntoView).toHaveBeenCalledTimes(times)
      if (times > 0) expect(scrollIntoView.mock.contexts[0]).toHaveAttribute('id', hash.slice(1))
    } finally {
      window.history.replaceState(null, '', '/')
      scrollIntoView.mockRestore()
      main.remove()
    }
  })
})

describe('EventsList — Upcoming shows its first rows', () => {
  it(`shows the first ${FIRST_UPCOMING_ROWS}, then a button naming how many more`, () => {
    render(
      <EventsList {...props({ groups: groups({ upcoming: { rows: errands(17), count: 17 } }) })} />,
    )
    const list = screen.getByRole('list', { name: 'Upcoming, 17' })
    expect(titlesIn(list)).toEqual(errands(FIRST_UPCOMING_ROWS).map((row) => row.event.title))
    expect(screen.getByRole('button', { name: 'Show 7 more' })).toHaveClass('min-h-11')
  })

  it('reveals the rest in the same order and moves focus into the first revealed row', async () => {
    const user = userEvent.setup()
    render(
      <EventsList {...props({ groups: groups({ upcoming: { rows: errands(17), count: 17 } }) })} />,
    )

    await user.click(screen.getByRole('button', { name: 'Show 7 more' }))

    const list = screen.getByRole('list', { name: 'Upcoming, 17' })
    expect(titlesIn(list)).toEqual(errands(17).map((row) => row.event.title))
    expect(screen.queryByRole('button', { name: /^Show \d+ more$/ })).toBeNull()
    const eleventh = within(list).getAllByRole('listitem')[FIRST_UPCOMING_ROWS]
    expect(eleventh?.contains(document.activeElement)).toBe(true)
  })

  it(`shows no button for ${FIRST_UPCOMING_ROWS} rows or fewer`, () => {
    render(
      <EventsList
        {...props({
          groups: groups({
            upcoming: { rows: errands(FIRST_UPCOMING_ROWS), count: FIRST_UPCOMING_ROWS },
          }),
        })}
      />,
    )
    expect(screen.queryByRole('button', { name: /^Show \d+ more$/ })).toBeNull()
  })

  it('names the hidden matches of a search, never hiding them silently', () => {
    render(
      <EventsList
        {...props(
          { groups: groups({ upcoming: { rows: errands(12), count: 12 } }) },
          { q: 'errand', tracking: 'untracked' },
        )}
      />,
    )
    expect(screen.getByRole('button', { name: 'Show 2 more' })).toBeVisible()
  })

  it('cuts only Upcoming: Recurring and Past show every row they were given', () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      seriesTableRow({ series: seriesActionsRow({ id: `ser-${index}`, title: `Habit ${index}` }) }),
    )
    render(
      <EventsList
        {...props(
          {
            groups: groups({
              recurring: { rows: many, count: 12 },
              past: { rows: many, count: 12 },
            }),
          },
          { past: true },
        )}
      />,
    )
    expect(
      within(screen.getByRole('list', { name: 'Recurring, 12' })).getAllByRole('listitem'),
    ).toHaveLength(12)
    expect(
      within(screen.getByRole('list', { name: 'Past, 12' })).getAllByRole('listitem'),
    ).toHaveLength(12)
  })
})

describe('EventsList — a group longer than it shows', () => {
  it('names how many it shows of how many, and points to search', () => {
    render(
      <EventsList
        {...props({
          groups: groups({ upcoming: { rows: groups().upcoming.rows, count: 340 } }),
        })}
      />,
    )
    const region = listOf(/^Upcoming/)
    expect(region).toHaveTextContent('Showing 2 of 340. Search to narrow the list.')
    expect(listOf(/^Recurring/)).not.toHaveTextContent('Showing')
  })

  it('over the cap, says how many there really are before and after showing the rest', async () => {
    const user = userEvent.setup()
    render(
      <EventsList
        {...props({ groups: groups({ upcoming: { rows: errands(30), count: 340 } }) })}
      />,
    )
    // The button's 20 is not all that is left: the note says so before the press.
    expect(listOf(/^Upcoming/)).toHaveTextContent('Showing 10 of 340. Search to narrow the list.')

    await user.click(screen.getByRole('button', { name: 'Show 20 more' }))
    expect(listOf(/^Upcoming/)).toHaveTextContent('Showing 30 of 340. Search to narrow the list.')
  })

  it('says nothing of a count for a closed Past, whose rows were never read', () => {
    render(<EventsList {...props()} />)
    expect(toggle(/^Past, 4$/)).toHaveAttribute('aria-expanded', 'false')
    expect(listOf(/^Past/)).not.toHaveTextContent('Showing')
  })
})

describe('EventsList — empty', () => {
  it('with nothing at all, invites a first event instead of a list', () => {
    const none = { rows: [], count: 0 }
    render(<EventsList {...props({ groups: { upcoming: none, recurring: none, past: none } })} />)
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.getByText('No events yet')).toBeInTheDocument()
    expect(screen.getByText('Add an event or ask Cy to plan your week.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Plan with Cy' })).toBeInTheDocument()
  })

  it('with nothing matching, says so and links to clear the search and filters', () => {
    const none = { rows: [], count: 0 }
    render(
      <EventsList
        {...props(
          { groups: { upcoming: none, recurring: none, past: none } },
          { q: 'zzz', tracking: 'tracked', past: true },
        )}
      />,
    )
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.getByText('No events match this search and filters.')).toBeInTheDocument()
    expect(screen.getByText('No events match.').parentElement).toHaveAttribute('role', 'status')
    expect(screen.getByRole('link', { name: 'Clear filters' })).toHaveAttribute(
      'href',
      '/events?past=1',
    )
  })
})

describe("EventsList — a series' events (cybond-specs#57)", () => {
  const RUN_ID = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b'
  const SWIM_ID = '9e8d7c6b-5a49-4382-9716-a5b4c3d2e1f0'
  const recurring = {
    rows: [
      seriesTableRow({ series: seriesActionsRow({ id: RUN_ID, title: 'Morning run' }) }),
      seriesTableRow({ series: seriesActionsRow({ id: SWIM_ID, title: 'Evening swim' }) }),
    ],
    count: 2,
  }
  const openRun = { seriesId: RUN_ID, upcoming: SERIES_EVENTS_FIRST, past: SERIES_EVENTS_FIRST }
  const panel = <p>The run&apos;s events</p>

  it('is collapsed by default: each series has its own Events toggle and nothing under it', () => {
    render(<EventsList {...props({ groups: groups({ recurring }) })} />)

    for (const name of [/^Events, Morning run$/, /^Events, Evening swim$/]) {
      expect(toggle(name)).toHaveClass('hover:bg-border/60', 'dark:hover:bg-border')
      expect(toggle(name)).toHaveAttribute('aria-expanded', 'false')
      expect(listOf(name)).not.toBeVisible()
    }
    expect(announced()).toEqual([])
  })

  it('opens through the URL, keeping the search and an open Past', async () => {
    const user = userEvent.setup()
    render(<EventsList {...props({ groups: groups({ recurring }) }, { q: 'run', past: true })} />)

    await user.click(toggle(/^Events, Morning run$/))
    expect(router.replace).toHaveBeenCalledWith(`/events?q=run&past=1&open=${RUN_ID}`, {
      scroll: false,
    })
  })

  it('open, shows the panel it is given under its own entry, and closes through the URL', async () => {
    const user = userEvent.setup()
    render(
      <EventsList
        {...props(
          { groups: groups({ recurring }), openSeries: { seriesId: RUN_ID, panel } },
          { open: openRun },
        )}
      />,
    )

    expect(toggle(/^Events, Morning run$/)).toHaveAttribute('aria-expanded', 'true')
    expect(listOf(/^Events, Morning run$/)).toBeVisible()
    expect(listOf(/^Events, Morning run$/)).toHaveTextContent("The run's events")
    expect(toggle(/^Events, Evening swim$/)).toHaveAttribute('aria-expanded', 'false')
    expect(listOf(/^Events, Evening swim$/)).toBeEmptyDOMElement()

    await user.click(toggle(/^Events, Morning run$/))
    expect(router.replace).toHaveBeenCalledWith('/events', { scroll: false })
  })

  it('opening another series closes the first and starts it from its first events', async () => {
    const user = userEvent.setup()
    render(
      <EventsList
        {...props(
          { groups: groups({ recurring }), openSeries: { seriesId: RUN_ID, panel } },
          { open: { seriesId: RUN_ID, upcoming: 45, past: 25 } },
        )}
      />,
    )

    await user.click(toggle(/^Events, Evening swim$/))
    expect(router.replace).toHaveBeenCalledWith(`/events?open=${SWIM_ID}`, { scroll: false })
  })

  it('stays open when Past opens', async () => {
    const user = userEvent.setup()
    render(
      <EventsList
        {...props(
          { groups: groups({ recurring }), openSeries: { seriesId: RUN_ID, panel } },
          { open: openRun },
        )}
      />,
    )

    await user.click(toggle(/^Past/))
    expect(router.replace).toHaveBeenCalledWith(`/events?past=1&open=${RUN_ID}`, {
      scroll: false,
    })
  })

  it('shows it open at once and says it is loading while its events are on their way', async () => {
    const user = userEvent.setup()
    // The URL change suspends while the events load, holding the transition pending.
    const never = new Promise<never>(() => undefined)
    function Loading({ past }: LoadingProps): null {
      if (past) React.use(never)
      return null
    }
    function Page(): React.JSX.Element {
      const [open, setOpen] = React.useState(false)
      router.replace.mockImplementation((href: string) => setOpen(href.includes('open=')))
      return (
        <React.Suspense>
          <EventsList
            {...props({ groups: groups({ recurring }) }, { open: open ? openRun : null })}
          />
          <Loading past={open} />
        </React.Suspense>
      )
    }
    render(<Page />)
    // Mounted before there is anything to say, so filling it is announced.
    // The list's own region, then one per series.
    const before = screen.getAllByRole('status')
    expect(before).toHaveLength(3)

    await user.click(toggle(/^Events, Morning run$/))
    expect(toggle(/^Events, Morning run$/)).toHaveAttribute('aria-expanded', 'true')
    expect(announced()).toEqual(['Loading events…'])
    expect(before[1]).toHaveTextContent('Loading events…')

    await user.click(toggle(/^Events, Morning run$/))
    expect(router.replace).toHaveBeenLastCalledWith('/events', { scroll: false })
    expect(toggle(/^Events, Morning run$/)).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens nothing for a series id that names none of the entries', () => {
    const foreign = { seriesId: '0a0b0c0d-1e1f-4a2b-8c3d-4e5f6a7b8c9d', upcoming: 5, past: 5 }
    render(<EventsList {...props({ groups: groups({ recurring }) }, { open: foreign })} />)

    expect(toggle(/^Events, Morning run$/)).toHaveAttribute('aria-expanded', 'false')
    expect(toggle(/^Events, Evening swim$/)).toHaveAttribute('aria-expanded', 'false')
    expect(announced()).toEqual([])
  })

  it('keeps each Events toggle a 44px target', () => {
    render(<EventsList {...props({ groups: groups({ recurring }) })} />)

    expect(toggle(/^Events, Morning run$/)).toHaveClass('min-h-11')
  })

  it('has no violations with one series open and one closed, in both themes', async () => {
    const { container } = render(
      <EventsList
        {...props(
          { groups: groups({ recurring }), openSeries: { seriesId: RUN_ID, panel } },
          { open: openRun },
        )}
      />,
    )

    expect(await axe(container)).toHaveNoViolations()
    document.documentElement.className = 'dark'
    try {
      expect(await axe(container)).toHaveNoViolations()
    } finally {
      document.documentElement.className = ''
    }
  })
})

describe('EventsList — axe', () => {
  it('has no violations with groups open and closed', async () => {
    const { container } = render(
      <EventsList
        {...props({ groups: groups({ upcoming: { rows: groups().upcoming.rows, count: 340 } }) })}
      />,
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no violations with Upcoming cut to its first rows', async () => {
    const { container } = render(
      <EventsList {...props({ groups: groups({ upcoming: { rows: errands(12), count: 12 } }) })} />,
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no violations when empty', async () => {
    const none = { rows: [], count: 0 }
    const { container } = render(
      <EventsList
        {...props({ groups: { upcoming: none, recurring: none, past: none } }, { q: 'x' })}
      />,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})

/** What Back or Forward does: the browser is already on the entry when it fires. */
function travel(url: string, state: unknown = null): void {
  window.history.replaceState(state, '', url)
  act(() => {
    window.dispatchEvent(new PopStateEvent('popstate', { state }))
  })
}

describe('EventsList — Back and Forward', () => {
  it('drops a view still on its way: the next change builds on the one shown', async () => {
    const user = userEvent.setup()
    render(<EventsList {...props()} />)
    replaceView(router, { ...DEFAULT_EVENTS_VIEW, type: 'repeating' })

    travel('/events')
    await user.click(toggle(/^Past/))

    expect(router.replace).toHaveBeenLastCalledWith('/events?past=1', { scroll: false })
  })

  it('forgets what was sent once a view lands', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<EventsList {...props()} />)
    replaceView(router, { ...DEFAULT_EVENTS_VIEW, type: 'repeating' })

    rerender(<EventsList {...props()} />)
    await user.click(toggle(/^Past/))

    expect(router.replace).toHaveBeenLastCalledWith('/events?past=1', { scroll: false })
  })
})

describe('EventsList — Clear filters', () => {
  const none = groups({
    upcoming: { rows: [], count: 0 },
    recurring: { rows: [], count: 0 },
    past: { rows: [], count: 0 },
  })
  const link = (): HTMLElement => screen.getByRole('link', { name: 'Clear filters' })

  it('builds on the view still on its way, keeping a sort chosen a moment ago', async () => {
    const user = userEvent.setup()
    render(<EventsList {...props({ groups: none }, { type: 'repeating' })} />)
    replaceView(router, { ...DEFAULT_EVENTS_VIEW, type: 'repeating', sort: 'name' })

    await user.click(link())

    expect(router.replace).toHaveBeenLastCalledWith('/events?sort=name', { scroll: false })
  })

  it('leaves a modified press to the browser', () => {
    render(<EventsList {...props({ groups: none }, { type: 'repeating' })} />)
    fireEvent.click(link(), { ctrlKey: true })
    expect(router.replace).not.toHaveBeenCalled()
  })
})

describe('EventsList — marking an event complete', () => {
  const row = (id: string, title: string, status?: 'completed'): EventListRowData =>
    eventTableRow({ event: eventActionsRow({ id, title, ...(status && { status }) }) })
  const upcoming = (...rows: EventListRowData[]): EventGroupsData['upcoming'] => ({
    rows,
    count: rows.length,
  })
  const none = { rows: [], count: 0 }
  const dentist = row('evt-1', 'Dentist')
  const haircut = row('evt-2', 'Haircut')
  const done = row('evt-1', 'Dentist', 'completed')

  async function complete(
    label: string,
    shown: EventsListProps,
    press: (button: HTMLElement) => unknown = userEvent.setup().click,
  ): Promise<typeof rerenderWith> {
    vi.mocked(updateEvent).mockResolvedValue({ data: { id: 'evt-1' } } as never)
    const view = render(<EventsList {...shown} />)
    await press(screen.getByRole('button', { name: label }))
    await waitFor(() => expect(router.refresh).toHaveBeenCalled())
    function rerenderWith(next: EventsListProps): void {
      view.rerender(<EventsList {...next} />)
    }
    return rerenderWith
  }

  it('keeps focus on the button while it saves and ignores a repeat press', async () => {
    const user = userEvent.setup()
    let settle: () => void = () => undefined
    vi.mocked(updateEvent).mockReturnValue(
      new Promise((resolve) => (settle = () => resolve({ data: { id: 'evt-1' } } as never))),
    )
    render(<EventsList {...props()} />)
    const button = screen.getByRole('button', { name: 'Mark complete: Dentist' })

    await user.click(button)
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'))
    await user.keyboard('{Enter}')

    expect(button).toHaveFocus()
    expect(button).toBeEnabled()
    expect(updateEvent).toHaveBeenCalledTimes(1)
    settle()
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'))
  })

  it('moves focus to the next row and says so when the event leaves', async () => {
    const rerender = await complete('Mark complete: Dentist', props())
    expect(announced()).toContain('Marked Dentist complete.')

    rerender(props({ groups: groups({ upcoming: upcoming(haircut) }) }))

    expect(screen.getByRole('button', { name: 'Mark complete: Haircut' })).toHaveFocus()
  })

  it('moves focus to the previous row when the last one leaves', async () => {
    const rerender = await complete('Mark complete: Haircut', props())

    rerender(props({ groups: groups({ upcoming: upcoming(dentist) }) }))

    expect(screen.getByRole('button', { name: 'Mark complete: Dentist' })).toHaveFocus()
  })

  it('stays in its place in the list when Past shows the event', async () => {
    const shown = props({}, { past: true })
    const rerender = await complete('Mark complete: Dentist', shown)

    rerender(
      props(
        { groups: groups({ upcoming: upcoming(haircut), past: upcoming(done) }) },
        { past: true },
      ),
    )

    expect(screen.getByRole('button', { name: 'Mark complete: Haircut' })).toHaveFocus()
  })

  it('moves no focus after a tap that gave the button none', async () => {
    const rerender = await complete('Mark complete: Dentist', props(), (button) => {
      fireEvent.click(button)
    })
    expect(announced()).toContain('Marked Dentist complete.')

    rerender(props({ groups: groups({ upcoming: upcoming(haircut) }) }))

    expect(document.body).toHaveFocus()
  })

  it('moves focus to a group heading when its group empties', async () => {
    const rerender = await complete(
      'Mark complete: Dentist',
      props({ groups: groups({ upcoming: upcoming(dentist), recurring: none }) }),
    )

    rerender(
      props({ groups: groups({ upcoming: none, recurring: none, past: { rows: [], count: 5 } }) }),
    )

    expect(toggle(/^Past, 5$/)).toHaveFocus()
  })

  it('goes to the next row’s first control when that row has no complete button', async () => {
    const series = seriesTableRow()
    const rerender = await complete(
      'Mark complete: Dentist',
      props(
        { groups: groups({ upcoming: none, past: { rows: [dentist, series], count: 2 } }) },
        { past: true },
      ),
    )

    rerender(
      props(
        { groups: groups({ upcoming: none, past: { rows: [series], count: 1 } }) },
        { past: true },
      ),
    )

    expect(document.activeElement?.closest('li')).not.toBeNull()
  })

  it('announces a return to pending and leaves focus the person has moved', async () => {
    const rerender = await complete(
      'Mark pending: Dentist',
      props({ groups: groups({ past: upcoming(done) }) }, { past: true }),
    )
    expect(announced()).toContain('Marked Dentist pending.')
    const elsewhere = toggle(/^Recurring/)
    act(() => elsewhere.focus())

    rerender(props({ groups: groups({ past: none }) }))

    expect(elsewhere).toHaveFocus()
  })

  it('takes no focus on a later refresh that no completion asked for', async () => {
    const rerender = await complete('Mark complete: Dentist', props())
    rerender(props({ groups: groups({ upcoming: upcoming(haircut) }) }))
    act(() => (document.activeElement as HTMLElement).blur())

    rerender(props({ groups: groups({ upcoming: upcoming(haircut) }) }))

    expect(document.body).toHaveFocus()
  })
})

describe('EventsList — announcing no matches', () => {
  it('fills a region that was mounted while there were matches', () => {
    const none = { rows: [], count: 0 }
    const some = { rows: [seriesTableRow()], count: 1 }
    const view = render(
      <EventsList {...props({ groups: { upcoming: none, recurring: some, past: none } })} />,
    )
    const region = view.container.querySelector('[data-no-match-announcer]')!
    expect(region).toBeEmptyDOMElement()
    view.rerender(
      <EventsList
        {...props({ groups: { upcoming: none, recurring: none, past: none } }, { q: 'zzz' })}
      />,
    )
    expect(view.container.querySelector('[data-no-match-announcer]')).toBe(region)
    expect(region).toHaveTextContent('No events match.')

    // One empty search after another: a new node, so it is read out again.
    const first = region.firstChild
    const nothing = { upcoming: none, recurring: none, past: none }
    view.rerender(<EventsList {...props({ groups: nothing }, { q: 'zzz' })} />)
    expect(region.firstChild).toBe(first)
    view.rerender(<EventsList {...props({ groups: nothing }, { q: 'zzzz' })} />)
    expect(region).toHaveTextContent(/^No events match\.$/)
    expect(region.firstChild).not.toBe(first)
  })
})

describe('EventsList — deleting from a row', () => {
  const row = (id: string, title: string): EventListRowData =>
    eventTableRow({ event: eventActionsRow({ id, title }) })
  const rowsOf = (...rows: EventListRowData[]): EventGroupsData['upcoming'] => ({
    rows,
    count: rows.length,
  })
  const none = { rows: [], count: 0 }
  const dentist = row('evt-1', 'Dentist')
  const haircut = row('evt-2', 'Haircut')

  async function remove(label: string): Promise<(next: EventsListProps) => void> {
    const user = userEvent.setup()
    vi.mocked(deleteEvent).mockResolvedValue({ data: { id: 'evt-1' } } as never)
    const view = render(<EventsList {...props()} />)
    await user.click(screen.getByRole('button', { name: label }))
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => expect(router.refresh).toHaveBeenCalled())
    return (next) => view.rerender(<EventsList {...next} />)
  }

  it('keeps focus on Delete while the delete runs, without disabling it', async () => {
    const user = userEvent.setup()
    let settle: () => void = () => undefined
    vi.mocked(deleteEvent).mockReturnValue(
      new Promise((resolve) => (settle = () => resolve({ data: { id: 'evt-1' } } as never))),
    )
    render(<EventsList {...props()} />)
    const button = screen.getByRole('button', { name: 'Delete event: Dentist' })

    await user.click(button)
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }))

    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'))
    expect(button).toBeEnabled()
    await waitFor(() => expect(button).toHaveFocus())
    await act(async () => settle())
  })

  it.each([
    ['event', 'Delete event: Dentist', 'Confirm delete', deleteEvent],
    [
      'series',
      `Delete series: ${seriesTableRow().series.title}`,
      'Delete future events too',
      deleteSeries,
    ],
  ])(
    'keeps the list and focus on Delete when the %s delete gets no answer',
    async (kind, label, confirm, send) => {
      const user = userEvent.setup()
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
      vi.mocked(send).mockRejectedValue(new TypeError('Failed to fetch'))
      const { rerender } = render(<EventsList {...props()} />)
      const button = screen.getByRole('button', { name: label })

      await user.click(button)
      await user.click(await screen.findByRole('button', { name: confirm }))

      await waitFor(() => expect(router.refresh).toHaveBeenCalled())
      expect(screen.getByRole('button', { name: label })).toBe(button)
      await waitFor(() => expect(button).toHaveFocus())
      expect(announced()).toEqual([])

      // The server had deleted it after all: the catch-up takes the row.
      const gone = kind === 'event' ? { upcoming: rowsOf(haircut) } : { recurring: none }
      rerender(<EventsList {...props({ groups: groups(gone) })} />)

      if (kind === 'event') {
        expect(screen.getByRole('button', { name: 'Mark complete: Haircut' })).toHaveFocus()
      } else expect(toggle(/^Upcoming/)).toHaveFocus()
      expect(announced()).toEqual([])
      vi.unstubAllGlobals()
    },
  )

  it('moves no focus when nothing held it and an unanswered delete took the row', async () => {
    const user = userEvent.setup()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
    let fail: () => void = () => undefined
    vi.mocked(deleteEvent).mockReturnValue(
      new Promise((_done, refuse) => (fail = () => refuse(new TypeError('Failed to fetch')))),
    )
    const { rerender } = render(<EventsList {...props()} />)
    const button = screen.getByRole('button', { name: 'Delete event: Dentist' })
    // As a tap in a browser that focuses no button.
    fireEvent.click(button)
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(document.body).toHaveFocus())

    await act(async () => fail())
    await waitFor(() => expect(router.refresh).toHaveBeenCalled())
    rerender(<EventsList {...props({ groups: groups({ upcoming: rowsOf(haircut) }) })} />)

    expect(document.body).toHaveFocus()
    vi.unstubAllGlobals()
  })

  it('moves focus to the next row and announces the delete', async () => {
    const rerender = await remove('Delete event: Dentist')
    expect(announced()).toContain('Deleted Dentist.')

    rerender(props({ groups: groups({ upcoming: rowsOf(haircut) }) }))

    expect(screen.getByRole('button', { name: 'Mark complete: Haircut' })).toHaveFocus()
  })

  it('moves focus to the previous row when the last one is deleted', async () => {
    const rerender = await remove('Delete event: Haircut')

    rerender(props({ groups: groups({ upcoming: rowsOf(dentist) }) }))

    expect(screen.getByRole('button', { name: 'Mark complete: Dentist' })).toHaveFocus()
  })

  it('moves focus to another group heading when its group is gone', async () => {
    const rerender = await remove('Delete event: Dentist')

    rerender(props({ groups: groups({ upcoming: none }) }))

    expect(toggle(/^Recurring/)).toHaveFocus()
  })

  it('moves focus to the empty panel and keeps the announcement when nothing is left', async () => {
    const rerender = await remove('Delete event: Dentist')
    const region = screen
      .getAllByRole('status')
      .find((node) => node.textContent === 'Deleted Dentist.')

    rerender(props({ groups: { upcoming: none, recurring: none, past: none } }))

    expect(region).toBeInTheDocument()
    expect(document.activeElement).toContainElement(screen.getByText('No events yet'))
  })

  it.each([
    ['the search', { q: 'zzz' }],
    ['the type filter', { type: 'repeating' }],
    ['the tracking filter', { tracking: 'tracked' }],
  ] as const)('stops saying what was deleted once %s changes', async (_name, filter) => {
    const rerender = await remove('Delete event: Dentist')
    const region = document.querySelector('[data-no-match-announcer]')!
    const nothing = { upcoming: none, recurring: none, past: none }

    rerender(props({ groups: groups(nothing) }, filter))
    expect(region.textContent).toBe('No events match.')

    // Nor does it come back with the old view.
    rerender(props())
    expect(region.textContent).toBe('')
  })

  it('moves focus on and announces after a series is deleted', async () => {
    const user = userEvent.setup()
    vi.mocked(deleteSeries).mockResolvedValue({ data: {} } as never)
    const { rerender } = render(<EventsList {...props()} />)
    const [series] = groups().recurring.rows
    const title = series!.kind === 'series' ? series!.series.title : ''

    await user.click(screen.getByRole('button', { name: `Delete series: ${title}` }))
    await user.click(await screen.findByRole('button', { name: 'Delete future events too' }))
    await waitFor(() => expect(router.refresh).toHaveBeenCalled())
    expect(announced()).toContain(`Deleted ${title}.`)
    rerender(<EventsList {...props({ groups: groups({ recurring: none }) })} />)

    expect(toggle(/^Upcoming/)).toHaveFocus()
  })

  it.each([
    ['the list', props()],
    [
      'the empty state',
      props(
        {
          groups: {
            upcoming: { rows: [], count: 0 },
            recurring: { rows: [], count: 0 },
            past: { rows: [], count: 0 },
          },
        },
        { q: 'zzz' },
      ),
    ],
  ])('keeps the hidden status line first in %s', (_state, given) => {
    const { container } = render(<EventsList {...given} />)

    const first = container.firstElementChild!.firstElementChild!

    expect(first).toHaveAttribute('data-no-match-announcer')
    expect(first).toHaveAttribute('role', 'status')
    expect(first).toHaveClass('sr-only')
  })
})

// cybond-specs#87: "Show it" ends with the new row on screen, whatever was set.
describe('EventsList — showing a row just added', () => {
  const scrolled = vi.fn()
  const LAST = 'event-evt-e12'

  beforeEach(() => {
    scrolled.mockClear()
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled(this.querySelector('h3')?.textContent)
    })
  })

  function upcoming(n: number): EventGroupsData {
    return groups({ upcoming: { rows: errands(n), count: n } })
  }

  function expectOnScreen(title: string): void {
    const heading = screen.getByRole('heading', { level: 3, name: title })
    expect(heading).toBeVisible()
    expect(scrolled).toHaveBeenLastCalledWith(title)
    expect(heading.closest('li')).toContainElement(document.activeElement as HTMLElement)
  }

  it('opens the rows behind "Show N more" when the row is one of them', () => {
    render(<EventsList {...props({ groups: upcoming(12) }, { q: 'Errand', past: true })} />)

    act(() => showRow({ key: LAST, q: 'Errand' }))

    expectOnScreen('Errand 12')
  })

  it('leaves the rest behind the button when the row is in the first ones', () => {
    render(<EventsList {...props({ groups: upcoming(12) }, { q: 'Errand' })} />)

    act(() => showRow({ key: 'event-evt-e02', q: 'Errand' }))

    expectOnScreen('Errand 02')
    expect(screen.getByRole('button', { name: 'Show 2 more' })).toBeInTheDocument()
  })

  it('waits for the view to be the search before moving anything', () => {
    const { rerender } = render(<EventsList {...props({ groups: upcoming(12) })} />)

    act(() => showRow({ key: LAST, q: 'Errand' }))
    expect(scrolled).not.toHaveBeenCalled()

    rerender(<EventsList {...props({ groups: upcoming(12) }, { q: 'Errand' })} />)
    expectOnScreen('Errand 12')
  })

  it('waits for the row when the rows are not read yet', () => {
    const view = { q: 'Errand' }
    const { rerender } = render(<EventsList {...props({ groups: upcoming(2) }, view)} />)

    act(() => showRow({ key: LAST, q: 'Errand' }))
    expect(scrolled).not.toHaveBeenCalled()

    rerender(<EventsList {...props({ groups: upcoming(12) }, view)} />)
    expectOnScreen('Errand 12')
  })

  it('opens a folded group for it without changing what this device remembers', async () => {
    const user = userEvent.setup()
    const key = `${EVENT_GROUP_STORAGE_PREFIX}upcoming`
    window.localStorage.setItem(key, 'closed')
    const view = { q: 'Errand' }
    const { rerender } = render(<EventsList {...props({ groups: upcoming(3) }, view)} />)

    act(() => showRow({ key: 'event-evt-e03', q: 'Errand' }))

    expectOnScreen('Errand 03')
    expect(window.localStorage.getItem(key)).toBe('closed')
    // Still open after a refresh of the same search, folded again after it.
    rerender(<EventsList {...props({ groups: upcoming(3) }, view)} />)
    expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'true')
    rerender(<EventsList {...props({ groups: upcoming(3) })} />)
    expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'false')
    await user.click(toggle(/^Upcoming/))
    expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'true')
  })

  it('folds a group it opened at one press, as any open group', async () => {
    const user = userEvent.setup()
    window.localStorage.setItem(`${EVENT_GROUP_STORAGE_PREFIX}upcoming`, 'closed')
    render(<EventsList {...props({ groups: upcoming(3) }, { q: 'Errand' })} />)
    act(() => showRow({ key: 'event-evt-e03', q: 'Errand' }))

    await user.click(toggle(/^Upcoming/))

    expect(toggle(/^Upcoming/)).toHaveAttribute('aria-expanded', 'false')
  })

  it('finds a series in a folded Recurring group', () => {
    window.localStorage.setItem(`${EVENT_GROUP_STORAGE_PREFIX}recurring`, 'closed')
    const row = seriesTableRow()
    if (row.kind !== 'series') throw new Error('not a series row')
    render(<EventsList {...props({}, { q: 'run' })} />)

    act(() => showRow({ key: `series-${row.series.id}`, q: 'run' }))

    expectOnScreen('Morning run')
  })

  it('finds one that has ended under an open Past', () => {
    const past = { rows: errands(1), count: 1 }
    const data = groups({ upcoming: { rows: [], count: 0 }, past })
    render(<EventsList {...props({ groups: data }, { q: 'Errand', past: true })} />)

    act(() => showRow({ key: 'event-evt-e01', q: 'Errand' }))

    expectOnScreen('Errand 01')
  })

  it('moves once: a later refresh leaves the page where it is', () => {
    const view = { q: 'Errand' }
    const { rerender } = render(<EventsList {...props({ groups: upcoming(3) }, view)} />)
    act(() => showRow({ key: 'event-evt-e03', q: 'Errand' }))

    rerender(<EventsList {...props({ groups: upcoming(4) }, view)} />)

    expect(scrolled).toHaveBeenCalledOnce()
  })
})
