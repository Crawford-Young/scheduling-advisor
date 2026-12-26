import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seriesActionsRow } from '../../../tests/mocks/events-table-fixtures'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { useSeriesActions, type SeriesActionsRow } from './use-row-actions'

// The Events page's series dialog, the real one, left open while a check-in
// moves the series' plan on and the page refreshes under it. Its fields hold
// the details it opened with, so "did the details change" has to be asked of
// those, never of the row as refreshed: a save that touches no detail would
// otherwise send the old plan and put it back on the series.

const updateSeriesMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}))

vi.mock('@/server/actions/events', () => ({
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))

// Asked when a series' delete question opens: nothing was added in these cases.
vi.mock('@/server/actions/series-added', () => ({
  countAddedEvents: () => Promise.resolve({ data: { count: 0, deletable: 0, kept: [] } }),
}))
vi.mock('@/server/actions/series', () => ({
  updateSeries: updateSeriesMock,
  deleteSeries: vi.fn(),
  countKeptFixedOccurrences: vi.fn().mockResolvedValue({ data: { count: 0 } }),
}))

beforeEach(() => {
  updateSeriesMock.mockReset().mockResolvedValue({ data: {} })
})

afterEach(cleanup)

function planOf(holdSec: number): DetailBlock[] {
  return [
    {
      id: 'ex',
      kind: 'exercise',
      shared: false,
      plan: {
        routes: [
          {
            id: 'main',
            name: 'Main',
            items: [
              { id: 'plank', name: 'Plank', dose: { kind: 'hold', holds: 3, holdSec }, cues: [] },
            ],
          },
        ],
      },
    },
  ]
}

function Harness({ series }: { readonly series: SeriesActionsRow }): React.JSX.Element {
  return <>{useSeriesActions({ series, initialEditOpen: true }).dialogs}</>
}

/** Opens the dialog on `opened`, refreshes the row to `now`, saves with nothing touched. */
async function saveUntouched(
  opened: DetailBlock[],
  now: DetailBlock[],
): Promise<Record<string, unknown>> {
  const user = userEvent.setup()
  const view = render(<Harness series={seriesActionsRow({ details: opened })} />)
  view.rerender(<Harness series={seriesActionsRow({ details: now })} />)
  await user.click(screen.getByRole('button', { name: /^save$/i }))
  await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
  return updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
}

describe('useSeriesActions: details from a dialog left open', () => {
  it('sends no details when the plan moved on elsewhere and the person touched none', async () => {
    const payload = await saveUntouched(planOf(30), planOf(35))
    expect(payload).toMatchObject({ id: 'ser-1' })
    expect(payload).not.toHaveProperty('details')
  })

  it('sends no details when nothing changed at all', async () => {
    const payload = await saveUntouched(planOf(30), planOf(30))
    expect(payload).not.toHaveProperty('details')
  })
})

describe('useSeriesActions: a weekday’s own plan from a dialog left open', () => {
  it('sends the weekday’s new title without the plan the dialog opened with', async () => {
    const friday = (holdSec: number) => ({
      dayVariants: [{ weekday: 5, title: 'Core', details: planOf(holdSec) }],
      weekdays: [1, 5],
    })
    const user = userEvent.setup()
    const view = render(<Harness series={seriesActionsRow(friday(40))} />)
    view.rerender(<Harness series={seriesActionsRow(friday(44))} />)
    await user.type(screen.getByRole('textbox', { name: 'Friday title' }), ' work')
    await user.click(screen.getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({
      dayVariants: [{ weekday: 5, title: 'Core work', keepDetails: true }],
    })
    expect(updateSeriesMock.mock.calls[0]![0].dayVariants[0]).not.toHaveProperty('details')
  })
})
