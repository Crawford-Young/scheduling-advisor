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

vi.mock('@/server/actions/series', () => ({
  updateSeries: updateSeriesMock,
  deleteSeries: vi.fn(),
  countKeptFixedOccurrences: vi.fn().mockResolvedValue({ data: { count: 0 } }),
}))

const refusal = (...ids: string[]) => ({
  error: EDITED_PLANS_ERROR,
  editedPlans: ids.map((id) => ({ id, title: `Session ${id}`, date: '2026-01-06' })),
})

beforeEach(() => {
  toastErrorMock.mockClear()
  updateSeriesMock.mockReset().mockResolvedValue({ data: {} })
})

afterEach(cleanup)

function Harness(): React.JSX.Element {
  return <>{useSeriesActions({ series: seriesActionsRow({}), initialEditOpen: true }).dialogs}</>
}

async function save(): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup()
  render(<Harness />)
  await user.type(screen.getByRole('textbox', { name: /title/i }), ' work')
  await user.click(screen.getByRole('button', { name: /^save$/i }))
  await screen.findByRole('alertdialog')
  return user
}

describe('useSeriesActions: a save that would remove edited plans', () => {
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

    await user.click(screen.getByRole('button', { name: 'Save and remove' }))
    expect(await screen.findByText(/^Session b,/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save and remove' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const [first, second, third] = updateSeriesMock.mock.calls.map(([input]) => input)
    expect(first).not.toHaveProperty('replaceEditedPlans')
    expect(second).toEqual({ ...first, replaceEditedPlans: ['a'] })
    expect(third).toEqual({ ...first, replaceEditedPlans: ['a', 'b'] })
  })
})
