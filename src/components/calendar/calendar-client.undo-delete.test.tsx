import * as React from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CalendarClient } from './calendar-client'

// Ctrl/Cmd+Z after a delete draws the event again from the real grid's own
// history. The grid then goes back to the rows it was given, so it draws an
// event only while one is stored, and once.

const mocks = vi.hoisted(() => ({
  deleteEvent: vi.fn(),
  refresh: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: mocks.refresh, replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('@crawfordyoung/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@crawfordyoung/ui')>()),
  toast: { error: mocks.toastError },
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: mocks.deleteEvent,
}))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn(), createDaySeries: vi.fn() }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/actions/event-bulk', () => ({
  moveEvents: vi.fn(),
  updateSeriesOccurrences: vi.fn(),
  updateSeriesDay: vi.fn(),
}))
vi.mock('@/components/calendar/selection-toolbar', () => ({ SelectionToolbar: () => null }))
const shown = vi.hoisted((): { view: string } => ({ view: 'week' }))
vi.mock('@/components/calendar/calendar-navigator', () => ({
  CalendarNavigator: ({ children }: { children: (nav: unknown) => React.ReactNode }) => (
    <>
      {children({
        view: shown.view,
        anchor: new Date(2026, 0, 6),
        picked: null,
        goTo: vi.fn(),
        openDay: vi.fn(),
      })}
    </>
  ),
}))

type Row = React.ComponentProps<typeof CalendarClient>['events'][number]
type User = ReturnType<typeof userEvent.setup>

const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 6, sleep: 22 }))
/** Tuesday 6 January 2026 at this hour, on the viewer's clock. */
const tuesday = (hour: number): string => new Date(2026, 0, 6, hour).toISOString()

const ROW: Row = {
  id: 'evt-1',
  title: 'Pottery',
  start: tuesday(10),
  end: tuesday(11),
  location: null,
  description: null,
  color: 'green',
  status: 'pending',
  imported: false,
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
}
const OTHER: Row = { ...ROW, id: 'evt-2', title: 'Reading', start: tuesday(14), end: tuesday(15) }

function calendar(events: readonly Row[]): React.ReactElement {
  return (
    <CalendarClient
      date="2026-01-06"
      events={[...events]}
      wakeHour={6}
      sleepHour={22}
      dayWindows={DAY_WINDOWS}
      use24h
      defaultVisibility="private"
      shareDetailsByDefault={false}
    />
  )
}

/** The chips of an event: each one's button names it and its hours. */
const chips = (title = 'Pottery'): HTMLElement[] =>
  screen.queryAllByRole('button', { name: new RegExp(`^${title}`) })

/** Presses Delete in the chip's popover, then answers the question it asks. */
async function pressDelete(user: User, answer: string | RegExp): Promise<void> {
  await user.click(chips()[0]!)
  await user.click(await screen.findByRole('button', { name: 'Delete' }))
  const question = await screen.findByRole('alertdialog')
  await user.click(within(question).getByRole('button', { name: answer }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
}

/** The shortcut with the focus on the page itself, as after a closed dialog. */
async function undo(user: User, key: 'Control' | 'Meta' = 'Control'): Promise<void> {
  act(() => (document.activeElement as HTMLElement | null)?.blur())
  await user.keyboard(`{${key}>}z{/${key}}`)
}

beforeEach(() => {
  vi.clearAllMocks()
  shown.view = 'week'
  mocks.deleteEvent.mockResolvedValue({ data: { id: 'evt-1' } })
})
afterEach(cleanup)

describe('undo after a delete that was saved', () => {
  it.each([
    ['day', 'Control'],
    ['3day', 'Control'],
    ['week', 'Control'],
    ['week', 'Meta'],
  ] as const)('leaves the event off the %s view (%s)', async (view, key) => {
    shown.view = view
    const user = userEvent.setup()
    const { rerender } = render(calendar([ROW, OTHER]))
    await pressDelete(user, 'Delete')
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    rerender(calendar([OTHER]))

    await undo(user, key)

    expect(chips()).toHaveLength(0)
    expect(chips('Reading')).toHaveLength(1)
  })

  it.each([
    ['one of a series', { seriesId: 's1' }],
    ['a fixed event', { fixed: true }],
  ] as const)('leaves %s off the grid', async (_what, more) => {
    const user = userEvent.setup()
    const { rerender } = render(calendar([{ ...ROW, ...more }, OTHER]))
    await pressDelete(user, /^Delete/)
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    rerender(calendar([OTHER]))

    await undo(user)

    expect(chips()).toHaveLength(0)
  })

  it('leaves off an event whose delete was cancelled and which was then deleted elsewhere', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar([ROW, OTHER]))
    await pressDelete(user, 'Cancel')
    rerender(calendar([OTHER]))

    await undo(user)

    expect(chips()).toHaveLength(0)
  })
})

describe('undo after a delete that was not saved', () => {
  it('draws the event once when the delete was refused', async () => {
    mocks.deleteEvent.mockResolvedValue({ error: 'refused' })
    const user = userEvent.setup()
    render(calendar([ROW, OTHER]))
    await pressDelete(user, 'Delete')
    await waitFor(() => expect(chips()).toHaveLength(1))
    expect(mocks.toastError).toHaveBeenCalledWith('Could not delete event')

    await undo(user)

    expect(chips()).toHaveLength(1)
  })

  it('draws the event once when the delete was cancelled', async () => {
    const user = userEvent.setup()
    render(calendar([ROW, OTHER]))
    await pressDelete(user, 'Cancel')

    await undo(user)

    expect(chips()).toHaveLength(1)
  })
})
