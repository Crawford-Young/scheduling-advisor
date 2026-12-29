import * as React from 'react'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CalendarClient } from './calendar-client'

// A refresh can move an event to another day while its chip's short form is
// open. The real grid draws a chip inside its day's column, so the grid waits
// for the form to close before it takes the new rows.

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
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

type Row = React.ComponentProps<typeof CalendarClient>['events'][number]

const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 6, sleep: 22 }))
/** This day of January 2026 at this hour, on the viewer's clock. */
const january = (day: number, hour: number): string => new Date(2026, 0, day, hour).toISOString()

const ROW: Row = {
  id: 'evt-1',
  title: 'Pottery',
  start: january(6, 10),
  end: january(6, 11),
  location: 'Studio A',
  description: null,
  color: 'green',
  status: 'pending',
  imported: false,
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
}
/** The same event, saved elsewhere on Thursday with a new place. */
const MOVED: Row = { ...ROW, start: january(8, 10), end: january(8, 11), location: 'Studio B' }

function calendar(row: Row): React.ReactElement {
  return (
    <CalendarClient
      date="2026-01-04"
      events={[row]}
      wakeHour={6}
      sleepHour={22}
      dayWindows={DAY_WINDOWS}
      use24h
      defaultVisibility="private"
      shareDetailsByDefault={false}
    />
  )
}

/** The chip of the event: its button names it and its hours. */
const chip = (): HTMLElement => screen.getByRole('button', { name: /^Pottery/ })
/** Every element above the chip, its day column among them. */
function above(element: HTMLElement): HTMLElement[] {
  const found: HTMLElement[] = []
  for (let node = element.parentElement; node !== null; node = node.parentElement) found.push(node)
  return found
}

async function openShortForm(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(chip())
  await user.click(await screen.findByRole('button', { name: 'Edit' }))
  return screen.getByRole('dialog')
}

afterEach(cleanup)

describe('a refresh that moves an event to another day under its short form', () => {
  it('leaves the form open with what was typed', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(ROW))
    const form = await openShortForm(user)
    const title = within(form).getByDisplayValue('Pottery')
    await user.type(title, ' class')

    rerender(calendar(MOVED))

    expect(title).toBeInTheDocument()
    expect(title).toHaveValue('Pottery class')
  })

  it('draws the event on its new day at once under an untouched form', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(ROW))
    const before = above(chip())
    await openShortForm(user)

    rerender(calendar(MOVED))

    await waitFor(() => expect(above(chip())[1]).not.toBe(before[1]))
  })

  it('draws the event on its new day once the form has closed', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(ROW))
    const before = above(chip())
    const form = await openShortForm(user)
    await user.type(within(form).getByDisplayValue('Pottery'), ' class')

    rerender(calendar(MOVED))
    await user.keyboard('{Escape}')

    await waitFor(() => expect(above(chip())[1]).not.toBe(before[1]))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens the sheet over the row as it is now, with what was typed', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(ROW))
    const form = await openShortForm(user)
    await user.type(within(form).getByDisplayValue('Pottery'), ' class')

    rerender(calendar(MOVED))
    await user.click(within(form).getByRole('button', { name: /^save$/i }))

    const sheet = await screen.findByRole('dialog', { name: 'Edit event' })
    expect(within(sheet).getByDisplayValue('Pottery class')).toBeInTheDocument()
    expect(within(sheet).getByDisplayValue('Studio B')).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: 'January 8, 2026' })).toBeInTheDocument()
  })

  it('keeps a clock typed while the event was made all day elsewhere', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(ROW))
    const form = await openShortForm(user)
    const [startHour] = within(form).getAllByRole('spinbutton', { name: /hour/i })
    await user.clear(startHour!)
    await user.type(startHour!, '9')
    await user.tab()

    rerender(calendar({ ...ROW, start: january(6, 0), end: january(7, 0), allDay: true }))
    await user.click(within(form).getByRole('button', { name: /^save$/i }))

    const sheet = await screen.findByRole('dialog', { name: 'Edit event' })
    expect(within(sheet).getByRole('switch', { name: /all day/i })).not.toBeChecked()
    expect(within(sheet).getAllByRole('spinbutton', { name: /hour/i })[0]).toHaveValue('09')
  })
})
