import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seriesActionsRow } from '../../../tests/mocks/events-table-fixtures'
import { useSeriesActions, type SeriesActionsRow } from './use-row-actions'

// "Edit series" on the Events page, the real dialog, for a save that shares
// more: the upcoming sessions it asks about, and the answer it sends.

const updateSeriesMock = vi.hoisted(() => vi.fn())
const countOpenedMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/server/actions/events', () => ({ updateEvent: vi.fn(), deleteEvent: vi.fn() }))
vi.mock('@/server/actions/series-added', () => ({
  countAddedEvents: () => Promise.resolve({ data: { count: 0, deletable: 0, kept: [] } }),
}))
vi.mock('@/server/actions/series', () => ({
  updateSeries: updateSeriesMock,
  deleteSeries: vi.fn(),
  countKeptFixedOccurrences: vi.fn().mockResolvedValue({ data: { count: 0 } }),
}))
vi.mock('@/lib/opened-count', () => ({ fetchOpenedCount: countOpenedMock }))

beforeEach(() => {
  vi.stubEnv('TZ', 'UTC')
  updateSeriesMock.mockReset().mockResolvedValue({ data: {} })
  countOpenedMock.mockReset().mockResolvedValue(9)
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

const SERIES = seriesActionsRow({
  visibility: 'friends',
  location: 'Riverside Gym',
  locationVisible: false,
})

function Harness({ series }: { readonly series: SeriesActionsRow }): React.JSX.Element {
  const { openEdit, dialogs } = useSeriesActions({ series })
  return (
    <>
      <button type="button" onClick={openEdit}>
        edit
      </button>
      {dialogs}
    </>
  )
}

type User = ReturnType<typeof userEvent.setup>

/** Opens the series and presses `shares`, by name. */
async function edit(...shares: readonly string[]): Promise<User> {
  const user = userEvent.setup()
  render(<Harness series={SERIES} />)
  await user.click(screen.getByRole('button', { name: 'edit' }))
  for (const name of shares) await user.click(await screen.findByRole('button', { name }))
  return user
}

async function saved(user: User): Promise<unknown> {
  await user.click(screen.getByRole('button', { name: /^save$/i }))
  await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
  return updateSeriesMock.mock.lastCall![0]
}

describe('useSeriesActions: a series shared more', () => {
  it('counts the sessions of that series, and keeps them unless told otherwise', async () => {
    const user = await edit('Share location')

    expect(
      await screen.findByText('Also show the location of 9 upcoming sessions to friends?'),
    ).toBeVisible()
    expect(countOpenedMock).toHaveBeenCalledExactlyOnceWith({
      seriesId: SERIES.id,
      visibility: 'friends',
      locationVisible: true,
    })
    expect(await saved(user)).toMatchObject({ locationVisible: true, upcomingSharing: 'keep' })
  })

  it('sends the choice to share them too', async () => {
    const user = await edit('Share location')
    await user.click(await screen.findByRole('radio', { name: 'Share them too' }))

    expect(await saved(user)).toMatchObject({ locationVisible: true, upcomingSharing: 'share' })
  })

  it('asks and sends nothing about them when no session would be opened', async () => {
    countOpenedMock.mockResolvedValue(0)
    const user = await edit('Share location')

    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    expect(await saved(user)).not.toHaveProperty('upcomingSharing')
  })

  it('saves while the count is still out, and says nothing about them', async () => {
    countOpenedMock.mockReturnValue(new Promise(() => undefined))
    const user = await edit('Share location')

    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    expect(await saved(user)).not.toHaveProperty('upcomingSharing')
  })

  it('asks and sends nothing about them when the sharing stays', async () => {
    const user = await edit()

    expect(await saved(user)).not.toHaveProperty('upcomingSharing')
    expect(countOpenedMock).not.toHaveBeenCalled()
  })
})
