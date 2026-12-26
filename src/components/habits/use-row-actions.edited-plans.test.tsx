import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seriesActionsRow } from '../../../tests/mocks/events-table-fixtures'
import { EDITED_PLANS_ERROR } from '@/lib/edited-plans'
import { useSeriesActions } from './use-row-actions'

// A series save that would remove sessions with an edited plan (#1152): the
// real edit dialog stays open behind the question.

const updateSeriesMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}))

vi.mock('sonner', () => ({ toast: { error: toastErrorMock, success: vi.fn() } }))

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

const refusal = (...ids: string[]) => ({
  error: EDITED_PLANS_ERROR,
  editedPlans: ids.map((id) => ({
    id,
    title: `Session ${id}`,
    date: '2026-01-06',
    // 18:30 on the clock of wherever the test runs.
    startAt: new Date(2026, 0, 6, 18, 30).toISOString(),
  })),
})

beforeEach(() => {
  toastErrorMock.mockClear()
  updateSeriesMock.mockReset().mockResolvedValue({ data: {} })
})

afterEach(cleanup)

function Harness({ use24h }: { readonly use24h?: boolean }): React.JSX.Element {
  const series = seriesActionsRow({})
  return <>{useSeriesActions({ series, use24h, initialEditOpen: true }).dialogs}</>
}

async function save(use24h?: boolean): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup()
  render(<Harness use24h={use24h} />)
  await user.type(screen.getByRole('textbox', { name: /title/i }), ' work')
  await user.click(screen.getByRole('button', { name: /^save$/i }))
  await screen.findByRole('alertdialog')
  return user
}

describe('useSeriesActions: a save that would remove edited plans', () => {
  it.each([
    ['12', undefined, 'Session a, Tue, Jan 6, 6:30 PM'],
    ['24', true, 'Session a, Tue, Jan 6, 18:30'],
  ])('names each session with its time on the %s-hour clock', async (_, use24h, line) => {
    updateSeriesMock.mockResolvedValueOnce(refusal('a'))
    await save(use24h)

    expect(screen.getByText(line)).toBeInTheDocument()
  })

  it('leaves the series and the typed form as they were on Cancel', async () => {
    updateSeriesMock.mockResolvedValueOnce(refusal('a'))
    const user = await save()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: /title/i }).value).toMatch(
      / work$/,
    )
    expect(screen.getByRole('button', { name: /^save$/i })).toHaveFocus()
    expect(updateSeriesMock).toHaveBeenCalledTimes(1)
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('saves again with the named sessions, and asks again for a new one', async () => {
    updateSeriesMock.mockResolvedValueOnce(refusal('a')).mockResolvedValueOnce(refusal('a', 'b'))
    const user = await save()

    await user.click(screen.getByRole('button', { name: 'Save anyway' }))
    expect(await screen.findByText(/^Session b,/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save anyway' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const [first, second, third] = updateSeriesMock.mock.calls.map(([input]) => input)
    expect(first).not.toHaveProperty('replaceEditedPlans')
    expect(second).toEqual({ ...first, replaceEditedPlans: ['a'] })
    expect(third).toEqual({ ...first, replaceEditedPlans: ['a', 'b'] })
  })
})
