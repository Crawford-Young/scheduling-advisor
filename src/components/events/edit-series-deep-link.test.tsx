import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { seriesActionsRow } from '../../../tests/mocks/events-table-fixtures'
import { EditSeriesDeepLink } from './edit-series-deep-link'

const calls = vi.hoisted(() => [] as unknown[])
const nav = vi.hoisted(() => ({ replace: vi.fn(), search: 'edit=s1' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  usePathname: () => '/events',
  useSearchParams: () => new URLSearchParams(nav.search),
}))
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
      onEditClosed: expect.any(Function),
    })
  })

  it('drops only `edit` from the URL when the dialog closes, so the same link opens it again (#617)', () => {
    nav.replace.mockClear()
    nav.search = 'edit=s1&q=swim'
    calls.length = 0
    render(<EditSeriesDeepLink series={seriesActionsRow()} use24h shareDetailsByDefault={false} />)
    ;(calls[0] as { onEditClosed: () => void }).onEditClosed()
    expect(nav.replace).toHaveBeenCalledWith('/events?q=swim', { scroll: false })
  })

  it('replaces with the bare path when `edit` was the only param', () => {
    nav.replace.mockClear()
    nav.search = 'edit=s1'
    calls.length = 0
    render(<EditSeriesDeepLink series={seriesActionsRow()} use24h shareDetailsByDefault={false} />)
    ;(calls[0] as { onEditClosed: () => void }).onEditClosed()
    expect(nav.replace).toHaveBeenCalledWith('/events', { scroll: false })
  })
})
