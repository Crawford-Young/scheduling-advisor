import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_EVENTS_VIEW, type EventsView } from '@/lib/events-view'
import {
  eventActionsRow,
  eventTableRow,
  seriesActionsRow,
  seriesTableRow,
} from '../../../tests/mocks/events-table-fixtures'
import type { EventGroupsData } from './event-table-rows'
import {
  EVENT_GROUP_STORAGE_PREFIX,
  EventsList,
  resetEventGroupsForTests,
  type EventsListProps,
} from './events-list'

const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ ...router, push: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock('@/server/actions/series', () => ({
  updateSeries: vi.fn(),
  deleteSeries: vi.fn(),
}))
vi.mock('@/server/actions/events', () => ({
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))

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

function toggle(name: RegExp): HTMLElement {
  return screen.getByRole('button', { name })
}

function listOf(name: RegExp): HTMLElement {
  const controls = toggle(name).getAttribute('aria-controls')
  const region = controls === null ? null : document.getElementById(controls)
  if (region === null) throw new Error(`no region for ${String(name)}`)
  return region
}

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  resetEventGroupsForTests()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('EventsList — groups', () => {
  it('lists Upcoming, Recurring and Past in that order, each an h2 toggle naming its count', () => {
    render(<EventsList {...props()} />)
    const headings = screen.getAllByRole('heading', { level: 2 })
    // Each heading holds one toggle, named by its own label.
    const names = headings.map((heading) =>
      within(heading).getByRole('button').getAttribute('aria-label'),
    )
    expect(names).toEqual(['Upcoming, 2', 'Recurring, 1', 'Past, 4'])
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
    expect(within(upcoming).getAllByText('One-off · Dec 10, 12:00 AM')).toHaveLength(2)
    const recurring = screen.getByRole('list', { name: 'Recurring, 1' })
    expect(within(recurring).getByText('Next Dec 9, 4:00 PM')).toBeVisible()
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
      ['Upcoming, 2', 'true'],
      ['Recurring, 1', 'true'],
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
    expect(screen.getByRole('status')).toHaveTextContent('Loading past events…')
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
    expect(screen.getByRole('link', { name: 'Clear filters' })).toHaveAttribute(
      'href',
      '/events?past=1',
    )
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
