import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import {
  HabitList,
  OneOffEventList,
  SeriesList,
  type HabitRow,
  type OneOffEventRow,
  type StandaloneSeriesRow,
} from './habit-list'
import type { SeriesActionsRow } from './use-row-actions'

const refreshMock = vi.fn()
const toastErrorMock = vi.fn()

// Pin TZ so next-event/when formatting is deterministic across machines/CI.
const ORIGINAL_TZ = process.env.TZ
beforeAll(() => {
  process.env.TZ = 'America/New_York'
})
afterAll(() => {
  process.env.TZ = ORIGINAL_TZ
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock }),
}))

vi.mock('@/server/actions/events', () => ({
  updateEvent: vi.fn().mockResolvedValue({ data: {} }),
  deleteEvent: vi.fn().mockResolvedValue({ data: { success: true } }),
}))

const updateSeriesMock = vi.fn().mockResolvedValue({ data: {} })
const deleteSeriesMock = vi.fn().mockResolvedValue({ data: { success: true } })

vi.mock('@/server/actions/series', () => ({
  updateSeries: (input: unknown) => updateSeriesMock(input),
  deleteSeries: (input: unknown) => deleteSeriesMock(input),
}))

// Keep the real @/lib/ui (Progress, Badge, Button) but stub
// toast and surface the dialogs' data props so seeding/deep-link contracts show.
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
}))

vi.mock('@/components/forms/event-form-dialog', () => ({
  EventFormDialog: ({
    open,
    initialValues,
    showRecurrence,
    shareDetailsByDefault,
  }: {
    open: boolean
    initialValues?: { title?: string }
    showRecurrence?: boolean
    shareDetailsByDefault?: boolean
  }) =>
    open ? (
      <div
        role="dialog"
        aria-label="event-form"
        data-initial-title={initialValues?.title}
        data-show-recurrence={String(showRecurrence ?? 'default')}
        data-share-details-by-default={String(shareDetailsByDefault ?? 'default')}
      />
    ) : null,
}))

function makeSeriesActionsRow(over: Partial<SeriesActionsRow> = {}): SeriesActionsRow {
  return {
    id: 'series-1',
    title: 'Stretch',
    description: 'daily notes',
    location: 'Home',
    color: '#22c55e',
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: true,
    weeklyTarget: 3,
    fixed: false,
    freq: 'weekly',
    weekdays: [1, 3, 5],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 540,
    durationMin: 30,
    until: null,
    details: [],
    remindMinutesBefore: null,
    ...over,
  }
}

function makeSeriesHabit(
  over: Partial<SeriesActionsRow> = {},
  fit: { completedThisWeek?: number; nextEventIso?: string | null } = {},
): HabitRow {
  const series = makeSeriesActionsRow(over)
  return {
    series,
    completedThisWeek: fit.completedThisWeek ?? 2,
    weeklyTarget: series.weeklyTarget,
    nextEventIso: fit.nextEventIso === undefined ? '2026-07-02T20:00:00.000Z' : fit.nextEventIso,
  }
}

function makeEventRow(over: Partial<OneOffEventRow> = {}): OneOffEventRow {
  return {
    id: 'evt-1',
    title: 'Dentist',
    startAt: '2026-07-02T20:00:00.000Z',
    endAt: '2026-07-02T21:00:00.000Z',
    allDay: false,
    color: '#ef4444',
    location: 'Clinic',
    description: 'checkup',
    status: 'pending',
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    fixed: false,
    details: [],
    remindMinutesBefore: null,
    ...over,
  }
}

function makeStandaloneSeriesRow(over: Partial<StandaloneSeriesRow> = {}): StandaloneSeriesRow {
  return {
    ...makeSeriesActionsRow(),
    nextOccurrenceIso: '2026-07-06T13:00:00.000Z',
    ...over,
  }
}

describe('HabitList', () => {
  beforeEach(() => {
    refreshMock.mockClear()
    toastErrorMock.mockClear()
  })

  it('renders a series habit: title, color dot, pattern label', () => {
    render(<HabitList items={[makeSeriesHabit()]} />)
    expect(screen.getByText('Stretch')).toBeInTheDocument()
    expect(document.querySelector('[data-color="#22c55e"]')).toBeInTheDocument()
    expect(screen.getByText('Mon/Wed/Fri · 9:00 AM · 30m')).toBeInTheDocument()
  })

  it('marks a fixed habit with the lock, named "Fixed", beside its title', () => {
    render(<HabitList items={[makeSeriesHabit({ fixed: true })]} />)
    const titleCell = screen.getByText('Stretch').closest('li')!
    expect(within(titleCell).getByRole('img', { name: 'Fixed' })).toBeInTheDocument()
  })

  it('shows no lock on a habit that is not fixed', () => {
    render(<HabitList items={[makeSeriesHabit()]} />)
    expect(screen.queryByRole('img', { name: 'Fixed' })).not.toBeInTheDocument()
  })

  it('appends the "ends" suffix when a series habit has an until date', () => {
    render(<HabitList items={[makeSeriesHabit({ until: '2026-12-31T18:00:00.000Z' })]} />)
    expect(screen.getByText(/ends 12\/31\/2026/)).toBeInTheDocument()
  })

  it('renders the weekly-fit count and a progress bar', () => {
    render(<HabitList items={[makeSeriesHabit({ weeklyTarget: 3 }, { completedThisWeek: 2 })]} />)
    expect(screen.getByText('2 of 3')).toBeInTheDocument()
    // 2/3 → 67%.
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '67')
  })

  it('names the progress bar after its habit', () => {
    render(
      <HabitList
        items={[makeSeriesHabit({ title: 'Reading', weeklyTarget: 7 }, { completedThisWeek: 3 })]}
      />,
    )
    expect(
      screen.getByRole('progressbar', { name: 'Reading: 3 of 7 sessions this week' }),
    ).toBeInTheDocument()
  })

  it('clamps the progress bar at 100% when over target', () => {
    render(<HabitList items={[makeSeriesHabit({ weeklyTarget: 3 }, { completedThisWeek: 5 })]} />)
    expect(screen.getByText('5 of 3')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')
  })

  it('lays the fit out as one line under the title on phones and a right-aligned stack from sm', () => {
    render(<HabitList items={[makeSeriesHabit({ weeklyTarget: 3 }, { completedThisWeek: 2 })]} />)
    const fit = screen.getByText('2 of 3').parentElement!
    expect(fit.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['flex', 'items-center', 'sm:w-14', 'sm:flex-col', 'sm:items-end']),
    )
    // Placed in the row's aside slot, so it never squeezes the title on a phone.
    expect(fit.parentElement!.className.split(/\s+/)).toContain('basis-full')
  })

  it('shows a bare count and no progress bar when the habit has no weekly target', () => {
    render(
      <HabitList items={[makeSeriesHabit({ weeklyTarget: null }, { completedThisWeek: 2 })]} />,
    )
    expect(screen.getByText('2 done')).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('formats the next event time, 12-hour by default and 24-hour on request', () => {
    const { unmount } = render(<HabitList items={[makeSeriesHabit()]} />)
    expect(screen.getAllByText(/Jul 2/).at(-1)).toHaveTextContent('4:00 PM')
    unmount()
    render(<HabitList items={[makeSeriesHabit()]} use24h />)
    expect(screen.getAllByText(/Jul 2/).at(-1)).toHaveTextContent('16:00')
  })

  it('names the next session in the meta line, and leaves it out when none is scheduled', () => {
    const { unmount } = render(<HabitList items={[makeSeriesHabit()]} />)
    expect(screen.getByText(/^Next /)).toHaveTextContent('Next Jul 2, 4:00 PM')
    unmount()
    render(<HabitList items={[makeSeriesHabit({}, { nextEventIso: null })]} />)
    expect(screen.queryByText(/^Next /)).not.toBeInTheDocument()
    expect(screen.queryByText('—')).not.toBeInTheDocument()
  })

  // Owner ruling (track 1b): rows in one hairline-divided list, never a card
  // or a table per habit, so a phone reads them without sideways scrolling.
  it('renders one list with one item per habit, in the order given, and no table', () => {
    render(
      <HabitList
        items={[
          makeSeriesHabit({ id: 'a', title: 'Archery' }),
          makeSeriesHabit({ id: 'b', title: 'Run' }),
        ]}
      />,
    )
    const list = screen.getByRole('list')
    expect(list).toHaveClass('divide-y')
    const items = within(list).getAllByRole('listitem')
    expect(items.map((item) => within(item).getByText(/^(Archery|Run)$/).textContent)).toEqual([
      'Archery',
      'Run',
    ])
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('gives every row action a 44px target', () => {
    render(<HabitList items={[makeSeriesHabit()]} />)
    for (const name of ['Edit habit: Stretch', 'Delete habit: Stretch']) {
      expect(screen.getByRole('button', { name })).toHaveClass('size-11')
    }
  })

  it('passes axe', async () => {
    const { container } = render(
      <main>
        <HabitList
          items={[
            makeSeriesHabit({ id: 'a', title: 'Run', fixed: true }),
            makeSeriesHabit({ id: 'b', title: 'Read', weeklyTarget: null }),
          ]}
        />
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it('edits a series habit through the series dialog, Repeat left on', async () => {
    const user = userEvent.setup()
    render(<HabitList items={[makeSeriesHabit()]} />)
    await user.click(screen.getByRole('button', { name: 'Edit habit: Stretch' }))
    const dialog = screen.getByRole('dialog', { name: 'event-form' })
    expect(dialog).toHaveAttribute('data-initial-title', 'Stretch')
    expect(dialog).toHaveAttribute('data-show-recurrence', 'default')
  })

  it('deletes a series habit through the two-mode series confirm', async () => {
    const user = userEvent.setup()
    render(<HabitList items={[makeSeriesHabit()]} />)
    await user.click(screen.getByRole('button', { name: 'Delete habit: Stretch' }))
    expect(screen.getByText('Delete this series?')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Keep events' }))
    expect(deleteSeriesMock).toHaveBeenCalledWith({ id: 'series-1', mode: 'keep' })
  })

  it('gives a habit only edit and delete — no complete toggle (occurrences carry completion)', () => {
    render(<HabitList items={[makeSeriesHabit()]} />)
    expect(screen.getByRole('button', { name: 'Edit habit: Stretch' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete habit: Stretch' })).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Mark (complete|pending)/ }),
    ).not.toBeInTheDocument()
  })

  it('auto-opens the edit dialog only for the series habit matching initialEditId', () => {
    render(
      <HabitList
        items={[
          makeSeriesHabit({ id: 'a', title: 'Run' }),
          makeSeriesHabit({ id: 'b', title: 'Swim' }),
        ]}
        initialEditId="b"
      />,
    )
    const dialogs = screen.getAllByRole('dialog', { name: 'event-form' })
    expect(dialogs).toHaveLength(1)
    expect(dialogs[0]).toHaveAttribute('data-initial-title', 'Swim')
  })

  it('opens nothing without a matching initialEditId', () => {
    render(<HabitList items={[makeSeriesHabit({ id: 'a' })]} initialEditId="missing" />)
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
  })
})

describe('OneOffEventList', () => {
  beforeEach(() => {
    refreshMock.mockClear()
    toastErrorMock.mockClear()
  })

  // Pending is every event's starting state, so only "completed" earns a badge.
  it('renders the event title and when, with no badge while pending', () => {
    render(<OneOffEventList items={[makeEventRow()]} />)
    expect(screen.getByText('Dentist')).toBeInTheDocument()
    expect(screen.getByText(/Jul 2/)).toHaveTextContent('4:00 PM')
    expect(screen.queryByText('pending')).not.toBeInTheDocument()
  })

  it('gives every row action a 44px target', () => {
    render(<OneOffEventList items={[makeEventRow()]} />)
    for (const name of ['Mark complete: Dentist', 'Edit event: Dentist', 'Delete event: Dentist']) {
      expect(screen.getByRole('button', { name })).toHaveClass('size-11')
    }
  })

  it('passes axe', async () => {
    const { container } = render(
      <main>
        <OneOffEventList
          items={[makeEventRow(), makeEventRow({ id: 'b', title: 'Lunch', status: 'completed' })]}
        />
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it('marks only the fixed event with the lock, beside its title', () => {
    render(
      <OneOffEventList
        items={[makeEventRow({ fixed: true }), makeEventRow({ id: 'evt-2', title: 'Lunch' })]}
      />,
    )
    const marks = screen.getAllByRole('img', { name: 'Fixed' })
    expect(marks).toHaveLength(1)
    expect(marks[0]!.closest('li')).toHaveTextContent('Dentist')
  })

  it('formats when as 24-hour and shows completed status', () => {
    render(<OneOffEventList items={[makeEventRow({ status: 'completed' })]} use24h />)
    expect(screen.getByText(/Jul 2/)).toHaveTextContent('16:00')
    expect(screen.getByText('completed')).toBeInTheDocument()
  })

  it('shows "No time set" when the event has no start time', () => {
    render(<OneOffEventList items={[makeEventRow({ startAt: null })]} />)
    expect(screen.getByText('No time set')).toBeInTheDocument()
  })

  // Every row's icon buttons name their event, so a screen reader moving by
  // button hears which row each one acts on (as the habit rows already do).
  it('labels the complete toggle "Mark complete" with the event title for a pending event', () => {
    render(<OneOffEventList items={[makeEventRow({ status: 'pending' })]} />)
    expect(screen.getByRole('button', { name: 'Mark complete: Dentist' })).toBeInTheDocument()
  })

  it('labels the complete toggle "Mark pending" with the event title for a completed event', () => {
    render(<OneOffEventList items={[makeEventRow({ status: 'completed' })]} />)
    expect(screen.getByRole('button', { name: 'Mark pending: Dentist' })).toBeInTheDocument()
  })

  it('renders edit and delete controls per event row, named for the event', () => {
    render(<OneOffEventList items={[makeEventRow()]} />)
    expect(screen.getByRole('button', { name: 'Edit event: Dentist' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete event: Dentist' })).toBeInTheDocument()
  })

  it('shows the completed status in the accent-subtle tone, not a raw palette colour', () => {
    render(<OneOffEventList items={[makeEventRow({ status: 'completed' })]} />)
    expect(screen.getByText('completed')).toHaveClass(
      'bg-accent-subtle',
      'text-accent-subtle-foreground',
    )
  })

  it('renders one row per event', () => {
    render(
      <OneOffEventList
        items={[
          makeEventRow({ id: 'a', title: 'Dentist' }),
          makeEventRow({ id: 'b', title: 'Haircut' }),
        ]}
      />,
    )
    expect(screen.getByRole('button', { name: 'Edit event: Dentist' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit event: Haircut' })).toBeInTheDocument()
    expect(screen.getByText('Dentist')).toBeInTheDocument()
    expect(screen.getByText('Haircut')).toBeInTheDocument()
  })

  it('renders a color dot when the event carries a color', () => {
    render(<OneOffEventList items={[makeEventRow()]} />)
    expect(document.querySelector('[data-color="#ef4444"]')).toBeInTheDocument()
  })

  it('omits the color dot when the event has no color', () => {
    render(<OneOffEventList items={[makeEventRow({ color: null })]} />)
    expect(screen.getByText('Dentist')).toBeInTheDocument()
    expect(document.querySelector('[data-color]')).toBeNull()
  })
})

describe('SeriesList', () => {
  beforeEach(() => {
    refreshMock.mockClear()
    toastErrorMock.mockClear()
    updateSeriesMock.mockClear().mockResolvedValue({ data: {} })
    deleteSeriesMock.mockClear().mockResolvedValue({ data: { success: true } })
  })

  it('renders the series title, pattern label, and next occurrence', () => {
    render(<SeriesList items={[makeStandaloneSeriesRow()]} />)
    expect(screen.getByText('Stretch')).toBeInTheDocument()
    expect(screen.getByText('Mon/Wed/Fri · 9:00 AM · 30m')).toBeInTheDocument()
    // 2026-07-06T13:00Z → 9:00 AM in America/New_York (EDT, UTC-4 in July).
    expect(screen.getByText(/Jul 6/)).toHaveTextContent('9:00 AM')
  })

  it('marks a fixed repeating event with the lock, and only that one', () => {
    render(
      <SeriesList
        items={[
          makeStandaloneSeriesRow({ fixed: true }),
          makeStandaloneSeriesRow({ id: 'series-2', title: 'Walk' }),
        ]}
      />,
    )
    const marks = screen.getAllByRole('img', { name: 'Fixed' })
    expect(marks).toHaveLength(1)
    expect(marks[0]!.closest('li')).toHaveTextContent('Stretch')
  })

  it('formats the next occurrence as 24-hour when use24h is set', () => {
    render(<SeriesList items={[makeStandaloneSeriesRow()]} use24h />)
    expect(screen.getByText(/Jul 6/)).toHaveTextContent('9:00')
  })

  it('leaves the next part out of the meta line when the series has no next occurrence', () => {
    render(<SeriesList items={[makeStandaloneSeriesRow({ nextOccurrenceIso: null })]} />)
    expect(screen.getByText('Mon/Wed/Fri · 9:00 AM · 30m')).toBeInTheDocument()
    expect(screen.queryByText(/^Next /)).not.toBeInTheDocument()
  })

  it('gives every row action a 44px target', () => {
    render(<SeriesList items={[makeStandaloneSeriesRow()]} />)
    for (const name of ['Edit series: Stretch', 'Delete series: Stretch']) {
      expect(screen.getByRole('button', { name })).toHaveClass('size-11')
    }
  })

  it('passes axe', async () => {
    const { container } = render(
      <main>
        <SeriesList
          items={[makeStandaloneSeriesRow(), makeStandaloneSeriesRow({ id: 'b', title: 'Walk' })]}
        />
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it('renders a color dot when the series carries a color', () => {
    render(<SeriesList items={[makeStandaloneSeriesRow({ color: '#22c55e' })]} />)
    expect(document.querySelector('[data-color="#22c55e"]')).toBeInTheDocument()
  })

  it('omits the color dot when the series has no color', () => {
    render(<SeriesList items={[makeStandaloneSeriesRow({ color: null })]} />)
    expect(document.querySelector('[data-color]')).toBeNull()
  })

  it('renders edit and delete controls per series row, named for the series', () => {
    render(<SeriesList items={[makeStandaloneSeriesRow()]} />)
    expect(screen.getByRole('button', { name: 'Edit series: Stretch' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete series: Stretch' })).toBeInTheDocument()
  })

  it('renders one row per series', () => {
    render(
      <SeriesList
        items={[
          makeStandaloneSeriesRow({ id: 'a', title: 'Stretch' }),
          makeStandaloneSeriesRow({ id: 'b', title: 'Journal' }),
        ]}
      />,
    )
    expect(screen.getByText('Stretch')).toBeInTheDocument()
    expect(screen.getByText('Journal')).toBeInTheDocument()
  })

  it('opens the edit dialog for a series row', async () => {
    const user = userEvent.setup()
    render(<SeriesList items={[makeStandaloneSeriesRow()]} />)
    await user.click(screen.getByRole('button', { name: 'Edit series: Stretch' }))
    const dialog = screen.getByRole('dialog', { name: 'event-form' })
    expect(dialog).toBeInTheDocument()
    // Series edit site — showRecurrence is left at its default (Repeat stays on).
    expect(dialog).toHaveAttribute('data-show-recurrence', 'default')
  })

  it('opens the two-mode delete confirm and calls deleteSeries with the picked mode', async () => {
    const user = userEvent.setup()
    render(<SeriesList items={[makeStandaloneSeriesRow()]} />)
    await user.click(screen.getByRole('button', { name: 'Delete series: Stretch' }))
    await user.click(screen.getByRole('button', { name: 'Delete future events too' }))
    expect(deleteSeriesMock).toHaveBeenCalledWith({ id: 'series-1', mode: 'deleteFuture' })
  })
})

// cybond-specs#8: the account's shareDetailsByDefault reaches every edit
// dialog on the Habits page, seeding the Shared flag of blocks added there.
describe('shareDetailsByDefault threading', () => {
  it('reaches the habit edit dialog', async () => {
    const user = userEvent.setup()
    render(<HabitList items={[makeSeriesHabit()]} shareDetailsByDefault />)
    await user.click(screen.getByRole('button', { name: 'Edit habit: Stretch' }))
    expect(screen.getByRole('dialog', { name: 'event-form' })).toHaveAttribute(
      'data-share-details-by-default',
      'true',
    )
  })

  it('reaches the one-off event edit dialog', async () => {
    const user = userEvent.setup()
    render(<OneOffEventList items={[makeEventRow()]} shareDetailsByDefault />)
    await user.click(screen.getByRole('button', { name: 'Edit event: Dentist' }))
    expect(screen.getByRole('dialog', { name: 'event-form' })).toHaveAttribute(
      'data-share-details-by-default',
      'true',
    )
  })

  it('reaches the repeating series edit dialog', async () => {
    const user = userEvent.setup()
    const row: StandaloneSeriesRow = {
      ...makeSeriesActionsRow({ tracked: false }),
      nextOccurrenceIso: null,
    }
    render(<SeriesList items={[row]} shareDetailsByDefault />)
    await user.click(screen.getByRole('button', { name: 'Edit series: Stretch' }))
    expect(screen.getByRole('dialog', { name: 'event-form' })).toHaveAttribute(
      'data-share-details-by-default',
      'true',
    )
  })
})
