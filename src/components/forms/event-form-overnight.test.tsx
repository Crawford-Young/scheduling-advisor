import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'
import { editTimeFields, toSeriesSubmitInput } from './event-form-submit'

// #139: the dialog has one date field, so an end time before the start time
// means the next day ("Ends the next day" under the times). An end equal to the
// start is refused once typed: it would be a zero-length or a 24-hour event.

const ORIGINAL_TZ = process.env['TZ']
const NEXT_DAY_HINT = 'Ends the next day'
const SAME_TIME_ERROR = "End time can't be the same as the start time."
const GAP_ERROR = "This time doesn't exist on this day."
const MON = 1

beforeAll(() => {
  process.env['TZ'] = 'America/New_York'
  // Radix Select needs pointer capture and scrollIntoView, which happy-dom lacks.
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env['TZ']
  else process.env['TZ'] = ORIGINAL_TZ
})

/** A local wall-clock instant in June 2026 (no DST change near it). */
function local(day: number, hour: number, minute = 0): string {
  return new Date(2026, 5, day, hour, minute).toISOString()
}

function props(overrides: Partial<EventFormDialogProps> = {}): EventFormDialogProps {
  return { open: true, onOpenChange: vi.fn(), onSubmit: vi.fn(), use24h: true, ...overrides }
}

async function typeHour(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  hour: string,
): Promise<void> {
  const field = screen.getByRole('spinbutton', { name })
  await user.clear(field)
  await user.type(field, `${hour}{Enter}`)
}

async function save(
  user: ReturnType<typeof userEvent.setup>,
  onSubmit: ReturnType<typeof vi.fn>,
): Promise<EventFormValues> {
  await user.click(screen.getByRole('button', { name: /save/i }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
  return onSubmit.mock.calls[0]![0] as EventFormValues
}

describe('an overnight event (#139)', () => {
  it('creates 22:00 to 02:00 as ending the next day', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...props({
          mode: 'create',
          onSubmit,
          initialValues: { title: 'Night shift', startAt: local(15, 22), endAt: local(15, 23) },
        })}
      />,
    )
    await typeHour(user, 'End time hour', '02')
    expect(screen.queryByText(SAME_TIME_ERROR)).toBeNull()
    expect(screen.getByText(NEXT_DAY_HINT)).toBeInTheDocument()
    const payload = await save(user, onSubmit)
    expect(payload.startAt).toBe(local(15, 22))
    expect(payload.endAt).toBe(local(16, 2))
  })

  it('ties the next-day hint to the end time only, with no invalid mark', async () => {
    render(
      <EventFormDialog
        {...props({
          mode: 'edit',
          initialValues: { title: 'Night shift', startAt: local(15, 22), endAt: local(16, 2) },
        })}
      />,
    )
    const hint = screen.getByText(NEXT_DAY_HINT)
    expect(hint).toHaveClass('text-muted-foreground')
    for (const part of ['hour', 'minute']) {
      const end = screen.getByRole('spinbutton', { name: `End time ${part}` })
      expect(end.getAttribute('aria-describedby')!.split(' ')).toContain(hint.id)
      expect(end).not.toHaveAttribute('aria-invalid')
      const start = screen.getByRole('spinbutton', { name: `Start time ${part}` })
      expect(start).not.toHaveAttribute('aria-describedby')
      expect(start).not.toHaveAttribute('aria-invalid')
    }
    expect(hint.parentElement).toContainElement(
      screen.getByRole('spinbutton', { name: 'End time hour' }),
    )
  })

  it('edits a stored overnight event and saves it untouched as stored', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...props({
          mode: 'edit',
          showRecurrence: false,
          onSubmit,
          initialValues: { title: 'Night shift', startAt: local(15, 22), endAt: local(16, 2) },
        })}
      />,
    )
    expect(screen.queryByText(SAME_TIME_ERROR)).toBeNull()
    expect(screen.queryByText('Fix the end time to save.')).toBeNull()
    const payload = await save(user, onSubmit)
    expect(payload.startAt).toBe(local(15, 22))
    expect(payload.endAt).toBe(local(16, 2))
  })

  it('moves a stored overnight end back onto the start day when it is typed after the start', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...props({
          mode: 'edit',
          onSubmit,
          initialValues: { title: 'Night shift', startAt: local(15, 22), endAt: local(16, 2) },
        })}
      />,
    )
    await typeHour(user, 'End time hour', '23')
    expect(screen.queryByText(NEXT_DAY_HINT)).toBeNull()
    expect((await save(user, onSubmit)).endAt).toBe(local(15, 23))
  })

  it('shows no next-day hint for a same-day event or an all-day one', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...props({ initialValues: { title: 'Day', startAt: local(15, 9), endAt: local(15, 10) } })}
      />,
    )
    expect(screen.queryByText(NEXT_DAY_HINT)).toBeNull()
    cleanup()
    render(
      <EventFormDialog
        {...props({
          initialValues: { title: 'Night', startAt: local(15, 22), endAt: local(16, 2) },
        })}
      />,
    )
    await user.click(screen.getByRole('switch', { name: 'All day' }))
    expect(screen.queryByText(NEXT_DAY_HINT)).toBeNull()
  })

  it('still refuses an end equal to the start, by the time fields', () => {
    render(
      <EventFormDialog
        {...props({
          mode: 'create',
          initialValues: { title: 'X', startAt: local(15, 9), endAt: local(15, 9) },
        })}
      />,
    )
    const error = screen.getByText(SAME_TIME_ERROR)
    expect(error).toHaveClass('text-destructive-text')
    expect(screen.queryByText(NEXT_DAY_HINT)).toBeNull()
    expect(screen.getByRole('spinbutton', { name: 'End time hour' })).toHaveAttribute(
      'aria-invalid',
      'true',
    )
    const saveButton = screen.getByRole('button', { name: /save/i })
    expect(saveButton).toBeDisabled()
    expect(saveButton).toHaveAccessibleDescription('Fix the end time to save.')
  })

  it('keeps the next-day hint and saves the next-day end with Fixed switched on', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...props({
          mode: 'create',
          onSubmit,
          initialValues: { title: 'Night shift', startAt: local(15, 22), endAt: local(16, 2) },
        })}
      />,
    )
    await user.click(screen.getByRole('switch', { name: FIXED_SWITCH_LABEL }))
    const hint = screen.getByText(NEXT_DAY_HINT)
    expect(screen.getByRole('spinbutton', { name: 'End time hour' })).toHaveAttribute(
      'aria-describedby',
      hint.id,
    )
    const payload = await save(user, onSubmit)
    expect(payload).toMatchObject({ fixed: true, endAt: local(16, 2) })
  })

  it('creates an overnight series with a positive length', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...props({
          mode: 'create',
          onSubmit,
          initialValues: {
            title: 'Night shift',
            startAt: local(15, 22),
            endAt: local(15, 23),
            recurrence: { freq: 'daily' },
          },
        })}
      />,
    )
    await typeHour(user, 'End time hour', '06')
    const input = toSeriesSubmitInput(await save(user, onSubmit))
    expect(input).toMatchObject({ startMinutes: 22 * 60, durationMin: 8 * 60 })
  })

  it("shows a series' overnight length as each Per day row's default", () => {
    render(
      <EventFormDialog
        {...props({
          mode: 'edit',
          initialValues: {
            title: 'Night shift',
            startAt: local(15, 22),
            endAt: local(16, 2),
            recurrence: { freq: 'weekly', weekdays: [MON] },
            dayVariants: [{ weekday: MON, title: 'Late' }],
          },
        })}
      />,
    )
    expect(screen.getByRole('spinbutton', { name: 'Monday length' })).toHaveAttribute(
      'placeholder',
      String(4 * 60),
    )
  })

  it("shows a day-long series' length as each Per day row's default", () => {
    render(
      <EventFormDialog
        {...props({
          mode: 'edit',
          initialValues: {
            title: 'On call',
            startAt: local(15, 9),
            endAt: local(16, 9),
            recurrence: { freq: 'weekly', weekdays: [MON] },
            dayVariants: [{ weekday: MON, title: 'Late' }],
          },
        })}
      />,
    )
    expect(screen.getByRole('spinbutton', { name: 'Monday length' })).toHaveAttribute(
      'placeholder',
      String(24 * 60),
    )
  })

  // The clock goes forward at 02:00 on Sun 8 Mar 2026 and back on Sun 1 Nov.
  it.each([
    ['forward', 2, 7],
    ['back', 9, 31],
  ])('shows it as a day on the night the clock goes %s', (_way, month, day) => {
    render(
      <EventFormDialog
        {...props({
          mode: 'edit',
          initialValues: {
            title: 'On call',
            startAt: new Date(2026, month, day, 9).toISOString(),
            endAt: new Date(2026, month, day + 1, 9).toISOString(),
            recurrence: { freq: 'weekly', weekdays: [MON] },
            dayVariants: [{ weekday: MON, title: 'Late' }],
          },
        })}
      />,
    )
    expect(screen.getByRole('spinbutton', { name: 'Monday length' })).toHaveAttribute(
      'placeholder',
      String(24 * 60),
    )
  })

  it('has no axe violations with the next-day hint showing', async () => {
    render(
      <EventFormDialog
        {...props({
          initialValues: { title: 'Night', startAt: local(15, 22), endAt: local(16, 2) },
        })}
      />,
    )
    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    expect(await axe(document.body, options)).toHaveNoViolations()
  })
})

// #139 review: a stored timed row the dialog's one date can't show (over a day
// long, or a fall-back row whose end reads before its start) saves untouched
// with no time, and the next-day hint only says what is true of it.
describe('a stored row the one date cannot show (#139)', () => {
  // New York (EDT) Mon 15 Jun 18:00 to Wed 17 Jun 12:00, and Mon 15 Jun 09:00 to
  // Wed 17 Jun 17:00. Literal instants: `local` reads TZ, set only in beforeAll.
  const LONG_BEFORE = { start: '2026-06-15T22:00:00.000Z', end: '2026-06-17T16:00:00.000Z' }
  const LONG_AFTER = { start: '2026-06-15T13:00:00.000Z', end: '2026-06-17T21:00:00.000Z' }
  // Sun 1 Nov 2026, New York falls back: 01:50 EDT to 01:10 EST, 20 real minutes.
  const FALL_BACK = { start: '2026-11-01T05:50:00.000Z', end: '2026-11-01T06:10:00.000Z' }
  const ROWS = [
    ['over a day long, its end clock before its start', LONG_BEFORE],
    ['over a day long, its end clock after its start', LONG_AFTER],
    ['on a fall-back night, its end reading before its start', FALL_BACK],
  ] as const

  function renderRow(row: { readonly start: string; readonly end: string }, onSubmit = vi.fn()) {
    render(
      <EventFormDialog
        {...props({
          mode: 'edit',
          showRecurrence: false,
          onSubmit,
          initialValues: { title: 'Trip', startAt: row.start, endAt: row.end },
        })}
      />,
    )
    return onSubmit
  }

  it.each(ROWS)('saves a row %s untouched with no time', async (_name, row) => {
    const user = userEvent.setup()
    const onSubmit = renderRow(row)
    await user.clear(screen.getByRole('textbox', { name: /title/i }))
    await user.type(screen.getByRole('textbox', { name: /title/i }), 'Renamed')
    const payload = await save(user, onSubmit)
    expect(payload.title).toBe('Renamed')
    expect(editTimeFields(payload, false, row)).toEqual({})
  })

  it.each(ROWS)('does not say a row %s ends the next day', (_name, row) => {
    renderRow(row)
    expect(screen.queryByText(NEXT_DAY_HINT)).toBeNull()
  })

  it('still says a stored row ends the next day when it does', () => {
    // Mon 15 Jun 22:00 to Tue 16 Jun 23:00: the fields read 22:00-23:00.
    renderRow({ start: local(15, 22), end: local(16, 23) })
    expect(screen.getByText(NEXT_DAY_HINT)).toBeInTheDocument()
  })

  it('sends the time, and says where it ends, once a time on such a row changes', async () => {
    const user = userEvent.setup()
    const onSubmit = renderRow(LONG_BEFORE)
    await typeHour(user, 'Start time hour', '19')
    expect(screen.getByText(NEXT_DAY_HINT)).toBeInTheDocument()
    const payload = await save(user, onSubmit)
    expect(editTimeFields(payload, false, LONG_BEFORE)).toEqual({
      startAt: local(15, 19),
      endAt: local(16, 12),
      allDay: false,
    })
  })

  it('reads the hint before the error, in the order they show', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...props({
          initialValues: {
            title: 'Gap',
            startAt: '2026-03-08T04:30:00.000Z',
            endAt: '2026-03-08T04:45:00.000Z',
          },
        })}
      />,
    )
    await typeHour(user, 'End time hour', '02')
    const hint = screen.getByText(NEXT_DAY_HINT)
    const error = screen.getByText(GAP_ERROR)
    expect(hint.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole('spinbutton', { name: 'End time hour' })).toHaveAttribute(
      'aria-describedby',
      `${hint.id} ${error.id}`,
    )
  })
})

// A stored row whose fields read an end equal to its start: one that ends when it
// starts (the Google import writes such rows), or one exactly a day long.
describe('a stored row that reads an end equal to its start', () => {
  // Mon 15 Jun 2026, 09:00 EDT. Literal instants: `local` reads TZ, set only in beforeAll.
  const NINE = '2026-06-15T13:00:00.000Z'
  const ROWS = [
    ['that ends when it starts', { start: NINE, end: NINE }],
    ['with its seconds apart', { start: '2026-06-15T13:00:05.000Z', end: '2026-06-15T13:00:40Z' }],
    ['exactly a day long', { start: NINE, end: '2026-06-16T13:00:00.000Z' }],
  ] as const

  function renderRow(
    row: { readonly start: string; readonly end: string },
    overrides: Partial<EventFormDialogProps> = {},
  ): void {
    render(
      <EventFormDialog
        {...props({
          mode: 'edit',
          showRecurrence: false,
          initialValues: { title: 'Trip', startAt: row.start, endAt: row.end },
          ...overrides,
        })}
      />,
    )
  }

  function expectRefused(): void {
    expect(screen.getByText(SAME_TIME_ERROR)).toBeInTheDocument()
    const saveButton = screen.getByRole('button', { name: /save/i })
    expect(saveButton).toBeDisabled()
    expect(saveButton).toHaveAccessibleDescription('Fix the end time to save.')
  }

  it.each(ROWS)('saves a new title on a row %s, keeping its instants', async (_name, row) => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    renderRow(row, { onSubmit })
    expect(screen.queryByText(SAME_TIME_ERROR)).toBeNull()
    const title = screen.getByRole('textbox', { name: /title/i })
    await user.clear(title)
    await user.type(title, 'Renamed')
    const payload = await save(user, onSubmit)
    expect(payload).toMatchObject({ title: 'Renamed', startAt: row.start, endAt: row.end })
    expect(payload).not.toHaveProperty('wallClockSlot')
    expect(editTimeFields(payload, false, row)).toEqual({})
  })

  it('saves it with Fixed switched on, its time untouched', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    renderRow(ROWS[0][1], { onSubmit })
    await user.click(screen.getByRole('switch', { name: FIXED_SWITCH_LABEL }))
    expect(screen.queryByText(SAME_TIME_ERROR)).toBeNull()
    const payload = await save(user, onSubmit)
    expect(payload).toMatchObject({ fixed: true, startAt: NINE, endAt: NINE })
  })

  it('saves a day-long series with the length it was seeded with', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    const { start, end } = ROWS[2][1]
    renderRow(ROWS[2][1], {
      onSubmit,
      showRecurrence: true,
      initialValues: {
        title: 'Shift',
        startAt: start,
        endAt: end,
        recurrence: { freq: 'weekly', weekdays: [MON] },
      },
    })
    expect(await save(user, onSubmit)).toMatchObject({ startAt: start, endAt: end })
  })

  it('refuses it once both times moved to another equal pair, and takes it back as seeded', async () => {
    const user = userEvent.setup()
    renderRow(ROWS[0][1])
    await typeHour(user, 'Start time hour', '10')
    await typeHour(user, 'End time hour', '10')
    expectRefused()
    await typeHour(user, 'Start time hour', '09')
    await typeHour(user, 'End time hour', '09')
    expect(screen.queryByText(SAME_TIME_ERROR)).toBeNull()
    expect(screen.getByRole('button', { name: /save/i })).toBeEnabled()
  })

  it('refuses a draft moved to an equal pair, measured against the stored row', () => {
    renderRow(ROWS[0][1], {
      initialValues: { title: 'Trip', startAt: local(15, 10), endAt: local(15, 10) },
      baselineValues: { title: 'Trip', startAt: local(15, 9), endAt: local(15, 10) },
    })
    expectRefused()
  })

  it('refuses an edit whose stored row has no end and shows the default one', () => {
    renderRow(ROWS[0][1], { initialValues: { title: 'Trip', startAt: local(15, 10) } })
    expectRefused()
  })
})

// New York springs forward on Sunday 2026-03-08: 02:00-03:00 does not exist.
describe('an overnight end in a spring-forward gap (#139)', () => {
  // Saturday 2026-03-07 23:30 EST to 23:45 EST; the end hour is retyped to 02 (02:45).
  const SATURDAY = { startAt: '2026-03-08T04:30:00.000Z', endAt: '2026-03-08T04:45:00.000Z' }

  it('refuses a one-off whose next-day end the clocks skip', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...props({ initialValues: { title: 'Gap', ...SATURDAY } })} />)
    await typeHour(user, 'End time hour', '02')
    expect(screen.getByText(GAP_ERROR)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
  })

  it("sends a series' typed overnight slot with its positive length", async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...props({
          mode: 'create',
          onSubmit,
          initialValues: { title: 'Gap', ...SATURDAY, recurrence: { freq: 'daily' } },
        })}
      />,
    )
    await typeHour(user, 'End time hour', '02')
    expect(screen.queryByText(GAP_ERROR)).toBeNull()
    const payload = await save(user, onSubmit)
    // 23:30 to 02:45 the next morning, as typed: 195 wall-clock minutes.
    expect(payload.wallClockSlot).toEqual({ startMinutes: 23 * 60 + 30, durationMin: 195 })
    expect(screen.getByText(NEXT_DAY_HINT)).toBeInTheDocument()
  })
})
