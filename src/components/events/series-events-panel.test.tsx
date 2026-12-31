import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_EVENTS_VIEW,
  SERIES_EVENTS_FIRST,
  SERIES_EVENTS_MAX,
  SERIES_EVENTS_STEP,
  type EventsView,
  type SeriesOpen,
} from '@/lib/events-view'
import type { SeriesEventItem, SeriesEventsData } from '@/server/queries/series-events'
import { SeriesEventsPanel, type SeriesEventsPanelProps } from './series-events-panel'
import type { TakeOutOfSeriesButtonProps } from './take-out-of-series'

vi.mock('./take-out-of-series', () => ({
  TakeOutOfSeriesButton: (props: TakeOutOfSeriesButtonProps) => (
    <button data-props={JSON.stringify(props)}>Take out of series</button>
  ),
}))

const SERIES_ID = '6c1d9e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f'
const OPEN: SeriesOpen = {
  seriesId: SERIES_ID,
  upcoming: SERIES_EVENTS_FIRST,
  past: SERIES_EVENTS_FIRST,
}

const SERIES_TITLE = 'Evening swim'

function item(patch: Partial<SeriesEventItem> & Pick<SeriesEventItem, 'id'>): SeriesEventItem {
  return {
    title: SERIES_TITLE,
    startAt: new Date('2026-03-05T18:30:00.000Z'),
    endAt: null,
    allDay: false,
    status: 'pending',
    checkIn: null,
    added: false,
    ...patch,
  }
}

function data(patch: Partial<SeriesEventsData> = {}): SeriesEventsData {
  return {
    seriesId: SERIES_ID,
    title: SERIES_TITLE,
    days: [],
    upcoming: {
      count: 1,
      events: [item({ id: 'up-1', startAt: new Date('2026-03-05T18:30:00.000Z') })],
    },
    past: {
      count: 2,
      events: [
        item({
          id: 'past-1',
          startAt: new Date('2026-03-03T18:30:00.000Z'),
          status: 'completed',
          checkIn: 'did',
        }),
        item({ id: 'past-2', startAt: new Date('2026-02-28T18:30:00.000Z'), checkIn: 'didnt' }),
      ],
    },
    ...patch,
  }
}

function props(
  patch: Partial<SeriesEventsPanelProps> = {},
  view: Partial<EventsView> = {},
): SeriesEventsPanelProps {
  return {
    data: data(),
    view: { ...DEFAULT_EVENTS_VIEW, open: OPEN, ...view },
    use24h: false,
    timeZone: 'America/New_York',
    now: new Date('2026-03-04T12:00:00.000Z'),
    ...patch,
  }
}

function listNamed(name: string): HTMLElement {
  return screen.getByRole('list', { name })
}

afterEach(() => {
  document.documentElement.className = ''
})

describe('SeriesEventsPanel', () => {
  it('dates an all-day event made in another zone by its own day', () => {
    render(
      <SeriesEventsPanel
        {...props({
          timeZone: 'America/Chicago',
          data: data({
            upcoming: {
              count: 1,
              events: [
                // March 9 in New York.
                item({
                  id: 'up-1',
                  startAt: new Date('2026-03-09T04:00:00.000Z'),
                  endAt: new Date('2026-03-10T03:59:00.000Z'),
                  allDay: true,
                }),
              ],
            },
          }),
        })}
      />,
    )
    expect(within(listNamed('Upcoming')).getByRole('link')).toHaveTextContent(
      'Mon, Mar 9 · All day',
    )
  })

  it('lists upcoming events, then past ones, each under its own heading', () => {
    render(<SeriesEventsPanel {...props()} />)

    expect(
      screen.getAllByRole('heading', { level: 4 }).map((heading) => heading.textContent),
    ).toEqual(['Upcoming', 'Past'])
    expect(within(listNamed('Upcoming')).getAllByRole('listitem')).toHaveLength(1)
    expect(within(listNamed('Past')).getAllByRole('listitem')).toHaveLength(2)
  })

  it("links each event to its session page, named by its start in the viewer's zone", () => {
    render(<SeriesEventsPanel {...props()} />)

    const upcoming = within(listNamed('Upcoming')).getByRole('link')
    expect(upcoming).toHaveAccessibleName('Thu, Mar 5, 1:30 PM')
    expect(upcoming).toHaveAttribute('href', '/sessions/up-1')
    const past = within(listNamed('Past'))
      .getAllByRole('link')
      .map((link) => [link.textContent, link.getAttribute('href')])
    expect(past).toEqual([
      ['Tue, Mar 3, 1:30 PM', '/sessions/past-1'],
      ['Sat, Feb 28, 1:30 PM', '/sessions/past-2'],
    ])
  })

  it('says whether each event is done and what its check-in answered', () => {
    render(<SeriesEventsPanel {...props()} />)

    const [upcoming] = within(listNamed('Upcoming')).getAllByRole('listitem')
    expect(upcoming).toHaveTextContent('Not done')
    expect(upcoming).toHaveTextContent('No check-in')
    const [done, skipped] = within(listNamed('Past')).getAllByRole('listitem')
    expect(done).toHaveTextContent(/Done/)
    expect(done).toHaveTextContent('Checked in: Did it')
    expect(skipped).toHaveTextContent('Not done')
    expect(skipped).toHaveTextContent("Checked in: Didn't")
  })

  it('names only an event that no longer carries the series title', () => {
    render(
      <SeriesEventsPanel
        {...props({
          data: data({
            upcoming: { count: 1, events: [item({ id: 'up-1', title: 'Open water swim' })] },
          }),
        })}
      />,
    )

    expect(within(listNamed('Upcoming')).getByRole('listitem')).toHaveTextContent('Open water swim')
    for (const entry of within(listNamed('Past')).getAllByRole('listitem')) {
      expect(entry).not.toHaveTextContent(SERIES_TITLE)
    }
  })

  it('prints 24-hour times, an all-day date and an event with no time', () => {
    render(
      <SeriesEventsPanel
        {...props({
          use24h: true,
          data: data({
            upcoming: {
              count: 2,
              events: [
                item({ id: 'up-1', startAt: new Date('2026-03-05T18:30:00.000Z') }),
                item({ id: 'up-2', startAt: null }),
              ],
            },
            past: {
              count: 1,
              events: [
                item({ id: 'past-1', startAt: new Date('2026-03-01T05:00:00.000Z'), allDay: true }),
              ],
            },
          }),
        })}
      />,
    )

    expect(
      within(listNamed('Upcoming'))
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['Thu, Mar 5, 13:30', 'No time set'])
    expect(within(listNamed('Past')).getByRole('link')).toHaveTextContent('Sun, Mar 1 · All day')
  })

  it("adds the year to a start outside the current one, in the viewer's zone", () => {
    render(
      <SeriesEventsPanel
        {...props({
          // Already 2027 in UTC, still Dec 31, 2026 for this viewer.
          now: new Date('2027-01-01T02:00:00.000Z'),
          data: data({
            upcoming: {
              count: 2,
              events: [
                item({ id: 'up-1', startAt: new Date('2027-01-01T04:00:00.000Z') }),
                item({ id: 'up-2', startAt: new Date('2027-01-01T18:30:00.000Z') }),
              ],
            },
            past: {
              count: 1,
              events: [
                item({ id: 'past-1', startAt: new Date('2025-03-01T05:00:00.000Z'), allDay: true }),
              ],
            },
          }),
        })}
      />,
    )

    expect(
      within(listNamed('Upcoming'))
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['Thu, Dec 31, 11:00 PM', 'Fri, Jan 1, 2027, 1:30 PM'])
    expect(within(listNamed('Past')).getByRole('link')).toHaveTextContent(
      'Sat, Mar 1, 2025 · All day',
    )
  })

  it('says so when the series has no events at all', () => {
    render(
      <SeriesEventsPanel
        {...props({
          data: data({ upcoming: { count: 0, events: [] }, past: { count: 0, events: [] } }),
        })}
      />,
    )

    expect(screen.getByText('No events in this series yet.')).toBeInTheDocument()
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.queryByRole('heading')).toBeNull()
  })

  const DAYS = [
    { weekday: 2, slot: 0, title: 'Laps', startMinutes: 420, durationMin: 30 },
    { weekday: 2, slot: 1, title: 'Drills', startMinutes: 1080, durationMin: 45 },
  ]

  it('lists the days first, one line per time, under their own heading', () => {
    render(<SeriesEventsPanel {...props({ data: data({ days: DAYS }) })} />)

    expect(
      screen.getAllByRole('heading', { level: 4 }).map((heading) => heading.textContent),
    ).toEqual(['Days', 'Upcoming', 'Past'])
    expect(
      within(listNamed('Days'))
        .getAllByRole('listitem')
        .map((line) => line.textContent),
    ).toEqual(['Tuesday: Laps, 7:00 AM · 30m', 'Tuesday: Drills, 6:00 PM · 45m'])
  })

  it('prints the days on the 24-hour clock, and keeps them for a series with no events', () => {
    render(
      <SeriesEventsPanel
        {...props({
          use24h: true,
          data: data({
            days: DAYS,
            upcoming: { count: 0, events: [] },
            past: { count: 0, events: [] },
          }),
        })}
      />,
    )

    expect(within(listNamed('Days')).getByText('Tuesday: Drills, 18:00 · 45m')).toBeInTheDocument()
    expect(screen.getByText('No events in this series yet.')).toBeInTheDocument()
  })

  it('renders nothing when the view has no series open', () => {
    const { container } = render(<SeriesEventsPanel {...props({}, { open: null })} />)

    expect(container).toBeEmptyDOMElement()
  })

  it('says so when one direction is empty', () => {
    render(<SeriesEventsPanel {...props({ data: data({ upcoming: { count: 0, events: [] } }) })} />)

    expect(screen.getByText('No upcoming events.')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Upcoming' })).toBeNull()
    expect(listNamed('Past')).toBeInTheDocument()
  })

  it('offers the next twenty in a direction, keeping the rest of the view', () => {
    const many = Array.from({ length: SERIES_EVENTS_FIRST }, (_, index) =>
      item({ id: `past-${index}` }),
    )
    render(
      <SeriesEventsPanel
        {...props(
          { data: data({ past: { count: 40, events: many } }) },
          { past: true, q: 'swim', open: { ...OPEN, upcoming: 25 } },
        )}
      />,
    )

    const more = screen.getByRole('link', { name: `Show ${SERIES_EVENTS_STEP} more past events` })
    expect(more).toHaveAttribute(
      'href',
      `/events?q=swim&past=1&open=${SERIES_ID}&openUpcoming=25&openPast=${SERIES_EVENTS_FIRST + SERIES_EVENTS_STEP}`,
    )
    // Everything upcoming is already listed.
    expect(screen.queryByRole('link', { name: /more upcoming/ })).toBeNull()
  })

  it('names only what is left when fewer than twenty remain', () => {
    const shown = Array.from({ length: SERIES_EVENTS_FIRST }, (_, index) =>
      item({ id: `up-${index}` }),
    )
    render(
      <SeriesEventsPanel {...props({ data: data({ upcoming: { count: 8, events: shown } }) })} />,
    )

    expect(screen.getByRole('link', { name: 'Show 3 more upcoming events' })).toHaveAttribute(
      'href',
      `/events?open=${SERIES_ID}&openUpcoming=${SERIES_EVENTS_FIRST + SERIES_EVENTS_STEP}`,
    )
  })

  it('stops at the named max and says how many it shows', () => {
    const shown = Array.from({ length: SERIES_EVENTS_MAX }, (_, index) =>
      item({ id: `up-${index}` }),
    )
    render(
      <SeriesEventsPanel
        {...props(
          { data: data({ upcoming: { count: 340, events: shown } }) },
          { open: { ...OPEN, upcoming: SERIES_EVENTS_MAX } },
        )}
      />,
    )

    expect(screen.queryByRole('link', { name: /more upcoming/ })).toBeNull()
    expect(screen.getByText(`Showing ${SERIES_EVENTS_MAX} of 340 upcoming events.`)).toBeVisible()
  })

  it('never offers past the max, even one step short of it', () => {
    const shown = Array.from({ length: 190 }, (_, index) => item({ id: `up-${index}` }))
    render(
      <SeriesEventsPanel
        {...props(
          { data: data({ upcoming: { count: 340, events: shown } }) },
          { open: { ...OPEN, upcoming: 190 } },
        )}
      />,
    )

    expect(screen.getByRole('link', { name: 'Show 10 more upcoming events' })).toHaveAttribute(
      'href',
      `/events?open=${SERIES_ID}&openUpcoming=${SERIES_EVENTS_MAX}`,
    )
  })

  it('has no axe violations in either theme, with lists, an empty direction and Show more', async () => {
    const many = Array.from({ length: SERIES_EVENTS_FIRST }, (_, index) =>
      item({ id: `past-${index}`, checkIn: index % 2 === 0 ? 'did' : null }),
    )
    const { container } = render(
      <ul>
        <li>
          <SeriesEventsPanel
            {...props({
              data: data({
                days: DAYS,
                upcoming: { count: 0, events: [] },
                past: { count: 30, events: many },
              }),
            })}
          />
        </li>
      </ul>,
    )
    expect(await axe(container)).toHaveNoViolations()
    document.documentElement.className = 'dark'
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('an event added to the series', () => {
  it('is marked and can be taken out; the series’ own events are not', () => {
    const upcoming = {
      count: 2,
      events: [item({ id: 'up-1' }), item({ id: 'up-2', title: 'Harbour swim', added: true })],
    }
    render(<SeriesEventsPanel {...props({ data: data({ upcoming }) })} />)

    const [own, added] = within(listNamed('Upcoming')).getAllByRole('listitem')
    expect(within(own!).queryByText('Added')).toBeNull()
    expect(within(own!).queryByRole('button')).toBeNull()
    expect(within(added!).getByText('Added')).toBeInTheDocument()
    expect(JSON.parse(within(added!).getByRole('button').dataset.props!)).toEqual({
      eventId: 'up-2',
      title: 'Harbour swim',
      seriesTitle: SERIES_TITLE,
    })
  })
})
