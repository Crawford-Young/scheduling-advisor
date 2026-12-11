import { StrictMode } from 'react'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { seriesActionsRow } from '../../../tests/mocks/events-table-fixtures'
import { EditSeriesDeepLink } from './edit-series-deep-link'

const calls = vi.hoisted(() => [] as unknown[])
const nav = vi.hoisted(() => ({ replace: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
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

function setLocation(path: string): void {
  window.history.replaceState(null, '', path)
}

function lastClosed(): () => void {
  return (calls[calls.length - 1] as { onEditClosed: () => void }).onEditClosed
}

function renderLink(strict = false): ReturnType<typeof render> {
  const ui = <EditSeriesDeepLink series={seriesActionsRow()} use24h shareDetailsByDefault={false} />
  return render(strict ? <StrictMode>{ui}</StrictMode> : ui)
}

describe('EditSeriesDeepLink', () => {
  beforeEach(() => {
    nav.replace.mockClear()
    calls.length = 0
    setLocation('/events?edit=s1')
  })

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
    setLocation('/events?edit=s1&q=swim')
    renderLink()
    lastClosed()()
    expect(nav.replace).toHaveBeenCalledWith('/events?q=swim', { scroll: false })
  })

  it('replaces with the bare path when `edit` was the only param', () => {
    renderLink()
    lastClosed()()
    expect(nav.replace).toHaveBeenCalledWith('/events', { scroll: false })
  })

  it('builds the URL from the location at close time, keeping a later `q` change', () => {
    renderLink()
    setLocation('/events?edit=s1&q=run')
    lastClosed()()
    expect(nav.replace).toHaveBeenCalledWith('/events?q=run', { scroll: false })
  })

  it('replaces at most once, so a second close cannot pre-empt later navigation', () => {
    renderLink()
    const closed = lastClosed()
    closed()
    closed()
    expect(nav.replace).toHaveBeenCalledTimes(1)
  })

  it('does not replace after unmount (a save resolving once the user left)', () => {
    const { unmount } = renderLink()
    const closed = lastClosed()
    unmount()
    closed()
    expect(nav.replace).not.toHaveBeenCalled()
  })

  it('still replaces under StrictMode double-mounting effects', () => {
    renderLink(true)
    lastClosed()()
    expect(nav.replace).toHaveBeenCalledTimes(1)
  })
})
