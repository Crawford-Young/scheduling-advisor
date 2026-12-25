import * as React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventActionsRow, seriesActionsRow } from '../../../tests/mocks/events-table-fixtures'
import {
  useEventActions,
  useSeriesActions,
  type EventActionsRow,
  type SeriesActionsRow,
} from './use-row-actions'

// Issue #444: the Events page rows carry one boolean, `imported`, and hand it
// to the edit form, which shows the "a Google change replaces it" note. The
// form is replaced by a mock that renders the prop it was given.

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}))

vi.mock('@/server/actions/events', () => ({
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))

vi.mock('@/server/actions/series', () => ({
  updateSeries: vi.fn(),
  deleteSeries: vi.fn(),
  countKeptFixedOccurrences: vi.fn().mockResolvedValue({ data: { count: 0 } }),
}))

vi.mock('@/components/forms/event-form-dialog', () => ({
  EventFormDialog: ({
    imported,
    importedFrom,
    initialValues,
  }: {
    imported?: boolean
    importedFrom?: string
    initialValues?: { fixed?: boolean }
  }) => (
    <div role="dialog" aria-label="event-form">
      <span data-testid="evt-imported">{String(imported)}</span>
      <span data-testid="evt-from">{String(importedFrom)}</span>
      <span data-testid="evt-fixed">{String(initialValues?.fixed)}</span>
    </div>
  ),
}))

function EventHarness({ event }: { readonly event: EventActionsRow }): React.JSX.Element {
  const { openEdit, dialogs } = useEventActions({ event, tracked: false })
  return (
    <main>
      <button type="button" onClick={openEdit}>
        edit-event
      </button>
      {dialogs}
    </main>
  )
}

function SeriesHarness(props: {
  readonly series: SeriesActionsRow
  readonly initialEditOpen?: boolean
}): React.JSX.Element {
  const { openEdit, dialogs } = useSeriesActions(props)
  return (
    <main>
      <button type="button" onClick={openEdit}>
        edit-series
      </button>
      {dialogs}
    </main>
  )
}

// The row's start is 2026-12-09T15:00Z; the page rendered before it. Only Date
// is faked so userEvent keeps its real timers.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-09T14:00:00.000Z') })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useEventActions: the edit form learns the row is imported (issue #444)', () => {
  it('passes imported for a one-off Google still writes', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={eventActionsRow({ imported: true })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-imported')).toHaveTextContent('true')
  })

  it('passes whose calendar the row came from', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={eventActionsRow({ imported: true, importedFrom: 'outlook' })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-from')).toHaveTextContent('outlook')
  })

  // #453: the page stayed open while the event started.
  it('drops imported once the event has started by the time the form opens', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={eventActionsRow({ imported: true })} />)
    vi.setSystemTime(new Date('2026-12-09T15:00:00.000Z'))
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-imported')).toHaveTextContent('false')
  })

  it('passes it with the stored Fixed flag, which the form reads live', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={eventActionsRow({ imported: true, fixed: true })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-imported')).toHaveTextContent('true')
    expect(screen.getByTestId('evt-fixed')).toHaveTextContent('true')
  })

  it.each([false, undefined])('passes no note for a row whose flag is %s', async (imported) => {
    const user = userEvent.setup()
    render(<EventHarness event={eventActionsRow({ imported })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-imported')).not.toHaveTextContent('true')
  })
})

describe('useSeriesActions: the edit form learns the series is imported (issue #444)', () => {
  it('passes imported for an imported series', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={seriesActionsRow({ imported: true })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-imported')).toHaveTextContent('true')
  })

  it('passes it when the form opens from the ?edit= deep link', () => {
    render(<SeriesHarness series={seriesActionsRow({ imported: true })} initialEditOpen />)
    expect(screen.getByTestId('evt-imported')).toHaveTextContent('true')
  })

  it.each([false, undefined])('passes no note for a series whose flag is %s', (imported) => {
    render(<SeriesHarness series={seriesActionsRow({ imported })} initialEditOpen />)
    expect(screen.getByTestId('evt-imported')).not.toHaveTextContent('true')
  })
})
