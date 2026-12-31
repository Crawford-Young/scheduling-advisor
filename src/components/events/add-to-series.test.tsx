import type { MouseEvent } from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { toast } from '@/lib/ui'
import { addToSeries, undoAddToSeries } from '@/server/actions/series-added'
import type { AddChoices } from '@/server/queries/series-added'
import { eventActionsRow, eventTableRow } from '../../../tests/mocks/events-table-fixtures'
import { AddToSeriesButton, AddToSeriesProvider } from './add-to-series'
import { useAddToSeries } from './add-to-series-context'
import { EventCard } from './event-card'

const refreshMock = vi.fn()
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/server/actions/series-added', () => ({
  addToSeries: vi.fn(),
  undoAddToSeries: vi.fn(),
  countAddedEvents: vi.fn(),
}))
vi.mock('@/server/actions/series', () => ({ updateSeries: vi.fn(), deleteSeries: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ updateEvent: vi.fn(), deleteEvent: vi.fn() }))
vi.mock('@/server/actions/series-merge', () => ({ undoSeriesMerge: vi.fn() }))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: vi.fn(), success: vi.fn() },
}))

const PARK = '00000000-0000-4000-8000-000000000001'
const HILL = '00000000-0000-4000-8000-000000000002'
const RUN = '00000000-0000-4000-8000-0000000000a1'
const SWIM = '00000000-0000-4000-8000-0000000000a2'
const MERGE_ID = '00000000-0000-4000-8000-0000000000bb'

const CHOICES: AddChoices = {
  events: [
    {
      id: PARK,
      title: 'Park loop',
      startAt: new Date('2026-03-06T09:00:00.000Z'),
      endAt: null,
      allDay: false,
    },
    {
      id: HILL,
      title: 'Hill loop',
      // The 7th in Auckland: an all-day event keeps its own day in the page's zone.
      startAt: new Date('2026-03-06T11:00:00.000Z'),
      endAt: new Date('2026-03-07T10:59:00.000Z'),
      allDay: true,
    },
  ],
  series: [
    { id: RUN, title: 'Run', hasTarget: true },
    { id: SWIM, title: 'Swim', hasTarget: false },
  ],
}
const NOTHING: AddChoices = { events: [], series: CHOICES.series }

beforeEach(() => {
  // Starts in this year name no year.
  vi.setSystemTime(new Date('2026-12-07T12:00:00.000Z'))
  vi.resetAllMocks()
  vi.mocked(addToSeries).mockResolvedValue({
    data: { mergeId: MERGE_ID, seriesId: RUN, count: 1 },
  })
  vi.mocked(undoAddToSeries).mockResolvedValue({ data: { count: 1 } })
})

afterEach(() => {
  vi.useRealTimers()
  document.documentElement.className = ''
  cleanup()
})

/** The rows of the Events list as far as adding goes: a button on each that offers it. */
function Rows({ choices, group }: PageProps): React.JSX.Element {
  const add = useAddToSeries()!
  return (
    <section
      id={`events-${group}`}
      tabIndex={-1}
      aria-label={group === 'past' ? 'past' : 'Recurring'}
    >
      {choices!.events
        .filter(({ id }) => add.addable.has(id))
        .map(({ id, title }) => (
          <button key={id} onClick={() => add.openAdd(id)}>{`Add to series: ${title}`}</button>
        ))}
    </section>
  )
}

interface PageProps {
  readonly choices?: AddChoices
  /** The group the rows sit in; its section is where focus may fall back to. */
  readonly group?: 'recurring' | 'past'
  /** The refreshed list is empty, so it has no group at all. */
  readonly emptied?: boolean
}

function Page({
  choices = CHOICES,
  group = 'recurring',
  emptied = false,
}: PageProps): React.JSX.Element {
  return (
    <main>
      <h1 id="events-heading" tabIndex={-1}>
        Events
      </h1>
      <AddToSeriesProvider choices={choices} use24h={false} timeZone="Europe/Berlin">
        <AddToSeriesButton />
        {!emptied && <Rows choices={choices} group={group} />}
      </AddToSeriesProvider>
    </main>
  )
}

type User = ReturnType<typeof userEvent.setup>

const dialog = (): HTMLElement => screen.getByRole('dialog', { name: 'Add to series' })
const header = (): HTMLElement | null => screen.queryByRole('button', { name: 'Add to series' })

async function openFromHeader(user: User): Promise<void> {
  await user.click(header()!)
}

async function openFromRow(user: User, title = 'Park loop'): Promise<void> {
  await user.click(screen.getByRole('button', { name: `Add to series: ${title}` }))
}

async function addTo(user: User, series: string): Promise<void> {
  await user.click(within(dialog()).getByRole('radio', { name: series }))
  await user.click(within(dialog()).getByRole('button', { name: 'Add' }))
}

/** Clicks the add toast's Undo, as sonner calls it. */
function clickToastUndo(): void {
  const [, options] = vi.mocked(toast.success).mock.calls[0]!
  const action = options?.action as {
    readonly onClick: (event: MouseEvent<HTMLButtonElement>) => void
  }
  act(() => action.onClick({} as MouseEvent<HTMLButtonElement>))
}

describe('what is offered', () => {
  it.each([
    ['no event can be added', NOTHING],
    ['there is no series', { events: CHOICES.events, series: [] }],
  ])('offers nothing when %s', (_, choices) => {
    render(<Page choices={choices} />)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows no button outside its provider', () => {
    render(<AddToSeriesButton />)
    expect(header()).toBeNull()
  })
})

describe('from the header', () => {
  it('picks events, then the series, and adds them together', async () => {
    const user = userEvent.setup()
    render(<Page />)
    await openFromHeader(user)

    const next = within(dialog()).getByRole('button', { name: 'Choose series' })
    expect(next).toBeDisabled()
    // Starts are printed in the viewer's zone.
    await user.click(
      within(dialog()).getByRole('checkbox', { name: /Park loop\s+Mar 6, 10:00 AM/ }),
    )
    await user.click(
      within(dialog()).getByRole('checkbox', { name: /Hill loop\s+Mar 7 · All day/ }),
    )
    await user.click(within(dialog()).getByRole('checkbox', { name: /Hill loop/ }))
    await user.click(within(dialog()).getByRole('checkbox', { name: /Hill loop/ }))
    await user.click(next)

    expect(dialog()).toHaveFocus()
    expect(dialog()).toHaveAccessibleDescription(/Choose a series for 2 events\. They keep/)
    expect(within(dialog()).getByRole('button', { name: 'Add' })).toBeDisabled()
    expect(within(dialog()).queryByText(/weekly target/)).toBeNull()
    await user.click(within(dialog()).getByRole('radio', { name: 'Run' }))
    expect(within(dialog()).getByRole('status')).toHaveTextContent(
      'They won’t count toward the series’ weekly target.',
    )
    await user.click(within(dialog()).getByRole('button', { name: 'Add' }))
    expect(addToSeries).toHaveBeenCalledExactlyOnceWith({
      seriesId: RUN,
      eventIds: [PARK, HILL],
    })
  })

  it('goes back with the picks kept, and Cancel hands focus back', async () => {
    const user = userEvent.setup()
    render(<Page />)
    await openFromHeader(user)
    await user.click(within(dialog()).getByRole('checkbox', { name: /Park loop/ }))
    await user.click(within(dialog()).getByRole('button', { name: 'Choose series' }))
    await user.click(within(dialog()).getByRole('button', { name: 'Back' }))
    expect(within(dialog()).getByRole('checkbox', { name: /Park loop/ })).toBeChecked()
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(header()).toHaveFocus()
    expect(addToSeries).not.toHaveBeenCalled()
  })
})

describe('from a row', () => {
  it('starts at the series, says what one event keeps, and offers Undo', async () => {
    const user = userEvent.setup()
    render(<Page />)
    await openFromRow(user)

    expect(within(dialog()).queryByRole('checkbox')).toBeNull()
    expect(within(dialog()).queryByRole('button', { name: 'Back' })).toBeNull()
    expect(dialog()).toHaveAccessibleDescription(/Choose a series for “Park loop”\. It keeps/)
    await user.click(within(dialog()).getByRole('radio', { name: 'Run' }))
    expect(
      within(dialog()).getByText('It won’t count toward the series’ weekly target.'),
    ).toBeInTheDocument()
    await user.click(within(dialog()).getByRole('radio', { name: 'Swim' }))
    expect(within(dialog()).queryByText(/weekly target/)).toBeNull()
    await user.click(within(dialog()).getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(addToSeries).toHaveBeenCalledExactlyOnceWith({ seriesId: SWIM, eventIds: [PARK] })
    expect(toast.success).toHaveBeenCalledWith('Added to “Swim”', expect.anything())
    expect(refreshMock).toHaveBeenCalledOnce()

    clickToastUndo()
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith('Undone'))
    expect(undoAddToSeries).toHaveBeenCalledExactlyOnceWith({ mergeId: MERGE_ID })
    expect(refreshMock).toHaveBeenCalledTimes(2)
  })

  it('sends focus to the header once the row is gone, or to Recurring with none left', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Page />)
    await openFromRow(user)
    await addTo(user, 'Run')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<Page choices={{ ...CHOICES, events: [CHOICES.events[1]!] }} />)
    expect(header()).toHaveFocus()

    await openFromRow(user, 'Hill loop')
    await addTo(user, 'Run')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<Page choices={NOTHING} />)
    expect(screen.getByRole('region', { name: 'Recurring' })).toHaveFocus()
  })

  // Past chosen alone renders no Recurring group.
  it('sends focus to the Past group when Recurring is not shown', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Page group="past" />)
    await openFromRow(user)
    await addTo(user, 'Run')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<Page group="past" choices={NOTHING} />)
    expect(screen.getByRole('region', { name: 'past' })).toHaveFocus()
  })

  it('sends focus to the page’s heading when the list ends up empty', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Page group="past" />)
    await openFromRow(user)
    await addTo(user, 'Run')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<Page group="past" choices={NOTHING} emptied />)
    expect(screen.getByRole('heading', { level: 1, name: 'Events' })).toHaveFocus()
  })

  it('leaves focus alone when the list refreshes and it is still somewhere', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Page />)
    await openFromRow(user, 'Hill loop')
    await addTo(user, 'Run')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<Page choices={{ ...CHOICES }} />)
    expect(screen.getByRole('button', { name: 'Add to series: Hill loop' })).toHaveFocus()
  })
})

describe('when it does not work', () => {
  it.each([
    [
      'the reason given',
      () => Promise.resolve({ error: '“Park loop” has already started.' }),
      '“Park loop” has already started.',
    ],
    [
      'a plain line when it fails',
      () => Promise.reject(new Error('offline')),
      'Could not add to this series.',
    ],
  ])('shows %s in the dialog', async (_, answer, text) => {
    vi.mocked(addToSeries).mockImplementationOnce(answer)
    const user = userEvent.setup()
    render(<Page />)
    await openFromHeader(user)
    await user.click(within(dialog()).getByRole('checkbox', { name: /Park loop/ }))
    await user.click(within(dialog()).getByRole('button', { name: 'Choose series' }))
    await addTo(user, 'Run')

    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(text)
    expect(refreshMock).not.toHaveBeenCalled()
    await user.click(within(dialog()).getByRole('button', { name: 'Back' }))
    expect(within(dialog()).queryByRole('alert')).toBeNull()
  })

  it.each([
    ['the reason given', () => Promise.resolve({ error: 'Not found' }), 'Not found'],
    [
      'a plain line when it fails',
      () => Promise.reject(new Error('offline')),
      'Could not undo this.',
    ],
  ])('toasts %s for an Undo', async (_, answer, text) => {
    vi.mocked(undoAddToSeries).mockImplementationOnce(answer)
    const user = userEvent.setup()
    render(<Page />)
    await openFromRow(user)
    await addTo(user, 'Run')
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce())
    clickToastUndo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(text))
    expect(refreshMock).toHaveBeenCalledOnce()
  })

  it('shows only the update notice on an older build', async () => {
    vi.mocked(addToSeries).mockRejectedValueOnce(new UnrecognizedActionError('gone'))
    vi.mocked(undoAddToSeries).mockRejectedValueOnce(new UnrecognizedActionError('gone'))
    const user = userEvent.setup()
    render(<Page />)
    await openFromRow(user)
    await addTo(user, 'Run')
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce())
    expect(vi.mocked(toast.error).mock.calls[0]![0]).toBe(STALE_BUILD_NOTICE)
    expect(within(dialog()).queryByRole('alert')).toBeNull()

    await user.click(within(dialog()).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce())
    clickToastUndo()
    await waitFor(() => expect(undoAddToSeries).toHaveBeenCalledOnce())
    expect(toast.success).toHaveBeenCalledOnce()
  })
})

it('has 44px targets and no accessibility violations in either theme, at both steps', async () => {
  const user = userEvent.setup()
  render(<Page />)
  expect(header()).toHaveClass('min-h-11')
  await openFromHeader(user)
  const check = async (): Promise<void> => {
    for (const control of within(dialog()).getAllByRole('button', { name: /^(?!Close)/ })) {
      expect(control).toHaveClass('min-h-11')
    }
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(dialog())).toHaveNoViolations()
    }
  }
  await check()
  await user.click(within(dialog()).getByRole('checkbox', { name: /Park loop/ }))
  await user.click(within(dialog()).getByRole('button', { name: 'Choose series' }))
  await user.click(within(dialog()).getByRole('radio', { name: 'Run' }))
  await check()
})

describe('the rows of the list', () => {
  it('offer it only on an event that can be added, and open at the series', async () => {
    const user = userEvent.setup()
    render(
      <main>
        <AddToSeriesProvider choices={CHOICES} use24h={false} timeZone="UTC">
          <ul>
            {[
              { id: PARK, title: 'Park loop' },
              { id: SWIM, title: 'Dentist' },
            ].map((patch) => (
              <EventCard
                key={patch.id}
                row={eventTableRow({ event: eventActionsRow(patch) })}
                use24h={false}
                shareDetailsByDefault
                timeZone="UTC"
              />
            ))}
          </ul>
        </AddToSeriesProvider>
      </main>,
    )
    expect(screen.queryByRole('button', { name: 'Add to series: Dentist' })).toBeNull()
    await openFromRow(user)
    expect(dialog()).toHaveAccessibleDescription(/“Park loop”/)
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Add to series: Park loop' })).toHaveFocus(),
    )
  })
})
