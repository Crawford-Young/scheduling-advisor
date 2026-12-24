import * as React from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { CalendarEvent as LibraryCalendarEvent } from '@crawfordyoung/ui'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { CalendarClient } from './calendar-client'

// The calendar's edit form, the real dialog, while a check-in moves the
// session's plan on and the page refreshes behind it. The form holds the
// details it opened with, so a save that touches no detail must send none:
// sending them would put the old plan back.

const updateEventMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: updateEventMock,
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn(), createDaySeries: vi.fn() }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/actions/event-bulk', () => ({
  moveEvents: vi.fn(),
  updateSeriesOccurrences: vi.fn(),
  updateSeriesDay: vi.fn(),
}))
vi.mock('@/components/calendar/selection-toolbar', () => ({ SelectionToolbar: () => null }))
vi.mock('@/components/calendar/calendar-navigator', () => ({
  CalendarNavigator: ({ children }: { children: (nav: unknown) => React.ReactNode }) => (
    <>
      {children({
        view: 'week',
        anchor: new Date(2026, 0, 4),
        picked: null,
        goTo: vi.fn(),
        openDay: vi.fn(),
      })}
    </>
  ),
}))
// The library's grid, down to the popover's Edit action.
vi.mock('@/components/calendar/client-week-calendar', () => ({
  ClientWeekCalendar: ({
    events,
    onEventEdit,
  }: {
    events: readonly LibraryCalendarEvent[]
    onEventEdit: (event: LibraryCalendarEvent) => void
  }) => (
    <button type="button" onClick={() => onEventEdit(events[0]!)}>
      edit-chip
    </button>
  ),
}))

const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 8, sleep: 22 }))

function planOf(holdSec: number): DetailBlock[] {
  return [
    { id: 'n', kind: 'note', text: 'Bring water', shared: false },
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

function calendar(details: DetailBlock[]): React.JSX.Element {
  return (
    <CalendarClient
      date="2026-01-04"
      events={[
        {
          id: 'evt-1',
          title: 'Core session',
          start: '2026-01-06T09:00:00.000Z',
          end: '2026-01-06T10:00:00.000Z',
          status: 'pending',
          visibility: 'private',
          imported: false,
          details,
        },
      ]}
      wakeHour={8}
      sleepHour={22}
      dayWindows={DAY_WINDOWS}
      use24h
      defaultVisibility="private"
    />
  )
}

/** The payload of the save numbered `call`, from 1. */
async function sent(call: number): Promise<Record<string, unknown>> {
  await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(call))
  return updateEventMock.mock.calls[call - 1]![0] as Record<string, unknown>
}

beforeEach(() => {
  updateEventMock.mockReset().mockResolvedValue({ data: { id: 'evt-1' } })
})

afterEach(cleanup)

describe('CalendarClient: details from an edit form left open', () => {
  it('sends no details when the plan moved on behind it and the person touched none', async () => {
    const user = userEvent.setup()
    const view = render(calendar(planOf(30)))
    await user.click(screen.getByRole('button', { name: 'edit-chip' }))
    const title = await screen.findByRole('textbox', { name: /^title/i })

    view.rerender(calendar(planOf(35)))
    await user.type(title, ' A')
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    const payload = await sent(1)
    expect(payload).toMatchObject({ id: 'evt-1', title: 'Core session A' })
    expect(payload).not.toHaveProperty('details')
  })

  it('sends no details from a draft kept after a refused save, the plan moved on meanwhile (#49)', async () => {
    let refuse: (reason: Error) => void = () => undefined
    updateEventMock.mockReturnValueOnce(
      new Promise((_, reject) => {
        refuse = reject
      }),
    )
    const user = userEvent.setup()
    const view = render(calendar(planOf(30)))
    await user.click(screen.getByRole('button', { name: 'edit-chip' }))
    await user.type(await screen.findByRole('textbox', { name: /^title/i }), ' A')
    await user.click(screen.getByRole('button', { name: /^save$/i }))
    expect(await sent(1)).not.toHaveProperty('details')

    // The refresh lands before the refusal, so the form opens again on newer rows.
    view.rerender(calendar(planOf(35)))
    refuse(new UnrecognizedActionError('Server Action not found'))
    expect(await screen.findByRole('textbox', { name: /^title/i })).toHaveValue('Core session A')
    await user.click(await screen.findByRole('button', { name: /^save$/i }))

    const payload = await sent(2)
    expect(payload).toMatchObject({ id: 'evt-1', title: 'Core session A' })
    expect(payload).not.toHaveProperty('details')
  })

  it('still sends the details the person changed', async () => {
    const user = userEvent.setup()
    render(calendar(planOf(30)))
    await user.click(screen.getByRole('button', { name: 'edit-chip' }))
    await user.type(await screen.findByDisplayValue('Bring water'), ' and a towel')
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    const [note, plan] = planOf(30)
    expect((await sent(1)).details).toEqual([{ ...note, text: 'Bring water and a towel' }, plan])
  })
})
