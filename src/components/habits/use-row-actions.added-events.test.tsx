import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AddedAtDeleteCount } from '@/lib/series-added'
import { useSeriesActions, type SeriesActionsRow } from './use-row-actions'

// cybond-specs#46: the delete question of a series with events added to it says
// how many there are, and keeps them unless the person says otherwise. The REAL
// dialog runs: only the actions, the router, the toast and the edit form are
// replaced.

const deleteSeriesMock = vi.fn()
const countAddedMock = vi.fn()
const sendClientErrorMock = vi.fn()

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn() }),
}))
vi.mock('@/server/actions/events', () => ({ updateEvent: vi.fn(), deleteEvent: vi.fn() }))
vi.mock('@/server/actions/series-added', () => ({
  countAddedEvents: (id: unknown) => countAddedMock(id),
}))
vi.mock('@/server/actions/series', () => ({
  updateSeries: vi.fn(),
  deleteSeries: (input: unknown) => deleteSeriesMock(input),
  countKeptFixedOccurrences: () => Promise.resolve({ data: { count: 0 } }),
}))
vi.mock('@/lib/client-error', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-error')>()),
  sendClientError: (...args: unknown[]) => sendClientErrorMock(...args),
}))
vi.mock('@/components/forms/event-form-dialog', () => ({ EventFormDialog: () => null }))

const SERIES_ID = '11111111-1111-4111-8111-111111111111'
const SERIES: SeriesActionsRow = {
  id: SERIES_ID,
  title: 'Run',
  description: null,
  location: null,
  color: null,
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
  tracked: false,
  weeklyTarget: null,
  fixed: false,
  freq: 'weekly',
  weekdays: [1],
  dayOfMonth: null,
  nthOrdinal: null,
  nthWeekday: null,
  month: null,
  startMinutes: 540,
  durationMin: 30,
  until: null,
  details: [],
  remindMinutesBefore: null,
  imported: false,
  usesGear: false,
  updatedAt: '2026-01-05T12:00:00.000Z',
  dayVariants: [],
  slots: [],
}

interface HarnessProps {
  readonly series?: SeriesActionsRow
  /** Tells a second series' buttons from the first's. */
  readonly suffix?: string
}

function Harness({ series = SERIES, suffix = '' }: HarnessProps): React.JSX.Element {
  const { openEdit, openDelete, isCheckingDelete, dialogs } = useSeriesActions({ series })
  return (
    <main>
      <button type="button" onClick={openDelete} aria-busy={isCheckingDelete}>
        {`delete-series${suffix}`}
      </button>
      <button type="button" onClick={openEdit}>
        {`edit-series${suffix}`}
      </button>
      {dialogs}
    </main>
  )
}

const OTHER: SeriesActionsRow = {
  ...SERIES,
  id: '22222222-2222-4222-8222-222222222222',
  title: 'Swim',
}
const NO_ADDED = { count: 0, deletable: 0, kept: [] }
const TWO_ADDED = { count: 2, deletable: 2, kept: [] }
// How long the question waits for its count before it opens without one.
const COUNT_WAIT_MS = 2_000

/** Every count request, held until the test lands it. */
function heldCounts(): ((added: AddedAtDeleteCount) => Promise<void>)[] {
  const lands: ((added: AddedAtDeleteCount) => Promise<void>)[] = []
  countAddedMock.mockImplementation(
    () =>
      new Promise((resolve) => {
        lands.push((added) => act(async () => resolve({ data: added })))
      }),
  )
  return lands
}

function TwoSeries(): React.JSX.Element {
  return (
    <>
      <Harness />
      <Harness series={OTHER} suffix="-2" />
    </>
  )
}

const press = (name: string): HTMLElement => screen.getByRole('button', { name })

function counted(added: AddedAtDeleteCount): void {
  countAddedMock.mockResolvedValue({ data: added })
}

async function openDelete(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: 'delete-series' }))
  return screen.findByRole('alertdialog', { name: 'Delete this series?' })
}

beforeEach(() => {
  countAddedMock.mockReset()
  sendClientErrorMock.mockReset()
  deleteSeriesMock.mockReset().mockResolvedValue({ data: { success: true } })
})

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

describe('deleting a series with events added to it', () => {
  it('asks nothing more when there are none', async () => {
    counted({ count: 0, deletable: 0, kept: [] })
    const user = userEvent.setup()
    render(<Harness />)
    expect(countAddedMock).not.toHaveBeenCalled()
    const dialog = await openDelete(user)

    await waitFor(() => expect(countAddedMock).toHaveBeenCalledExactlyOnceWith(SERIES_ID))
    expect(within(dialog).queryByRole('radio')).toBeNull()
    expect(within(dialog).queryByText(/You added/)).toBeNull()
    await user.click(within(dialog).getByRole('button', { name: 'Keep events' }))
    expect(deleteSeriesMock).toHaveBeenCalledExactlyOnceWith({ id: SERIES_ID, mode: 'keep' })
  })

  it('says how many there are and keeps them unless told otherwise', async () => {
    counted({ count: 2, deletable: 2, kept: [] })
    const user = userEvent.setup()
    render(<Harness />)
    const dialog = await openDelete(user)

    const choice = await within(dialog).findByRole('radiogroup', {
      name: 'You added 2 events to this series.',
    })
    expect(within(choice).getByRole('radio', { name: 'Keep the added events' })).toBeChecked()
    expect(
      within(choice).getByRole('radio', { name: 'Delete the added events too' }),
    ).not.toBeChecked()
    expect(dialog).toHaveAccessibleDescription(/You added 2 events to this series\./)
    expect(within(dialog).queryByText(/either way/)).toBeNull()
    await user.click(within(dialog).getByRole('button', { name: 'Delete its future events' }))
    expect(deleteSeriesMock).toHaveBeenCalledExactlyOnceWith({
      id: SERIES_ID,
      mode: 'deleteFuture',
    })
  })

  it('deletes them too once chosen, naming the ones kept, and forgets the choice', async () => {
    counted({ count: 2, deletable: 1, kept: ['Race day'] })
    const user = userEvent.setup()
    render(<Harness />)
    let dialog = await openDelete(user)

    await user.click(
      await within(dialog).findByRole('radio', { name: 'Delete the added events too' }),
    )
    expect(within(dialog).getByText(/“Race day” stays either way\./)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    dialog = await openDelete(user)
    expect(
      await within(dialog).findByRole('radio', { name: 'Keep the added events' }),
    ).toBeChecked()

    await user.click(within(dialog).getByRole('radio', { name: 'Delete the added events too' }))
    await user.click(within(dialog).getByRole('radio', { name: 'Keep the added events' }))
    await user.click(within(dialog).getByRole('radio', { name: 'Delete the added events too' }))
    await user.click(within(dialog).getByRole('button', { name: 'Keep its events' }))
    expect(deleteSeriesMock).toHaveBeenCalledExactlyOnceWith({
      id: SERIES_ID,
      mode: 'keep',
      added: 'delete',
    })
  })

  it('words one event as one', async () => {
    counted({ count: 1, deletable: 1, kept: [] })
    const user = userEvent.setup()
    render(<Harness />)
    const dialog = await openDelete(user)

    expect(await within(dialog).findByRole('radio', { name: 'Keep the added event' })).toBeChecked()
    expect(
      within(dialog).getByRole('radio', { name: 'Delete the added event too' }),
    ).toBeInTheDocument()
  })

  it.each([
    [1, 'It stays in your events.'],
    [2, 'They stay in your events.'],
  ])('offers no choice when none of %i can be deleted', async (count, line) => {
    counted({ count, deletable: 0, kept: Array.from({ length: count }, () => 'Race day') })
    const user = userEvent.setup()
    render(<Harness />)
    const dialog = await openDelete(user)

    expect(await within(dialog).findByText(line)).toBeInTheDocument()
    expect(within(dialog).queryByRole('radio')).toBeNull()
  })

  // sa#1173: the question opens with the count in it, so nothing in it moves.
  it('opens only once the count is in, busy until then, deleting nothing', async () => {
    let land: (value: unknown) => void = () => undefined
    countAddedMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
    const user = userEvent.setup()
    render(<Harness />)
    const button = screen.getByRole('button', { name: 'delete-series' })
    expect(button).toHaveAttribute('aria-busy', 'false')
    await user.click(button)

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).toHaveFocus()
    expect(countAddedMock).toHaveBeenCalledOnce()
    land({ data: { count: 2, deletable: 2, kept: [] } })
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete this series?' })
    expect(within(dialog).getAllByRole('radio')).toHaveLength(2)
    expect(button).toHaveAttribute('aria-busy', 'false')
    expect(deleteSeriesMock).not.toHaveBeenCalled()
  })

  it('opens without the choice when the count is refused or throws, keeping them', async () => {
    countAddedMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    const user = userEvent.setup()
    render(<Harness />)
    let dialog = await openDelete(user)
    expect(within(dialog).queryByRole('radio')).toBeNull()
    expect(sendClientErrorMock).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    countAddedMock.mockRejectedValueOnce(new Error('offline'))
    dialog = await openDelete(user)
    expect(sendClientErrorMock).toHaveBeenCalledOnce()
    expect(within(dialog).queryByRole('radio')).toBeNull()
    await user.click(within(dialog).getByRole('button', { name: 'Delete future events too' }))
    expect(deleteSeriesMock).toHaveBeenCalledExactlyOnceWith({
      id: SERIES_ID,
      mode: 'deleteFuture',
    })
  })

  it('drops the question once the editor opens while it waits', async () => {
    let land: (value: unknown) => void = () => undefined
    countAddedMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'delete-series' }))
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await act(async () => land({ data: { count: 4, deletable: 4, kept: [] } }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('has one red button', async () => {
    counted({ count: 2, deletable: 2, kept: [] })
    const user = userEvent.setup()
    render(<Harness />)
    const dialog = await openDelete(user)
    const red = within(dialog)
      .getAllByRole('button')
      .filter((button) => button.classList.contains('bg-destructive'))
    expect(red.map((button) => button.textContent)).toEqual(['Delete its future events'])
    // Red's light text would not read on the plain button beside it.
    const keep = within(dialog).getByRole('button', { name: 'Keep its events' })
    expect(keep).not.toHaveClass('text-destructive-foreground')
  })

  it('has no accessibility violations in either theme', async () => {
    counted({ count: 2, deletable: 1, kept: ['Race day'] })
    const user = userEvent.setup()
    render(<Harness />)
    const dialog = await openDelete(user)
    await within(dialog).findByRole('radio', { name: 'Keep the added events' })
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(dialog)).toHaveNoViolations()
    }
  })
})

describe('the delete question while its count is on its way', () => {
  it.each([
    ['Run', 'Run'],
    ['   ', '(No title)'],
  ])('names the series titled %j', async (title, name) => {
    counted(NO_ADDED)
    const user = userEvent.setup()
    render(<Harness series={{ ...SERIES, title }} />)
    const dialog = await openDelete(user)
    expect(within(dialog).getByText(name)).toHaveClass('line-clamp-2', 'wrap-anywhere')
    expect(dialog.getAttribute('aria-describedby')).not.toBeNull()
    expect(dialog).toHaveAccessibleDescription(new RegExp(name.replace(/[()]/g, '\\$&')))
  })

  it('is dropped by Edit on another series, so it never opens over that editor', async () => {
    const lands = heldCounts()
    const user = userEvent.setup()
    render(<TwoSeries />)
    await user.click(press('delete-series'))
    await user.click(press('edit-series-2'))
    expect(press('delete-series')).toHaveAttribute('aria-busy', 'false')
    await lands[0]!(TWO_ADDED)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('gives way to Delete on another series: one question, naming that one', async () => {
    const lands = heldCounts()
    const user = userEvent.setup()
    render(<TwoSeries />)
    await user.click(press('delete-series'))
    await user.click(press('delete-series-2'))
    expect(press('delete-series')).toHaveAttribute('aria-busy', 'false')
    expect(press('delete-series-2')).toHaveAttribute('aria-busy', 'true')
    for (const land of lands) await land(NO_ADDED)
    const question = screen.getByRole('alertdialog')
    expect(within(question).getByText('Swim')).toBeInTheDocument()
    expect(within(question).queryByText('Run')).toBeNull()
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1)
  })

  // A screen reader can activate a button with a click alone.
  it('gives way to a click that came with no pointer or key press', async () => {
    const lands = heldCounts()
    render(<TwoSeries />)
    fireEvent.click(press('delete-series'))
    fireEvent.click(press('delete-series-2'))
    for (const land of lands) await land(NO_ADDED)
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1)
  })

  it.each([
    ['a press elsewhere', (user: ReturnType<typeof userEvent.setup>) => user.click(document.body)],
    ['Escape', (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Escape}')],
    ['another key', (user: ReturnType<typeof userEvent.setup>) => user.keyboard('a')],
  ])('is dropped by %s, and a late answer opens nothing', async (_, input) => {
    const lands = heldCounts()
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(press('delete-series'))
    await input(user)
    expect(press('delete-series')).toHaveAttribute('aria-busy', 'false')
    await lands[0]!(TWO_ADDED)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('is asked again by the same Delete, pointer or keyboard', async () => {
    const lands = heldCounts()
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(press('delete-series'))
    await user.click(press('delete-series'))
    await user.keyboard('{Enter}')
    expect(press('delete-series')).toHaveAttribute('aria-busy', 'true')
    for (const land of lands) await land(NO_ADDED)
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  describe('and no answer comes', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    const wait = (ms: number): Promise<void> => act(async () => void vi.advanceTimersByTime(ms))

    it('opens without the choice after two seconds, and a later answer changes nothing', async () => {
      const lands = heldCounts()
      render(<Harness />)
      fireEvent.click(press('delete-series'))
      await wait(COUNT_WAIT_MS - 1)
      expect(screen.queryByRole('alertdialog')).toBeNull()
      await wait(1)
      const question = screen.getByRole('alertdialog')
      await lands[0]!(TWO_ADDED)
      expect(within(question).queryByRole('radio')).toBeNull()
      expect(within(question).queryByText(/You added/)).toBeNull()
      fireEvent.click(within(question).getByRole('button', { name: 'Keep events' }))
      await wait(0)
      expect(deleteSeriesMock).toHaveBeenCalledExactlyOnceWith({ id: SERIES_ID, mode: 'keep' })
    })

    it('opens nothing after two seconds once dropped', async () => {
      heldCounts()
      render(<Harness />)
      fireEvent.click(press('delete-series'))
      fireEvent.keyDown(document.body, { key: 'Escape' })
      await wait(COUNT_WAIT_MS)
      expect(screen.queryByRole('alertdialog')).toBeNull()
    })
  })
})
