import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { NewEventButton } from '@/components/events/new-event-button'
import { useSeriesActions, type SeriesActionsRow } from './use-row-actions'

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn() }),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
// Asked when a series' delete question opens: nothing was added in these cases.
vi.mock('@/server/actions/series-added', () => ({
  countAddedEvents: () => Promise.resolve({ data: { count: 0, deletable: 0, kept: [] } }),
}))
vi.mock('@/server/actions/series', () => ({
  countKeptFixedOccurrences: vi.fn().mockResolvedValue({ data: { count: 0 } }),
  createSeries: vi.fn(),
  updateSeries: vi.fn(),
  deleteSeries: vi.fn(),
}))

const RUN: SeriesActionsRow = {
  id: 'series-1',
  title: 'Run',
  description: null,
  location: null,
  color: null,
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
  tracked: true,
  weeklyTarget: null,
  fixed: false,
  freq: 'weekly',
  weekdays: [1],
  dayOfMonth: null,
  nthOrdinal: null,
  nthWeekday: null,
  month: null,
  startMinutes: 420,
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

function SeriesRow(): React.JSX.Element {
  const { openEdit, dialogs } = useSeriesActions({ series: RUN })
  return (
    <>
      <button onClick={openEdit}>Edit</button>
      {dialogs}
    </>
  )
}

// The real editor, not a stub: the focus it takes and gives back is the behaviour (#799).
it.each([
  ['a series row', 'Edit', <SeriesRow key="row" />],
  ['New event', 'New event', <NewEventButton key="new" />],
])('%s gets focus back when its editor closes', async (_from, name, opener) => {
  const user = userEvent.setup()
  render(opener)
  const button = screen.getByRole('button', { name })
  await user.click(button)
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Title' })).toHaveFocus())
  await user.keyboard('{Escape}')
  await waitFor(() => expect(button).toHaveFocus())
})
