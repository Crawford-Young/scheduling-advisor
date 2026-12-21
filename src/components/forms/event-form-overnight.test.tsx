import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'
import { toSeriesSubmitInput } from './event-form-submit'

// #139: the dialog has one date field, so an end time before the start time
// means the next day ("Ends the next day" under the times). An end equal to the
// start is still refused: it would be a zero-length or a 24-hour event.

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

  it('ties the next-day hint to the time fields, with no invalid mark', async () => {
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
    for (const name of ['Start time hour', 'End time hour', 'End time minute']) {
      const field = screen.getByRole('spinbutton', { name })
      expect(field.getAttribute('aria-describedby')!.split(' ')).toContain(hint.id)
      expect(field).not.toHaveAttribute('aria-invalid')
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
        {...props({ initialValues: { title: 'X', startAt: local(15, 9), endAt: local(15, 9) } })}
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
