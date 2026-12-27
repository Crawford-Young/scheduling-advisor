import * as React from 'react'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { CalendarEvent as LibraryCalendarEvent } from '@crawfordyoung/ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CalendarClient } from './calendar-client'

// The chip's short form is open, or was just saved, while a refresh brings its
// row back changed. The form still holds what it opened with. The edit sheet
// then shows the row as it is now plus what was typed, and a save sends only
// what was typed.

const mocks = vi.hoisted(() => ({
  updateEvent: vi.fn(),
  updateSeriesOccurrences: vi.fn(),
  updateSeriesDay: vi.fn(),
  refresh: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: mocks.refresh, replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('@crawfordyoung/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@crawfordyoung/ui')>()),
  toast: { error: mocks.toastError },
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: mocks.updateEvent,
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn(), createDaySeries: vi.fn() }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/actions/event-bulk', () => ({
  moveEvents: vi.fn(),
  updateSeriesOccurrences: mocks.updateSeriesOccurrences,
  updateSeriesDay: mocks.updateSeriesDay,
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

// The real library chip over its own copy of the event, which it re-seeds at
// each bump of the token, as the real grid does.
vi.mock('@/components/calendar/client-week-calendar', async () => {
  const { CalendarEventChip } =
    await vi.importActual<typeof import('@crawfordyoung/ui')>('@crawfordyoung/ui')
  return {
    ClientWeekCalendar: ({
      events,
      resyncToken,
      onEventEdit,
    }: {
      events: readonly LibraryCalendarEvent[]
      resyncToken: number
      onEventEdit: (event: LibraryCalendarEvent) => void
    }) => {
      const [drawn, setDrawn] = React.useState({ event: events[0]!, token: resyncToken })
      if (drawn.token !== resyncToken) setDrawn({ event: events[0]!, token: resyncToken })
      return (
        <CalendarEventChip
          event={drawn.event}
          style={{}}
          onEdit={(event: LibraryCalendarEvent) => {
            setDrawn((now) => ({ ...now, event }))
            onEventEdit(event)
          }}
        />
      )
    },
  }
})

type Row = React.ComponentProps<typeof CalendarClient>['events'][number]

const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 6, sleep: 22 }))
/** Tuesday 6 January 2026 at this hour, on the viewer's clock. */
const tuesday = (hour: number): string => new Date(2026, 0, 6, hour).toISOString()

const PRIVATE = {
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
} as const
const SHARED = { visibility: 'friends', locationVisible: true, descriptionVisible: true } as const

const ROW: Row = {
  id: 'evt-1',
  title: 'Pottery',
  start: tuesday(10),
  end: tuesday(11),
  location: 'Studio A',
  description: 'Bring an apron',
  color: 'green',
  status: 'pending',
  imported: false,
  ...PRIVATE,
}

const NINE_TO_TEN = { start: tuesday(9), end: tuesday(10) }

const SERIES_INFO = {
  s1: {
    pattern: 'Tue, Thu: 1 variant',
    href: '/events?edit=s1',
    hasVariants: true,
    timeZone: 'UTC',
    times: [{ weekday: 2, slot: 0, startMinutes: 600 }],
    sharing: { ...PRIVATE, details: [] },
  },
}

function calendar(row: Row): React.ReactElement {
  return (
    <CalendarClient
      date="2026-01-04"
      events={[row]}
      wakeHour={6}
      sleepHour={22}
      dayWindows={DAY_WINDOWS}
      use24h
      defaultVisibility="friends"
      shareDetailsByDefault
      seriesInfo={SERIES_INFO}
    />
  )
}

type User = ReturnType<typeof userEvent.setup>
type Sent = Readonly<Record<string, unknown>>

/** The scopes an edit can be saved for, and what each sends as the edit's fields. */
const SCOPES = [
  { scope: 'a one-off', answer: null, action: mocks.updateEvent, series: false },
  { scope: 'this event', answer: 'This event', action: mocks.updateEvent, series: true },
  {
    scope: 'all in series',
    answer: 'All in series',
    action: mocks.updateSeriesOccurrences,
    series: true,
  },
  { scope: 'every weekday', answer: /^Every Tuesday/, action: mocks.updateSeriesDay, series: true },
] as const
type Scope = (typeof SCOPES)[number]
/** A weekday has a title and a time of its own only, so other edits don't offer it. */
const WORD_SCOPES = SCOPES.filter(({ scope }) => scope !== 'every weekday')
/** What a save names the event and the time it saw by. */
const NOT_FIELDS: ReadonlySet<string> = new Set(['id', 'eventId', 'timeSeen'])

function rowFor(scope: Scope, more: Partial<Row> = {}): Row {
  return { ...ROW, ...(scope.series ? { seriesId: 's1' } : {}), ...more }
}

async function openShortForm(user: User, title = 'Pottery'): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: new RegExp(`^${title}`) }))
  await user.click(await screen.findByRole('button', { name: 'Edit' }))
  return screen.getByRole('dialog')
}

async function fill(user: User, field: HTMLElement, text: string): Promise<void> {
  await user.clear(field)
  if (text !== '') await user.type(field, text)
}

async function typeHour(user: User, form: HTMLElement, name: RegExp, hour: string): Promise<void> {
  const field = within(form).getByRole('spinbutton', { name })
  await fill(user, field, hour)
  await user.tab()
}

/** The short form's Save, which opens the edit sheet. */
async function toSheet(user: User, form: HTMLElement): Promise<HTMLElement> {
  await user.click(within(form).getByRole('button', { name: /^save$/i }))
  return screen.findByRole('dialog', { name: 'Edit event' })
}

/** Saves the sheet, answers the series question, and returns the one call's fields. */
async function saveSheet(user: User, sheet: HTMLElement, scope: Scope): Promise<Sent> {
  await user.click(within(sheet).getByRole('button', { name: 'Save' }))
  if (scope.answer !== null) {
    await user.click(await screen.findByRole('button', { name: scope.answer }))
  }
  await waitFor(() => expect(scope.action).toHaveBeenCalledTimes(1))
  const { fields, ...call } = scope.action.mock.calls[0]![0] as Record<string, unknown>
  const sent = { ...call, ...(fields as object | undefined) }
  return Object.fromEntries(Object.entries(sent).filter(([key]) => !NOT_FIELDS.has(key)))
}

const field = (sheet: HTMLElement, name: string): HTMLElement =>
  within(sheet).getByRole('textbox', { name })
const clock = (sheet: HTMLElement, name: string): HTMLElement =>
  within(sheet).getByRole('spinbutton', { name })

beforeEach(() => {
  vi.stubEnv('TZ', 'UTC')
  vi.clearAllMocks()
  mocks.updateEvent.mockResolvedValue({ event: { id: 'evt-1' } })
  mocks.updateSeriesOccurrences.mockResolvedValue({ data: { count: 1 } })
  mocks.updateSeriesDay.mockResolvedValue({ data: { count: 1 } })
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

describe.each(SCOPES)('CalendarClient: a short form older than its row, $scope', (scope) => {
  it('sends only the title typed in the sheet over the row as it is now', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(rowFor(scope)))
    const form = await openShortForm(user)
    rerender(calendar(rowFor(scope, { location: 'Studio B', end: tuesday(12) })))

    const sheet = await toSheet(user, form)
    expect(field(sheet, 'Location')).toHaveValue('Studio B')
    expect(clock(sheet, 'End time hour')).toHaveValue('12')
    await fill(user, field(sheet, 'Title'), 'Wheel throwing')

    expect(await saveSheet(user, sheet, scope)).toEqual({ title: 'Wheel throwing' })
  })

  it('puts an end typed in the short form over the start stored now', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(rowFor(scope, NINE_TO_TEN)))
    const form = await openShortForm(user)
    await typeHour(user, form, /^end.*hour/i, '11')
    rerender(calendar(rowFor(scope, { start: tuesday(8), end: tuesday(10) })))

    const sheet = await toSheet(user, form)
    expect(clock(sheet, 'Start time hour')).toHaveValue('08')
    expect(clock(sheet, 'End time hour')).toHaveValue('11')

    expect(await saveSheet(user, sheet, scope)).toMatchObject({
      startAt: tuesday(8),
      endAt: tuesday(11),
    })
    expect(scope.action.mock.calls[0]![0]).toHaveProperty('timeSeen', {
      startAt: tuesday(8),
      endAt: tuesday(10),
      allDay: false,
    })
  })

  // The short form has no sharing fields: the sheet takes them from the row as
  // it opens, so an edit of the words says nothing of them.
  it.each([
    ['the level', { visibility: 'private' }],
    ['the location switch', { locationVisible: false }],
    ['the note switch', { descriptionVisible: false }],
    ['all three', PRIVATE],
    ['all three on', SHARED],
  ] as const)('keeps the saved sharing when only the title changes: %s', async (_what, saved) => {
    const user = userEvent.setup()
    const opened = saved === SHARED ? PRIVATE : SHARED
    const { rerender } = render(calendar(rowFor(scope, opened)))
    const form = await openShortForm(user)
    rerender(calendar(rowFor(scope, { ...opened, ...saved })))

    const sheet = await toSheet(user, form)
    const shown = { ...opened, ...saved }
    expect(within(sheet).getByRole('combobox', { name: 'Visibility' })).toHaveTextContent(
      shown.visibility === 'private' ? /private/i : /friends/i,
    )
    await fill(user, field(sheet, 'Title'), 'Wheel throwing')

    expect(await saveSheet(user, sheet, scope)).toEqual({ title: 'Wheel throwing' })
  })

  it('keeps the saved sharing when the row changes under the open sheet', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(rowFor(scope, SHARED)))
    const sheet = await toSheet(user, await openShortForm(user))
    rerender(calendar(rowFor(scope, PRIVATE)))
    await fill(user, field(sheet, 'Title'), 'Wheel throwing')

    expect(await saveSheet(user, sheet, scope)).toEqual({ title: 'Wheel throwing' })
  })
})

describe.each(WORD_SCOPES)('CalendarClient: the words of an older short form, $scope', (scope) => {
  it('shows the row as it is now, and sends only the location typed in the sheet', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(rowFor(scope)))
    const form = await openShortForm(user)
    rerender(
      calendar(
        rowFor(scope, {
          title: 'Wheel throwing',
          description: 'Bring clay',
          color: 'blue',
          end: tuesday(12),
        }),
      ),
    )

    const sheet = await toSheet(user, form)
    expect(field(sheet, 'Title')).toHaveValue('Wheel throwing')
    expect(field(sheet, 'Description')).toHaveValue('Bring clay')
    expect(clock(sheet, 'End time hour')).toHaveValue('12')
    await fill(user, field(sheet, 'Location'), 'Studio Q')

    expect(await saveSheet(user, sheet, scope)).toEqual({ location: 'Studio Q' })
  })

  it('keeps what was typed in the short form over the new row', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(rowFor(scope)))
    const form = await openShortForm(user)
    await fill(user, within(form).getByRole('textbox', { name: 'Location' }), 'Studio Q')
    await fill(user, within(form).getByRole('textbox', { name: 'Description' }), '')
    rerender(calendar(rowFor(scope, { title: 'Wheel throwing', location: 'Studio B' })))

    const sheet = await toSheet(user, form)
    expect(field(sheet, 'Title')).toHaveValue('Wheel throwing')
    expect(field(sheet, 'Location')).toHaveValue('Studio Q')
    expect(field(sheet, 'Description')).toHaveValue('')

    expect(await saveSheet(user, sheet, scope)).toEqual({
      location: 'Studio Q',
      description: null,
    })
  })
})

describe('CalendarClient: a short form older than its row', () => {
  it('opens over the stored time, and says so, when the typed end would come before it', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar({ ...ROW, ...NINE_TO_TEN }))
    const form = await openShortForm(user)
    await typeHour(user, form, /^end.*hour/i, '11')
    rerender(calendar({ ...ROW, start: tuesday(14), end: tuesday(15) }))

    const sheet = await toSheet(user, form)
    expect(clock(sheet, 'Start time hour')).toHaveValue('14')
    expect(clock(sheet, 'End time hour')).toHaveValue('15')
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
      'The time is now Tue, Jan 6, 14:00 - 15:00. Your change would end before it starts.',
    )
  })

  it.each([
    { stored: 'to the end of its day', end: new Date(2026, 0, 6, 23, 59).toISOString() },
    { stored: 'to the next midnight', end: new Date(2026, 0, 7).toISOString() },
  ])('opens over a time an all-day event got since, unasked, stored $stored', async ({ end }) => {
    const user = userEvent.setup()
    const { rerender } = render(calendar({ ...ROW, start: tuesday(0), end, allDay: true }))
    const form = await openShortForm(user)
    await fill(user, within(form).getByRole('textbox', { name: 'Title' }), 'Glazing')
    rerender(calendar({ ...ROW, start: tuesday(14), end: tuesday(15) }))

    const sheet = await toSheet(user, form)
    expect(field(sheet, 'Title')).toHaveValue('Glazing')
    expect(clock(sheet, 'Start time hour')).toHaveValue('14')
    expect(clock(sheet, 'End time hour')).toHaveValue('15')
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('has nothing to discard when nothing was typed', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(ROW))
    const form = await openShortForm(user)
    rerender(calendar({ ...ROW, title: 'Wheel throwing' }))

    const sheet = await toSheet(user, form)
    await user.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit event' })).toBeNull())
    expect(screen.getByRole('button', { name: /^Wheel throwing/ })).toBeInTheDocument()
  })
})
