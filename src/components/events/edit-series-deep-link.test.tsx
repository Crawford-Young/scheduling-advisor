import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { seriesActionsRow } from '../../../tests/mocks/events-table-fixtures'
import { EditSeriesDeepLink } from './edit-series-deep-link'

const calls = vi.hoisted(() => [] as unknown[])
vi.mock('@/components/habits/use-row-actions', () => ({
  useSeriesActions: (args: { series: { title: string } }) => {
    calls.push(args)
    return {
      isPending: false,
      openEdit: vi.fn(),
      openDelete: vi.fn(),
      dialogs: <div role="dialog" aria-label={`Edit ${args.series.title}`} />,
    }
  },
}))

describe('EditSeriesDeepLink', () => {
  it("opens the named series' edit dialog on arrival, wherever its row is paged", () => {
    const series = seriesActionsRow({ title: 'Swim' })
    render(<EditSeriesDeepLink series={series} use24h shareDetailsByDefault={false} />)
    expect(screen.getByRole('dialog', { name: 'Edit Swim' })).toBeInTheDocument()
    expect(calls[0]).toEqual({
      series,
      use24h: true,
      shareDetailsByDefault: false,
      initialEditOpen: true,
    })
  })
})
