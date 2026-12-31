import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import { EventFormDialog, TIME_GAP_ERROR } from './event-form-dialog'
import { HIT_AREA_CLASS } from '@/lib/hit-area'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'
import { editTimeFields, toRepeatOnCreateInputs, toSeriesSubmitInput } from './event-form-submit'

// Radix Select relies on pointer-capture + scrollIntoView DOM APIs happy-dom
// does not implement; stub them so the Repeat select can be driven in tests.
beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeProps(overrides: Partial<EventFormDialogProps> = {}): EventFormDialogProps {
  return {
    open: true,
    onOpenChange: vi.fn(),
    onSubmit: vi.fn(),
    ...overrides,
  }
}

/** Opens a Radix Select combobox and clicks the option with the given text. */
async function selectComboboxOption(
  user: ReturnType<typeof userEvent.setup>,
  comboboxName: string,
  optionText: string,
): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: comboboxName }))
  const listbox = await screen.findByRole('listbox')
  await user.click(within(listbox).getByText(optionText))
}

// ═══════════════════════════════════════════════════════════════════════════════
// Open / close + header
// ═══════════════════════════════════════════════════════════════════════════════

describe('open / close + header', () => {
  it('renders the dialog when open=true', () => {
    render(<EventFormDialog {...makeProps()} />)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('does not render the dialog when open=false', () => {
    render(<EventFormDialog {...makeProps({ open: false })} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows "New event" heading when no initialValues', () => {
    render(<EventFormDialog {...makeProps()} />)
    expect(screen.getByRole('heading', { name: /new event/i })).toBeInTheDocument()
  })

  it('shows "Edit event" heading when initialValues are provided', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { title: 'X' } })} />)
    expect(screen.getByRole('heading', { name: /edit event/i })).toBeInTheDocument()
  })

  // The description says what this dialog does, not both modes at once.
  it('describes a new event as creating one', () => {
    render(<EventFormDialog {...makeProps()} />)
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Create an event.')
  })

  it('describes an edit as editing the event details', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { title: 'X' } })} />)
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Edit event details.')
  })

  it('names the series when that is what it edits', () => {
    render(
      <EventFormDialog
        {...makeProps({ mode: 'edit', editsSeries: true, initialValues: { title: 'X' } })}
      />,
    )
    expect(screen.getByRole('heading', { name: 'Edit series' })).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Edit series details.')
  })

  it('shows "New event" when mode="create" despite seeded initialValues (create defaults)', () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          initialValues: {
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
            allDay: false,
          },
        })}
      />,
    )
    expect(screen.getByRole('heading', { name: /new event/i })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /edit event/i })).not.toBeInTheDocument()
  })

  it('shows "Edit event" when mode="edit"', () => {
    render(<EventFormDialog {...makeProps({ mode: 'edit', initialValues: { title: 'X' } })} />)
    expect(screen.getByRole('heading', { name: /edit event/i })).toBeInTheDocument()
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// No type / social / recurrence surfaces
// ═══════════════════════════════════════════════════════════════════════════════

describe('surfaces that no longer exist', () => {
  it('renders no type picker (radiogroup)', () => {
    render(<EventFormDialog {...makeProps()} />)
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
  })

  it('renders no goal target date field', () => {
    render(<EventFormDialog {...makeProps()} />)
    // Only one "pick a date" affordance (the task date), no separate goal date.
    expect(screen.getAllByRole('button', { name: /pick a date/i })).toHaveLength(1)
  })

  it('renders no social section', () => {
    render(<EventFormDialog {...makeProps()} />)
    expect(screen.queryByText(/social/i)).not.toBeInTheDocument()
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// Title
// ═══════════════════════════════════════════════════════════════════════════════

describe('title field', () => {
  it('renders the title input', () => {
    render(<EventFormDialog {...makeProps()} />)
    expect(screen.getByRole('textbox', { name: /title/i })).toBeInTheDocument()
  })

  it('seeds the title from initialValues', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { title: 'My event' } })} />)
    expect(screen.getByRole('textbox', { name: /title/i })).toHaveValue('My event')
  })

  it('updates the title as the user types', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps()} />)
    await user.type(screen.getByRole('textbox', { name: /title/i }), 'Standup')
    expect(screen.getByRole('textbox', { name: /title/i })).toHaveValue('Standup')
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// All-day + time fields + color + location + description
// ═══════════════════════════════════════════════════════════════════════════════

describe('field set', () => {
  it('shows the all-day switch and time fields by default', () => {
    render(<EventFormDialog {...makeProps()} />)
    expect(screen.getByRole('switch', { name: /all day/i })).toBeInTheDocument()
    expect(screen.getByRole('spinbutton', { name: 'Start time hour' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /pick a date/i })).toBeInTheDocument()
  })

  it('renders a color swatch group, location input and description textarea', () => {
    render(<EventFormDialog {...makeProps()} />)
    expect(screen.getByRole('group', { name: 'Color' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText(/location/i)).toBeInTheDocument()
    expect(screen.getByPlaceholderText(/description/i)).toBeInTheDocument()
  })

  it('renders event times in 24-hour mode when use24h is set', () => {
    render(<EventFormDialog {...makeProps({ use24h: true })} />)
    expect(screen.getByRole('spinbutton', { name: 'Start time hour' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'AM' })).not.toBeInTheDocument()
  })

  it('all-day switch hides the time fields', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps()} />)
    expect(screen.getByRole('spinbutton', { name: 'Start time hour' })).toBeInTheDocument()
    await user.click(screen.getByRole('switch', { name: /all day/i }))
    expect(screen.queryByRole('spinbutton', { name: 'Start time hour' })).not.toBeInTheDocument()
  })

  it('hydrates allDay=true and hides time fields', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { allDay: true, title: 'X' } })} />)
    expect(screen.getByRole('switch', { name: /all day/i })).toBeChecked()
    expect(screen.queryByRole('spinbutton', { name: 'Start time hour' })).not.toBeInTheDocument()
  })

  it('typing in location and description updates their values', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps()} />)
    await user.type(screen.getByPlaceholderText(/location/i), 'Park')
    await user.type(screen.getByPlaceholderText(/description/i), 'Notes')
    expect(screen.getByPlaceholderText(/location/i)).toHaveValue('Park')
    expect(screen.getByPlaceholderText(/description/i)).toHaveValue('Notes')
  })

  it('selecting a color swatch marks it pressed', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps()} />)
    const blue = screen.getByRole('button', { name: 'Color: blue' })
    await user.click(blue)
    expect(blue).toHaveAttribute('aria-pressed', 'true')
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// Submit — payload
// ═══════════════════════════════════════════════════════════════════════════════

describe('submit', () => {
  it('assembles startAt / endAt ISO strings via buildIso', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          initialValues: {
            title: 'Morning run',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.title).toBe('Morning run')
    expect(payload.startAt).toBe('2025-06-15T09:00:00.000Z')
    expect(payload.endAt).toBe('2025-06-15T10:00:00.000Z')
  })

  it('emits null color/location/description at defaults', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          initialValues: {
            title: 'Plain event',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.color).toBeNull()
    expect(payload.location).toBeNull()
    expect(payload.description).toBeNull()
    expect(payload.allDay).toBe(false)
  })

  it('carries a chosen color, trimmed location and description into the payload', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          initialValues: {
            title: 'Coloured event',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Color: blue' }))
    await user.type(screen.getByPlaceholderText(/location/i), '  Park  ')
    await user.type(screen.getByPlaceholderText(/description/i), '  Notes  ')
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.color).toBe('blue')
    expect(payload.location).toBe('Park')
    expect(payload.description).toBe('Notes')
  })

  it('does nothing when a timed event has no date (direct form submit)', () => {
    const onSubmit = vi.fn()
    render(<EventFormDialog {...makeProps({ onSubmit, initialValues: { title: 'Run' } })} />)
    const form = screen.getByRole('dialog').querySelector('form')
    expect(form).not.toBeNull()
    fireEvent.submit(form!)
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// All-day mode — date picker + real-instant submit
// ═══════════════════════════════════════════════════════════════════════════════

describe('all-day mode', () => {
  const ORIGINAL_TZ = process.env['TZ']

  afterEach(() => {
    if (ORIGINAL_TZ === undefined) {
      delete process.env['TZ']
    } else {
      process.env['TZ'] = ORIGINAL_TZ
    }
  })

  it('renders a Date field (not time fields) when all-day is on', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { allDay: true, title: 'X' } })} />)
    expect(screen.getByText('Date')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /pick a date/i })).toBeInTheDocument()
    expect(screen.queryByRole('spinbutton', { name: 'Start time hour' })).not.toBeInTheDocument()
  })

  it('keeps a Date field after toggling all-day on from timed mode', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps()} />)
    await user.click(screen.getByRole('switch', { name: /all day/i }))
    expect(screen.getByText('Date')).toBeInTheDocument()
    expect(screen.queryByRole('spinbutton', { name: 'Start time hour' })).not.toBeInTheDocument()
  })

  it('disables save in all-day mode until a date is picked', () => {
    render(
      <EventFormDialog {...makeProps({ initialValues: { allDay: true, title: 'Holiday' } })} />,
    )
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
  })

  it('enables save in all-day mode when title + a seeded date are present', () => {
    render(
      <EventFormDialog
        {...makeProps({
          initialValues: {
            allDay: true,
            title: 'Holiday',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
          },
        })}
      />,
    )
    expect(screen.getByRole('button', { name: /save/i })).not.toBeDisabled()
  })

  it('submits real 00:00–23:59 instants for the picked local day (TZ=UTC)', async () => {
    process.env['TZ'] = 'UTC'
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          initialValues: {
            allDay: true,
            title: 'Holiday',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.allDay).toBe(true)
    expect(payload.startAt).toBe('2025-06-15T00:00:00.000Z')
    expect(payload.endAt).toBe('2025-06-15T23:59:00.000Z')
  })

  // #820: Nuuk springs forward Saturday 2026-03-28 23:00 (UTC-2) to Sunday 00:00
  // (UTC-1), so 23:59 does not exist that day; its last minute is 22:59 (00:59Z).
  it('ends an all-day event on a day-ending spring-forward gap at its last existing minute', async () => {
    process.env['TZ'] = 'America/Nuuk'
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          initialValues: {
            allDay: true,
            title: 'Holiday',
            startAt: '2026-03-28T12:00:00.000Z',
            endAt: '2026-03-28T13:00:00.000Z',
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.startAt).toBe('2026-03-28T02:00:00.000Z') // 00:00, UTC-2
    expect(payload.endAt).toBe('2026-03-29T00:59:00.000Z') // 22:59, UTC-2
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// Timezone correctness — local wall-clock round-trip
// ═══════════════════════════════════════════════════════════════════════════════

describe('timezone correctness — local wall-clock round-trip', () => {
  const ORIGINAL_TZ = process.env['TZ']

  afterEach(() => {
    if (ORIGINAL_TZ === undefined) {
      delete process.env['TZ']
    } else {
      process.env['TZ'] = ORIGINAL_TZ
    }
  })

  it('resubmits an unmodified edit with the exact original startAt/endAt (TZ=America/New_York, UTC-4)', async () => {
    process.env['TZ'] = 'America/New_York'
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          initialValues: {
            title: 'Mid-morning run',
            startAt: '2025-06-15T14:00:00.000Z',
            endAt: '2025-06-15T14:30:00.000Z',
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.startAt).toBe('2025-06-15T14:00:00.000Z')
    expect(payload.endAt).toBe('2025-06-15T14:30:00.000Z')
  })

  // #609: on the New York spring-forward day (2026-03-08) 02:00–03:00 does not
  // exist, so a time typed there resolves past the gap; a series sends the typed
  // slot along, a one-off cannot be saved there (#615).
  describe('a time typed in a spring-forward gap', () => {
    const GAP_ERROR = "This time doesn't exist on this day."

    async function typeHours(
      startHour: string,
      endHour: string,
      seed: Partial<EventFormValues>,
      onSubmit = vi.fn(),
      zone = 'America/New_York',
      extraProps: Partial<Parameters<typeof makeProps>[0]> = {},
    ): Promise<ReturnType<typeof userEvent.setup>> {
      process.env['TZ'] = zone
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...makeProps({
            onSubmit,
            use24h: true,
            initialValues: { title: 'Gap', ...seed },
            ...extraProps,
          })}
        />,
      )
      const start = screen.getByRole('spinbutton', { name: 'Start time hour' })
      await user.clear(start)
      await user.type(start, `${startHour}{Enter}`)
      const end = screen.getByRole('spinbutton', { name: 'End time hour' })
      await user.clear(end)
      await user.type(end, `${endHour}{Enter}`)
      return user
    }

    async function typeAndSave(
      startHour: string,
      endHour: string,
      seed: Partial<EventFormValues>,
    ): Promise<EventFormValues> {
      const onSubmit = vi.fn()
      const user = await typeHours(startHour, endHour, seed, onSubmit)
      await user.click(screen.getByRole('button', { name: /save/i }))
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      return onSubmit.mock.calls[0]![0] as EventFormValues
    }

    // 01:30 EST to 03:00 EDT; only the hours are retyped, so the minutes stay :30 and :00.
    const ONE_OFF = { startAt: '2026-03-08T06:30:00.000Z', endAt: '2026-03-08T07:00:00.000Z' }
    // The same slot as a daily series (the series row dialog seeds its rule).
    const SEED: Partial<EventFormValues> = { ...ONE_OFF, recurrence: { freq: 'daily' } }

    // A draft that comes back carries both the instants past the gap and the slot.
    describe('a form reopened with the typed slot', () => {
      function shownTimes(): string {
        const read = (name: string): string =>
          screen.getByRole<HTMLInputElement>('spinbutton', { name }).value
        return (
          `${read('Start time hour')}:${read('Start time minute')}-` +
          `${read('End time hour')}:${read('End time minute')}`
        )
      }

      it.each([
        ['02', '03', '02:30-03:00'],
        // Only the end is in the gap.
        ['01', '02', '01:30-02:00'],
        // Over midnight: the end belongs to the next day.
        ['02', '01', '02:30-01:00'],
      ])('shows %s:30 to %s:00 as typed and sends the same again', async (start, end, shown) => {
        const occurrence = {
          mode: 'edit' as const,
          showRecurrence: false,
          seriesOccurrence: true,
        }
        const first = vi.fn()
        const user = await typeHours(start, end, ONE_OFF, first, 'America/New_York', occurrence)
        await user.click(screen.getByRole('button', { name: /save/i }))
        await waitFor(() => expect(first).toHaveBeenCalledTimes(1))
        const typed = first.mock.calls[0]![0] as EventFormValues
        expect(typed.wallClockSlot).toBeDefined()
        cleanup()

        const again = vi.fn()
        render(
          <EventFormDialog
            {...makeProps({
              onSubmit: again,
              use24h: true,
              initialValues: typed,
              baselineValues: { title: 'Gap', ...ONE_OFF },
              ...occurrence,
            })}
          />,
        )
        expect(shownTimes()).toBe(shown)
        await user.click(screen.getByRole('button', { name: /save/i }))
        await waitFor(() => expect(again).toHaveBeenCalledTimes(1))
        const { startAt, endAt, wallClockSlot } = again.mock.calls[0]![0] as EventFormValues
        expect({ startAt, endAt, wallClockSlot }).toEqual({
          startAt: typed.startAt,
          endAt: typed.endAt,
          wallClockSlot: typed.wallClockSlot,
        })
      })

      // Nuuk's 23:15 on 2026-03-28 resolves to 00:15 on the 29th.
      it('keeps the picked day when the start was moved over midnight', async () => {
        const day = { startAt: '2026-03-28T15:15:00.000Z', endAt: '2026-03-28T15:45:00.000Z' }
        const occurrence = {
          mode: 'edit' as const,
          showRecurrence: false,
          seriesOccurrence: true,
        }
        const first = vi.fn()
        const user = await typeHours('23', '23', day, first, 'America/Nuuk', occurrence)
        await user.click(screen.getByRole('button', { name: /save/i }))
        await waitFor(() => expect(first).toHaveBeenCalledTimes(1))
        const typed = first.mock.calls[0]![0] as EventFormValues
        cleanup()

        const again = vi.fn()
        render(
          <EventFormDialog
            {...makeProps({
              onSubmit: again,
              use24h: true,
              initialValues: typed,
              baselineValues: { title: 'Gap', ...day },
              ...occurrence,
            })}
          />,
        )
        expect(shownTimes()).toBe('23:15-23:45')
        await user.click(screen.getByRole('button', { name: /save/i }))
        await waitFor(() => expect(again).toHaveBeenCalledTimes(1))
        expect(again.mock.calls[0]![0]).toMatchObject({
          startAt: typed.startAt,
          endAt: typed.endAt,
          wallClockSlot: { startMinutes: 1395, durationMin: 30 },
        })
      })
    })

    describe('a one-off event (#615)', () => {
      // Today 02:30–03:00 builds 03:30–03:00 and the server refuses it.
      it('shows the error by the time fields and blocks Save when the start is in the gap', async () => {
        const onSubmit = vi.fn()
        const user = await typeHours('02', '03', ONE_OFF, onSubmit)
        const error = screen.getByText(GAP_ERROR)
        expect(error).toHaveClass('text-destructive-text')
        // Either time can be the one that doesn't exist, so both fields are marked.
        for (const name of ['Start time hour', 'End time hour']) {
          const field = screen.getByRole('spinbutton', { name })
          expect(field).toHaveAttribute('aria-invalid', 'true')
          expect(field).toHaveAttribute('aria-describedby', expect.stringContaining(error.id))
        }
        const save = screen.getByRole('button', { name: /save/i })
        expect(save).toBeDisabled()
        expect(save).toHaveAccessibleDescription('Fix the time to save.')
        await user.click(save)
        expect(onSubmit).not.toHaveBeenCalled()
      })

      // Today 02:30–04:00 silently saves 03:30–04:00.
      it('shows the error and blocks Save for 02:30–04:00 instead of saving 03:30', async () => {
        const onSubmit = vi.fn()
        const user = await typeHours('02', '04', ONE_OFF, onSubmit)
        expect(screen.getByText(GAP_ERROR)).toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: /save/i }))
        expect(onSubmit).not.toHaveBeenCalled()
      })

      it('shows the error when only the end is in the gap', async () => {
        await typeHours('01', '02', ONE_OFF)
        expect(screen.getByText(GAP_ERROR)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
      })

      it('clears the error once both times exist on the day', async () => {
        const user = await typeHours('02', '04', ONE_OFF)
        const start = screen.getByRole('spinbutton', { name: 'Start time hour' })
        await user.clear(start)
        await user.type(start, '03{Enter}')
        expect(screen.queryByText(GAP_ERROR)).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: /save/i })).toBeEnabled()
      })

      it('shows only the time-order error when the end equals the start', async () => {
        // Seeded 01:30–01:30, so both hours typed as 02 land on 02:30, inside the gap.
        await typeHours('02', '02', { startAt: ONE_OFF.startAt, endAt: ONE_OFF.startAt })
        expect(
          screen.getByText("End time can't be the same as the start time."),
        ).toBeInTheDocument()
        expect(screen.queryByText(GAP_ERROR)).not.toBeInTheDocument()
      })

      // 2026-11-01 New York falls back: 01:00–02:00 happens twice but never goes missing.
      describe('on a fall-back day', () => {
        const FALL_BACK_DAY = {
          startAt: '2026-11-01T14:30:00.000Z',
          endAt: '2026-11-01T15:00:00.000Z',
        }
        const FALL_BACK_LATE = {
          startAt: '2026-11-01T14:30:00.000Z',
          endAt: '2026-11-01T15:30:00.000Z',
        }

        it('does not flag 01:30–02:00 and still saves', async () => {
          const onSubmit = vi.fn()
          const user = await typeHours('01', '02', FALL_BACK_DAY, onSubmit)
          expect(screen.queryByText(GAP_ERROR)).not.toBeInTheDocument()
          const save = screen.getByRole('button', { name: /save/i })
          expect(save).toBeEnabled()
          await user.click(save)
          await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
        })

        it('does not flag 00:30–01:30 and still saves', async () => {
          const onSubmit = vi.fn()
          const user = await typeHours('00', '01', FALL_BACK_LATE, onSubmit)
          expect(screen.queryByText(GAP_ERROR)).not.toBeInTheDocument()
          const save = screen.getByRole('button', { name: /save/i })
          expect(save).toBeEnabled()
          await user.click(save)
          await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
        })
      })

      // Nuuk springs forward at 23:00 on 2026-03-28, so the gap runs to the end of the day.
      describe('on a day whose gap runs to midnight (America/Nuuk)', () => {
        // 13:15–13:45 local (UTC-2); only the hours are retyped.
        const NUUK_DAY = { startAt: '2026-03-28T15:15:00.000Z', endAt: '2026-03-28T15:45:00.000Z' }

        it('shows the error for 23:15–23:45', async () => {
          await typeHours('23', '23', NUUK_DAY, vi.fn(), 'America/Nuuk')
          expect(screen.getByText(GAP_ERROR)).toBeInTheDocument()
          expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
        })

        it('shows no error for 22:15–22:45', async () => {
          await typeHours('22', '22', NUUK_DAY, vi.fn(), 'America/Nuuk')
          expect(screen.queryByText(GAP_ERROR)).not.toBeInTheDocument()
          expect(screen.getByRole('button', { name: /save/i })).toBeEnabled()
        })
      })

      // The calendar edit and one-off row dialogs hide the recurrence control.
      it('blocks Save for a seeded edit without the recurrence control, not stored fixed', async () => {
        const onSubmit = vi.fn()
        const user = await typeHours('02', '03', ONE_OFF, onSubmit, 'America/New_York', {
          mode: 'edit',
          showRecurrence: false,
        })
        expect(screen.getByText(GAP_ERROR)).toBeInTheDocument()
        const save = screen.getByRole('button', { name: /save/i })
        expect(save).toBeDisabled()
        await user.click(save)
        expect(onSubmit).not.toHaveBeenCalled()
      })

      // A row stored fixed that stays fixed sends no time, so there is nothing to fix.
      it('shows no error for a stored-fixed event seeded in the gap', async () => {
        process.env['TZ'] = 'America/New_York'
        const onSubmit = vi.fn()
        const user = userEvent.setup()
        render(
          <EventFormDialog
            {...makeProps({
              onSubmit,
              use24h: true,
              mode: 'edit',
              showRecurrence: false,
              initialValues: {
                title: 'Fixed',
                fixed: true,
                // 01:00 EST on Mar 8 to 02:30 EDT on Mar 9: read as 01:00–02:30 on
                // Mar 8, whose 02:30 is in the gap.
                startAt: '2026-03-08T06:00:00.000Z',
                endAt: '2026-03-09T06:30:00.000Z',
              },
            })}
          />,
        )
        expect(screen.queryByText(GAP_ERROR)).not.toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: /save/i }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      })
    })

    // #616: the calendar's edit dialog of a series occurrence hides the
    // recurrence control, yet "All in series" stores the typed slot as the rule.
    describe('a series occurrence edited from the calendar (#616)', () => {
      const OCCURRENCE = { mode: 'edit' as const, showRecurrence: false, seriesOccurrence: true }

      it('shows no error and sends the typed slot', async () => {
        const onSubmit = vi.fn()
        const user = await typeHours('02', '03', ONE_OFF, onSubmit, 'America/New_York', OCCURRENCE)
        expect(screen.queryByText(GAP_ERROR)).not.toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: /save/i }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
        expect((onSubmit.mock.calls[0]![0] as EventFormValues).wallClockSlot).toEqual({
          startMinutes: 150,
          durationMin: 30,
        })
      })

      it('exports the error text the calendar toasts for "This event"', () => {
        expect(TIME_GAP_ERROR).toBe(GAP_ERROR)
      })
    })

    // #624: each "Copy to other days" copy keeps the typed time on its own day, so a copy
    // that lands on the change day (Sunday 2026-03-08) would move an hour later.
    describe('a "Copy to other days" copy on the change day (#624)', () => {
      const SUNDAY_GAP_ERROR = "This time doesn't exist on Sunday."
      // Monday 2026-03-09 02:30–03:00 EDT: exists on Monday, not on Sunday.
      const MONDAY = { startAt: '2026-03-09T06:30:00.000Z', endAt: '2026-03-09T07:00:00.000Z' }
      // Monday 01:30–02:30 EDT: on Sunday only the end is in the gap.
      const MONDAY_END_IN_GAP = {
        startAt: '2026-03-09T05:30:00.000Z',
        endAt: '2026-03-09T06:30:00.000Z',
      }

      function renderRepeatOn(
        seed: Partial<EventFormValues>,
        onSubmit = vi.fn(),
        zone = 'America/New_York',
      ): ReturnType<typeof userEvent.setup> {
        process.env['TZ'] = zone
        const user = userEvent.setup()
        render(
          <EventFormDialog
            {...makeProps({
              onSubmit,
              use24h: true,
              mode: 'create',
              showRepeatOn: true,
              initialValues: { title: 'Gap', ...seed },
            })}
          />,
        )
        return user
      }

      it('names the day and blocks Save when a ticked copy starts in the gap', async () => {
        const onSubmit = vi.fn()
        const user = renderRepeatOn(MONDAY, onSubmit)
        expect(screen.queryByText(SUNDAY_GAP_ERROR)).not.toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: 'Sunday' }))
        const error = screen.getByText(SUNDAY_GAP_ERROR)
        expect(error).toHaveClass('text-destructive-text')
        // Either time can be the one that doesn't exist, so both fields are marked.
        for (const name of ['Start time hour', 'End time hour']) {
          const field = screen.getByRole('spinbutton', { name })
          expect(field).toHaveAttribute('aria-invalid', 'true')
          expect(field).toHaveAttribute('aria-describedby', expect.stringContaining(error.id))
        }
        const save = screen.getByRole('button', { name: /save/i })
        expect(save).toBeDisabled()
        expect(save).toHaveAccessibleDescription('Fix the time or the days to save.')
        await user.click(save)
        expect(onSubmit).not.toHaveBeenCalled()
      })

      it('points the copy days group at the error too', async () => {
        const user = renderRepeatOn(MONDAY)
        const group = screen.getByRole('group', { name: 'Copy to other days' })
        expect(group.getAttribute('aria-describedby')).not.toContain(' ')
        await user.click(screen.getByRole('button', { name: 'Sunday' }))
        const error = screen.getByText(SUNDAY_GAP_ERROR)
        expect(group.getAttribute('aria-describedby')?.split(' ')).toContain(error.id)
      })

      // Nuuk springs forward at 23:00 on Saturday 2026-03-28: a later day of the week.
      it('names a gap day later in the week (America/Nuuk, Monday 23:15, Saturday ticked)', async () => {
        const onSubmit = vi.fn()
        const user = renderRepeatOn(
          { startAt: '2026-03-24T01:15:00.000Z', endAt: '2026-03-24T01:45:00.000Z' },
          onSubmit,
          'America/Nuuk',
        )
        await user.click(screen.getByRole('button', { name: 'Saturday' }))
        expect(screen.getByText("This time doesn't exist on Saturday.")).toBeInTheDocument()
        const save = screen.getByRole('button', { name: /save/i })
        expect(save).toBeDisabled()
        await user.click(save)
        expect(onSubmit).not.toHaveBeenCalled()
      })

      it('clears the error once the date moves to another week, and saves', async () => {
        // The date picker opens on today's month: pin today to the picked Monday.
        vi.useFakeTimers({ toFake: ['Date'] })
        try {
          process.env['TZ'] = 'America/New_York'
          vi.setSystemTime(new Date('2026-03-09T16:00:00.000Z'))
          const onSubmit = vi.fn()
          const user = renderRepeatOn(MONDAY, onSubmit)
          await user.click(screen.getByRole('button', { name: 'Sunday' }))
          expect(screen.getByText(SUNDAY_GAP_ERROR)).toBeInTheDocument()
          await user.click(screen.getByRole('button', { name: 'March 9, 2026' }))
          await user.click(screen.getByRole('button', { name: /^Monday, March 16th, 2026/ }))
          expect(screen.queryByText(SUNDAY_GAP_ERROR)).not.toBeInTheDocument()
          await user.click(screen.getByRole('button', { name: /save/i }))
          await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
          const payload = onSubmit.mock.calls[0]![0] as EventFormValues
          // Monday 2026-03-16 02:30–03:00 EDT; its Sunday copy is 2026-03-15, past the change.
          expect(payload.startAt).toBe('2026-03-16T06:30:00.000Z')
          expect(payload.endAt).toBe('2026-03-16T07:00:00.000Z')
          expect(payload.repeatOn).toEqual([0])
        } finally {
          vi.useRealTimers()
        }
      })

      it('blocks Save when only a ticked copy’s end is in the gap', async () => {
        const user = renderRepeatOn(MONDAY_END_IN_GAP)
        await user.click(screen.getByRole('button', { name: 'Sunday' }))
        expect(screen.getByText(SUNDAY_GAP_ERROR)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
      })

      it('saves once Sunday is unticked again', async () => {
        const onSubmit = vi.fn()
        const user = renderRepeatOn(MONDAY, onSubmit)
        await user.click(screen.getByRole('button', { name: 'Sunday' }))
        await user.click(screen.getByRole('button', { name: 'Sunday' }))
        expect(screen.queryByText(SUNDAY_GAP_ERROR)).not.toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: /save/i }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      })

      it('saves a copy on a day where the time exists', async () => {
        const onSubmit = vi.fn()
        const user = renderRepeatOn(MONDAY, onSubmit)
        await user.click(screen.getByRole('button', { name: 'Tuesday' }))
        expect(screen.queryByText(/doesn't exist/)).not.toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: /save/i }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
        expect((onSubmit.mock.calls[0]![0] as EventFormValues).repeatOn).toEqual([2])
      })

      it('saves once the time is changed to one that exists on Sunday', async () => {
        const onSubmit = vi.fn()
        const user = renderRepeatOn(MONDAY, onSubmit)
        await user.click(screen.getByRole('button', { name: 'Sunday' }))
        const start = screen.getByRole('spinbutton', { name: 'Start time hour' })
        await user.clear(start)
        await user.type(start, '03{Enter}')
        const end = screen.getByRole('spinbutton', { name: 'End time hour' })
        await user.clear(end)
        await user.type(end, '04{Enter}')
        expect(screen.queryByText(SUNDAY_GAP_ERROR)).not.toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: /save/i }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
        // 03:30–04:00 EDT on Monday 2026-03-09, and the same wall time on Sunday 2026-03-08.
        const stored = toRepeatOnCreateInputs(onSubmit.mock.calls[0]![0] as EventFormValues)
        expect(stored.map(({ startAt, endAt }) => [startAt, endAt])).toEqual([
          ['2026-03-08T07:30:00.000Z', '2026-03-08T08:00:00.000Z'],
          ['2026-03-09T07:30:00.000Z', '2026-03-09T08:00:00.000Z'],
        ])
      })

      it('lets an all-day event repeat onto the change day', async () => {
        const onSubmit = vi.fn()
        const user = renderRepeatOn({ ...MONDAY, allDay: true }, onSubmit)
        await user.click(screen.getByRole('button', { name: 'Sunday' }))
        expect(screen.queryByText(SUNDAY_GAP_ERROR)).not.toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: /save/i }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      })

      // The picked day's own gap (#615) keeps its own message.
      it('keeps the #615 message for the picked day’s own gap with a copy ticked', async () => {
        const user = renderRepeatOn({
          startAt: '2026-03-08T06:30:00.000Z',
          endAt: '2026-03-08T07:00:00.000Z',
        })
        await user.click(screen.getByRole('button', { name: 'Monday' }))
        const start = screen.getByRole('spinbutton', { name: 'Start time hour' })
        await user.clear(start)
        await user.type(start, '02{Enter}')
        expect(screen.getByText(GAP_ERROR)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /save/i })).toHaveAccessibleDescription(
          'Fix the time to save.',
        )
        const group = screen.getByRole('group', { name: 'Copy to other days' })
        expect(group.getAttribute('aria-describedby')).not.toContain(' ')
      })
    })

    it('shows no error for a series slot in the gap', async () => {
      await typeHours('02', '03', SEED)
      expect(screen.queryByText(GAP_ERROR)).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: /save/i })).toBeEnabled()
    })

    it('sends the typed start and length when the start is in the gap', async () => {
      const payload = await typeAndSave('02', '03', SEED)
      expect(payload.wallClockSlot).toEqual({ startMinutes: 150, durationMin: 30 })
    })

    it('sends the typed start and length when the end is in the gap', async () => {
      const payload = await typeAndSave('01', '02', SEED)
      expect(payload.wallClockSlot).toEqual({ startMinutes: 90, durationMin: 30 })
    })

    // #380: 01:30–02:30 builds 01:30 EST to 03:30 EDT, 120 minutes on the wall
    // clock; the series stores the typed hour instead.
    it('stores 60 minutes, not 120, for a series typed 01:30–02:30', async () => {
      const payload = await typeAndSave('01', '02', {
        startAt: '2026-03-08T06:30:00.000Z',
        endAt: '2026-03-08T07:30:00.000Z',
        recurrence: { freq: 'daily' },
      })
      expect(toSeriesSubmitInput(payload)).toMatchObject({ startMinutes: 90, durationMin: 60 })
    })

    it('sends no slot when both typed times exist on the day', async () => {
      const payload = await typeAndSave('03', '04', SEED)
      expect(payload).not.toHaveProperty('wallClockSlot')
    })

    // A stored-fixed series may end before it starts (an overnight shift); a
    // slot would carry a negative length, so none is sent.
    it('sends no slot when the typed end is before the typed start', async () => {
      process.env['TZ'] = 'America/New_York'
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...makeProps({
            onSubmit,
            use24h: true,
            mode: 'edit',
            initialValues: {
              title: 'Night shift',
              fixed: true,
              startAt: '2026-03-09T02:00:00.000Z',
              endAt: '2026-03-09T06:30:00.000Z',
            },
          })}
        />,
      )
      await user.click(screen.getByRole('button', { name: /save/i }))
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('wallClockSlot')
    })

    // 2026-09-06 in Santiago has no 00:00: all-day's midnight start is in the gap.
    it('sends no slot for an all-day save on a day whose midnight is in a gap', async () => {
      process.env['TZ'] = 'America/Santiago'
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...makeProps({
            onSubmit,
            initialValues: {
              title: 'Holiday',
              allDay: true,
              startAt: '2026-09-06T12:00:00.000Z',
              endAt: '2026-09-07T02:59:00.000Z',
            },
          })}
        />,
      )
      await user.click(screen.getByRole('button', { name: /save/i }))
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('wallClockSlot')
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// Save enable/disable + isPending + Cancel
// ═══════════════════════════════════════════════════════════════════════════════

describe('save button + cancel', () => {
  it('disables save when the title is empty', () => {
    render(
      <EventFormDialog
        {...makeProps({
          initialValues: { startAt: '2025-06-15T09:00:00.000Z', endAt: '2025-06-15T10:00:00.000Z' },
        })}
      />,
    )
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
  })

  it('disables save when a timed event has no date', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { title: 'Run' } })} />)
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
  })

  it('enables save when title + date are present', () => {
    render(
      <EventFormDialog
        {...makeProps({
          initialValues: {
            title: 'Run',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
          },
        })}
      />,
    )
    expect(screen.getByRole('button', { name: /save/i })).not.toBeDisabled()
  })

  it('shows "Saving…" and disables save when isPending', () => {
    render(
      <EventFormDialog
        {...makeProps({
          isPending: true,
          initialValues: {
            title: 'Run',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
          },
        })}
      />,
    )
    const save = screen.getByRole('button', { name: /saving/i })
    expect(save).toBeDisabled()
  })

  it('fires onOpenChange(false) when Cancel is clicked', async () => {
    const onOpenChange = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps({ onOpenChange })} />)
    await user.click(screen.getByRole('button', { name: /cancel/i }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// initialValues hydration
// ═══════════════════════════════════════════════════════════════════════════════

describe('initialValues hydration', () => {
  it('seeds title, color, location, description and time fields', () => {
    render(
      <EventFormDialog
        {...makeProps({
          initialValues: {
            title: 'Seeded event',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
            color: 'violet',
            location: 'Gym',
            description: 'Leg day',
            allDay: false,
          },
        })}
      />,
    )
    expect(screen.getByRole('textbox', { name: /title/i })).toHaveValue('Seeded event')
    expect(screen.getByPlaceholderText(/location/i)).toHaveValue('Gym')
    expect(screen.getByPlaceholderText(/description/i)).toHaveValue('Leg day')
    expect(screen.getByRole('button', { name: 'Color: violet' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// Repeat (recurrence)
// ═══════════════════════════════════════════════════════════════════════════════

describe('repeat / recurrence', () => {
  // Anchor pinned to UTC so getDate/getDay/getMonth are deterministic across
  // hosts. 2025-06-18 (UTC) is a Wednesday (getDay 3), the 3rd Wednesday of the
  // month (dayOfMonth 18), in June (month 6).
  const START_AT = '2025-06-18T14:00:00.000Z'
  const END_AT = '2025-06-18T15:00:00.000Z'
  const ANCHOR_WEEKDAY = 3 // Wednesday
  const ANCHOR_DAY_OF_MONTH = 18
  const ANCHOR_MONTH = 6

  const ORIGINAL_TZ = process.env['TZ']

  beforeEach(() => {
    process.env['TZ'] = 'UTC'
  })

  afterEach(() => {
    if (ORIGINAL_TZ === undefined) {
      delete process.env['TZ']
    } else {
      process.env['TZ'] = ORIGINAL_TZ
    }
  })

  function timedProps(overrides: Partial<EventFormDialogProps> = {}): EventFormDialogProps {
    return makeProps({
      initialValues: { title: 'Standup', startAt: START_AT, endAt: END_AT },
      ...overrides,
    })
  }

  async function saveAndReadPayload(
    onSubmit: ReturnType<typeof vi.fn>,
    call = 0,
  ): Promise<EventFormValues> {
    await userEvent.setup().click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(call + 1))
    return onSubmit.mock.calls[call]![0] as EventFormValues
  }

  it('renders the Repeat select defaulting to "Does not repeat"', () => {
    render(<EventFormDialog {...timedProps()} />)
    expect(screen.getByRole('combobox', { name: 'Repeat' })).toHaveTextContent(/does not repeat/i)
  })

  it('omits the recurrence key from the payload when freq stays none', async () => {
    const onSubmit = vi.fn()
    render(<EventFormDialog {...timedProps({ onSubmit })} />)
    const payload = await saveAndReadPayload(onSubmit)
    expect('recurrence' in payload).toBe(false)
  })

  it('emits daily recurrence (no extra fields) when selected via the Repeat control', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...timedProps({ onSubmit })} />)
    await selectComboboxOption(user, 'Repeat', 'Daily')
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.recurrence).toEqual({ freq: 'daily' })
  })

  it('weekly via the Repeat control defaults the weekday to the anchor date', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...timedProps({ onSubmit })} />)
    await selectComboboxOption(user, 'Repeat', 'Weekly')
    expect(
      within(screen.getByRole('group', { name: 'Repeat days' })).getByRole('button', {
        name: 'Wednesday',
      }),
    ).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.recurrence).toEqual({ freq: 'weekly', weekdays: [ANCHOR_WEEKDAY] })
  })

  it('lets the user override the nth ordinal and weekday selects', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...timedProps({ onSubmit })} />)
    await selectComboboxOption(user, 'Repeat', 'Monthly')
    await selectComboboxOption(user, 'Monthly mode', 'On the Nth weekday')
    // Anchor defaults are 3rd (ordinal) / Wednesday (weekday); pick different
    // values so Radix fires onValueChange for both selects.
    await selectComboboxOption(user, 'Ordinal', 'Second')
    await selectComboboxOption(user, 'Weekday', 'Friday')
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.recurrence).toEqual({ freq: 'monthly', nthOrdinal: 2, nthWeekday: 5 })
  })

  it('seeds weekly weekdays from initialValues and toggles day buttons into the payload', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...timedProps({
          onSubmit,
          initialValues: {
            title: 'X',
            startAt: START_AT,
            endAt: END_AT,
            recurrence: { freq: 'weekly', weekdays: [ANCHOR_WEEKDAY] },
          },
        })}
      />,
    )
    const group = screen.getByRole('group', { name: 'Repeat days' })
    // 32px pills with a 40px hit area, 8px apart so the overhangs never overlap.
    expect(group).toHaveClass('gap-2')
    for (const pill of within(group).getAllByRole('button')) {
      expect(pill).toHaveClass('h-8', 'w-8', ...HIT_AREA_CLASS.split(' '))
    }
    expect(within(group).getByRole('button', { name: 'Wednesday' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    // Add Monday (1) → payload weekdays sorted [1, 3].
    await user.click(within(group).getByRole('button', { name: 'Monday' }))
    const payload = await saveAndReadPayload(onSubmit)
    expect(payload.recurrence).toEqual({ freq: 'weekly', weekdays: [1, ANCHOR_WEEKDAY] })
  })

  it('disables Save when weekly has zero selected weekdays', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...timedProps({
          initialValues: {
            title: 'X',
            startAt: START_AT,
            endAt: END_AT,
            recurrence: { freq: 'weekly', weekdays: [ANCHOR_WEEKDAY] },
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Wednesday' }))
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
  })

  it('emits monthly day-mode dayOfMonth derived from the anchor date', async () => {
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...timedProps({
          onSubmit,
          initialValues: {
            title: 'X',
            startAt: START_AT,
            endAt: END_AT,
            recurrence: { freq: 'monthly', dayOfMonth: ANCHOR_DAY_OF_MONTH },
          },
        })}
      />,
    )
    const payload = await saveAndReadPayload(onSubmit)
    expect(payload.recurrence).toEqual({ freq: 'monthly', dayOfMonth: ANCHOR_DAY_OF_MONTH })
  })

  it('emits monthly nth-weekday mode from seeded ordinal + weekday', async () => {
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...timedProps({
          onSubmit,
          initialValues: {
            title: 'X',
            startAt: START_AT,
            endAt: END_AT,
            recurrence: { freq: 'monthly', nthOrdinal: 2, nthWeekday: 4 },
          },
        })}
      />,
    )
    const payload = await saveAndReadPayload(onSubmit)
    expect(payload.recurrence).toEqual({ freq: 'monthly', nthOrdinal: 2, nthWeekday: 4 })
  })

  it('emits yearly month + dayOfMonth derived from the anchor date', async () => {
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...timedProps({
          onSubmit,
          initialValues: {
            title: 'X',
            startAt: START_AT,
            endAt: END_AT,
            recurrence: { freq: 'yearly', month: ANCHOR_MONTH, dayOfMonth: ANCHOR_DAY_OF_MONTH },
          },
        })}
      />,
    )
    const payload = await saveAndReadPayload(onSubmit)
    expect(payload.recurrence).toEqual({
      freq: 'yearly',
      month: ANCHOR_MONTH,
      dayOfMonth: ANCHOR_DAY_OF_MONTH,
    })
  })

  it('defaults the nth ordinal to "Last" for a 5th-occurrence anchor', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    // 2025-06-29 (UTC) is the 5th Sunday → ordinal caps to -1 ("Last").
    render(
      <EventFormDialog
        {...timedProps({
          onSubmit,
          initialValues: {
            title: 'X',
            startAt: '2025-06-29T14:00:00.000Z',
            endAt: '2025-06-29T15:00:00.000Z',
          },
        })}
      />,
    )
    await selectComboboxOption(user, 'Repeat', 'Monthly')
    await selectComboboxOption(user, 'Monthly mode', 'On the Nth weekday')
    expect(screen.getByRole('combobox', { name: 'Ordinal' })).toHaveTextContent(/last/i)
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.recurrence).toEqual({ freq: 'monthly', nthOrdinal: -1, nthWeekday: 0 })
  })

  it('composes all-day with recurrence — emits real day-boundary instants and the rule', async () => {
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...timedProps({
          onSubmit,
          initialValues: {
            title: 'Holiday',
            allDay: true,
            startAt: START_AT,
            endAt: END_AT,
            recurrence: { freq: 'daily' },
          },
        })}
      />,
    )
    const payload = await saveAndReadPayload(onSubmit)
    expect(payload.allDay).toBe(true)
    expect(payload.startAt).toBe('2025-06-18T00:00:00.000Z')
    expect(payload.endAt).toBe('2025-06-18T23:59:00.000Z')
    expect(payload.recurrence).toEqual({ freq: 'daily' })
  })

  it('carries the "Ends on" until date (YYYY-MM-DD) into the payload', async () => {
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...timedProps({
          onSubmit,
          initialValues: {
            title: 'X',
            startAt: START_AT,
            endAt: END_AT,
            recurrence: { freq: 'daily', until: '2025-12-31' },
          },
        })}
      />,
    )
    const payload = await saveAndReadPayload(onSubmit)
    expect(payload.recurrence).toEqual({ freq: 'daily', until: '2025-12-31' })
  })

  it('resets the previous freq’s rule fields when the frequency is switched', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    // Seeded weekly with two weekdays; switching to Daily must drop weekdays.
    render(
      <EventFormDialog
        {...timedProps({
          onSubmit,
          initialValues: {
            title: 'X',
            startAt: START_AT,
            endAt: END_AT,
            recurrence: { freq: 'weekly', weekdays: [1, ANCHOR_WEEKDAY] },
          },
        })}
      />,
    )
    expect(screen.getByRole('group', { name: 'Repeat days' })).toBeInTheDocument()
    await selectComboboxOption(user, 'Repeat', 'Daily')
    expect(screen.queryByRole('group', { name: 'Repeat days' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.recurrence).toEqual({ freq: 'daily' })
  })

  // #646: a create whose reply was lost after it committed is retried with the
  // same id, so the server meets its own row instead of storing a second series.
  describe('a new series is named once per open dialog (#646)', () => {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

    async function saveDaily(onSubmit: ReturnType<typeof vi.fn>, call = 0): Promise<string> {
      const user = userEvent.setup()
      if (call === 0) await selectComboboxOption(user, 'Repeat', 'Daily')
      const payload = await saveAndReadPayload(onSubmit, call)
      expect(payload.recurrence).toEqual({ freq: 'daily' })
      return payload.seriesId!
    }

    it('sends the same new id on every Save of the open create dialog', async () => {
      const onSubmit = vi.fn()
      render(<EventFormDialog {...timedProps({ onSubmit, mode: 'create' })} />)

      const first = await saveDaily(onSubmit)
      const retried = await saveDaily(onSubmit, 1)

      expect(first).toMatch(UUID)
      expect(retried).toBe(first)
    })

    it('a dialog opened again names a new series', async () => {
      const onSubmit = vi.fn()
      const { unmount } = render(<EventFormDialog {...timedProps({ onSubmit, mode: 'create' })} />)
      const first = await saveDaily(onSubmit)
      unmount()

      const nextSubmit = vi.fn()
      render(<EventFormDialog {...timedProps({ onSubmit: nextSubmit, mode: 'create' })} />)
      const next = await saveDaily(nextSubmit)

      expect(next).toMatch(UUID)
      expect(next).not.toBe(first)
    })

    it('sends no id for a one-off create or for an edit', async () => {
      const oneOff = vi.fn()
      const { unmount } = render(
        <EventFormDialog {...timedProps({ onSubmit: oneOff, mode: 'create' })} />,
      )
      expect(await saveAndReadPayload(oneOff)).not.toHaveProperty('seriesId')
      unmount()

      const edit = vi.fn()
      render(<EventFormDialog {...timedProps({ onSubmit: edit, mode: 'edit' })} />)
      await selectComboboxOption(userEvent.setup(), 'Repeat', 'Daily')
      expect(await saveAndReadPayload(edit)).not.toHaveProperty('seriesId')
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// showRecurrence prop — hides Repeat at consumers whose submit path drops it
// ═══════════════════════════════════════════════════════════════════════════════

describe('showRecurrence prop', () => {
  it('renders no Repeat control and omits the recurrence key when showRecurrence={false}', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          showRecurrence: false,
          initialValues: {
            title: 'Plain edit',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
          },
        })}
      />,
    )
    expect(screen.queryByRole('combobox', { name: 'Repeat' })).not.toBeInTheDocument()
    expect(screen.queryByText('Repeat')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect('recurrence' in payload).toBe(false)
  })

  it('still renders the Repeat control when showRecurrence is omitted (default true)', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { title: 'X' } })} />)
    expect(screen.getByRole('combobox', { name: 'Repeat' })).toBeInTheDocument()
  })

  it('still renders the Repeat control for mode="edit" when showRecurrence is omitted', () => {
    render(<EventFormDialog {...makeProps({ mode: 'edit', initialValues: { title: 'X' } })} />)
    expect(screen.getByRole('combobox', { name: 'Repeat' })).toBeInTheDocument()
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// "Copy to other days" (cybond-specs#19) — the touch stand-in for Shift+drag across days
// ═══════════════════════════════════════════════════════════════════════════════

describe('showRepeatOn prop (cybond-specs#19)', () => {
  // Local Wednesday whatever the host zone: built from local fields.
  const START = new Date(2025, 5, 18, 9, 0)
  const END = new Date(2025, 5, 18, 10, 0)
  const createValues = { title: 'Stretch', startAt: START.toISOString(), endAt: END.toISOString() }

  function repeatOnGroup(): HTMLElement | null {
    return screen.queryByRole('group', { name: 'Copy to other days' })
  }

  it('is absent without showRepeatOn', () => {
    render(<EventFormDialog {...makeProps({ mode: 'create', initialValues: createValues })} />)
    expect(repeatOnGroup()).not.toBeInTheDocument()
  })

  it("shows in create mode while Repeat is 'Does not repeat', own day pressed and disabled", () => {
    render(
      <EventFormDialog
        {...makeProps({ mode: 'create', showRepeatOn: true, initialValues: createValues })}
      />,
    )
    expect(repeatOnGroup()).toBeInTheDocument()
    const own = screen.getByRole('button', { name: 'Wednesday' })
    expect(own).toHaveAttribute('aria-pressed', 'true')
    expect(own).toBeDisabled()
  })

  it('is absent in edit mode', () => {
    render(
      <EventFormDialog
        {...makeProps({ mode: 'edit', showRepeatOn: true, initialValues: createValues })}
      />,
    )
    expect(repeatOnGroup()).not.toBeInTheDocument()
  })

  it('submits the picked days as repeatOn', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          showRepeatOn: true,
          onSubmit,
          initialValues: createValues,
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Friday' }))
    await user.click(screen.getByRole('button', { name: 'Monday' }))
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.repeatOn).toEqual([1, 5])
    expect('recurrence' in payload).toBe(false)
  })

  // A draft kept after a failed save (#49) reopens with the days it had picked.
  it('seeds the picked days from initialValues.repeatOn and submits them untouched', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          showRepeatOn: true,
          onSubmit,
          initialValues: { ...createValues, repeatOn: [5, 1] },
        })}
      />,
    )
    expect(screen.getByRole('button', { name: 'Monday' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Friday' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Tuesday' })).toHaveAttribute('aria-pressed', 'false')
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect((onSubmit.mock.calls[0]![0] as EventFormValues).repeatOn).toEqual([1, 5])
  })

  it('lets a seeded day be unpicked before the save', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          showRepeatOn: true,
          onSubmit,
          initialValues: { ...createValues, repeatOn: [1, 5] },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Monday' }))
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect((onSubmit.mock.calls[0]![0] as EventFormValues).repeatOn).toEqual([5])
  })

  it('omits repeatOn when no day is picked', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          showRepeatOn: true,
          onSubmit,
          initialValues: createValues,
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect('repeatOn' in (onSubmit.mock.calls[0]![0] as EventFormValues)).toBe(false)
  })

  it('hides once the event repeats and then submits no repeatOn', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          showRepeatOn: true,
          onSubmit,
          initialValues: createValues,
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Friday' }))
    await selectComboboxOption(user, 'Repeat', 'Daily')
    expect(repeatOnGroup()).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect('repeatOn' in payload).toBe(false)
    expect(payload.recurrence).toMatchObject({ freq: 'daily' })
  })
  // cybond-specs#87: days pressed before "Weekly" are the days of the week meant.
  describe('days pressed, then Weekly', () => {
    function renderCreate(onSubmit: (values: EventFormValues) => void = vi.fn()): void {
      render(
        <EventFormDialog
          {...makeProps({
            mode: 'create',
            showRepeatOn: true,
            onSubmit,
            initialValues: createValues,
          })}
        />,
      )
    }

    function pressedDays(): (string | null)[] {
      return within(screen.getByRole('group', { name: 'Repeat days' }))
        .getAllByRole('button', { pressed: true })
        .map((button) => button.getAttribute('aria-label') ?? button.textContent)
    }

    it("carries the copy days, with the date's own, to the weekly days", async () => {
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      renderCreate(onSubmit)
      await user.click(screen.getByRole('button', { name: 'Friday' }))
      await user.click(screen.getByRole('button', { name: 'Monday' }))

      await selectComboboxOption(user, 'Repeat', 'Weekly')
      await user.click(screen.getByRole('button', { name: /save/i }))

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      const payload = onSubmit.mock.calls[0]![0] as EventFormValues
      expect(payload.recurrence).toMatchObject({ freq: 'weekly', weekdays: [1, 3, 5] })
      expect('repeatOn' in payload).toBe(false)
    })

    it('brings the copy days back as they were on "Does not repeat"', async () => {
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      renderCreate(onSubmit)
      await user.click(screen.getByRole('button', { name: 'Friday' }))
      await selectComboboxOption(user, 'Repeat', 'Weekly')
      await selectComboboxOption(user, 'Repeat', 'Does not repeat')
      await user.click(screen.getByRole('button', { name: /save/i }))

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      expect((onSubmit.mock.calls[0]![0] as EventFormValues).repeatOn).toEqual([5])
    })

    it('leaves weekly days the person has set, however Repeat is switched', async () => {
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      renderCreate(onSubmit)
      await selectComboboxOption(user, 'Repeat', 'Weekly')
      const days = screen.getByRole('group', { name: 'Repeat days' })
      await user.click(within(days).getAllByRole('button')[6]!)
      const chosen = pressedDays()

      await selectComboboxOption(user, 'Repeat', 'Does not repeat')
      await user.click(screen.getByRole('button', { name: 'Monday' }))
      await selectComboboxOption(user, 'Repeat', 'Weekly')

      expect(pressedDays()).toEqual(chosen)
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// Habit tracking — "Track this series" + "Weekly target", create mode by default
// ═══════════════════════════════════════════════════════════════════════════════

describe('habit tracking', () => {
  const START_AT = '2025-06-18T14:00:00.000Z' // a Wednesday in UTC
  const END_AT = '2025-06-18T15:00:00.000Z'
  const ORIGINAL_TZ = process.env['TZ']

  beforeEach(() => {
    process.env['TZ'] = 'UTC'
  })

  afterEach(() => {
    if (ORIGINAL_TZ === undefined) {
      delete process.env['TZ']
    } else {
      process.env['TZ'] = ORIGINAL_TZ
    }
  })

  function createProps(overrides: Partial<EventFormDialogProps> = {}): EventFormDialogProps {
    return makeProps({
      mode: 'create',
      initialValues: { title: 'Run', startAt: START_AT, endAt: END_AT },
      ...overrides,
    })
  }

  async function save(onSubmit: ReturnType<typeof vi.fn>, call = 0): Promise<EventFormValues> {
    await userEvent.setup().click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(call + 1))
    return onSubmit.mock.calls[call]![0] as EventFormValues
  }

  // #798: a series is tracked by default; a one-off is tracked only on request.
  it('offers a one-off an off "Track this event" switch, with no weekly target', () => {
    render(<EventFormDialog {...createProps()} />)
    expect(screen.getByRole('switch', { name: 'Track this event' })).not.toBeChecked()
    expect(screen.queryByRole('switch', { name: 'Track this series' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Weekly target')).not.toBeInTheDocument()
  })

  it('turns tracking on with Repeat, as "Track this series" with its weekly target', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...createProps()} />)
    await selectComboboxOption(user, 'Repeat', 'Daily')
    expect(screen.getByRole('switch', { name: 'Track this series' })).toBeChecked()
    expect(screen.getByLabelText('Weekly target')).toHaveValue(7)
  })

  it('follows Repeat until the switch is flipped: Repeat off again leaves a plain one-off', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...createProps({ onSubmit })} />)
    await selectComboboxOption(user, 'Repeat', 'Daily')
    await selectComboboxOption(user, 'Repeat', 'Does not repeat')
    expect(screen.getByRole('switch', { name: 'Track this event' })).not.toBeChecked()

    const payload = await save(onSubmit)
    expect(payload).toMatchObject({ tracked: false, weeklyTarget: null })
    expect('recurrence' in payload).toBe(false)
  })

  it('keeps a flipped switch through a Repeat round trip, so an edit never silently retracks', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...createProps({ onSubmit })} />)
    await selectComboboxOption(user, 'Repeat', 'Daily')
    await user.click(screen.getByRole('switch', { name: 'Track this series' }))
    await selectComboboxOption(user, 'Repeat', 'Does not repeat')
    await selectComboboxOption(user, 'Repeat', 'Weekly')
    expect(screen.getByRole('switch', { name: 'Track this series' })).not.toBeChecked()

    const payload = await save(onSubmit)
    expect(payload).toMatchObject({ tracked: false, weeklyTarget: null })
  })

  it('submits a one-off tracked when its switch is turned on, with no weekly target', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...createProps({ onSubmit })} />)
    await user.click(screen.getByRole('switch', { name: 'Track this event' }))
    expect(screen.queryByLabelText('Weekly target')).not.toBeInTheDocument()

    const payload = await save(onSubmit)
    expect(payload).toMatchObject({ tracked: true, weeklyTarget: null })
    expect('recurrence' in payload).toBe(false)

    // Repeat on: the switch stays on, now as a habit with its target.
    await selectComboboxOption(user, 'Repeat', 'Weekly')
    expect(screen.getByRole('switch', { name: 'Track this series' })).toBeChecked()
    expect(screen.getByLabelText('Weekly target')).toHaveValue(1)
  })

  it('a weekly target left invalid while repeating does not block a tracked one-off', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...createProps({ onSubmit })} />)
    await user.click(screen.getByRole('switch', { name: 'Track this event' }))
    await selectComboboxOption(user, 'Repeat', 'Daily')
    fireEvent.change(screen.getByLabelText('Weekly target'), { target: { value: '0' } })
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
    await selectComboboxOption(user, 'Repeat', 'Does not repeat')

    const payload = await save(onSubmit)
    expect(payload).toMatchObject({ tracked: true, weeklyTarget: null })
  })

  it('titles a seeded tracked series "New event", as any other new one', () => {
    render(
      <EventFormDialog
        {...createProps({ initialValues: { startAt: START_AT, endAt: END_AT, tracked: true } })}
      />,
    )
    expect(screen.getByRole('heading', { name: 'New event' })).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Create an event.')
  })

  it('submits a one-off seeded tracked as tracked, with no weekly target', async () => {
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...createProps({
          onSubmit,
          initialValues: { title: 'Hike', startAt: START_AT, endAt: END_AT, tracked: true },
        })}
      />,
    )
    expect(screen.getByRole('switch', { name: 'Track this event' })).toBeChecked()
    const payload = await save(onSubmit)
    expect(payload).toMatchObject({ tracked: true, weeklyTarget: null })
  })

  it('keeps a series seeded untracked off when Repeat changes', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...createProps({
          onSubmit,
          mode: 'edit',
          showTracking: true,
          initialValues: {
            title: 'Run',
            startAt: START_AT,
            endAt: END_AT,
            tracked: false,
            recurrence: { freq: 'daily' },
          },
        })}
      />,
    )
    await selectComboboxOption(user, 'Repeat', 'Weekly')
    expect(screen.getByRole('switch', { name: 'Track this series' })).not.toBeChecked()
    expect(await save(onSubmit)).toMatchObject({ tracked: false, weeklyTarget: null })
  })

  it('emits tracked false and a null target when tracking stays off', async () => {
    const onSubmit = vi.fn()
    render(<EventFormDialog {...createProps({ onSubmit })} />)
    const payload = await save(onSubmit)
    expect(payload).toMatchObject({ tracked: false, weeklyTarget: null })
  })

  it('tracking a series shows the target, derived from the schedule until edited', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...createProps({ onSubmit })} />)
    await selectComboboxOption(user, 'Repeat', 'Monthly')
    // Monthly → one session a week.
    expect(screen.getByLabelText('Weekly target')).toHaveValue(1)
    await selectComboboxOption(user, 'Repeat', 'Daily')
    expect(screen.getByLabelText('Weekly target')).toHaveValue(7)
    await selectComboboxOption(user, 'Repeat', 'Weekly')
    await user.click(screen.getByRole('button', { name: 'Friday' }))
    expect(screen.getByLabelText('Weekly target')).toHaveValue(2)

    const payload = await save(onSubmit)
    expect(payload).toMatchObject({ tracked: true, weeklyTarget: 2 })
  })

  it('keeps a typed target once the user edits it', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...createProps({ onSubmit })} />)
    await selectComboboxOption(user, 'Repeat', 'Weekly')
    fireEvent.change(screen.getByLabelText('Weekly target'), { target: { value: '4' } })
    await selectComboboxOption(user, 'Repeat', 'Daily')
    expect(screen.getByLabelText('Weekly target')).toHaveValue(4)

    const payload = await save(onSubmit)
    expect(payload).toMatchObject({ tracked: true, weeklyTarget: 4 })
  })

  it.each(['', '0', '51'])('disables Save for a weekly target of "%s"', async (value) => {
    const user = userEvent.setup()
    render(<EventFormDialog {...createProps()} />)
    await selectComboboxOption(user, 'Repeat', 'Daily')
    fireEvent.change(screen.getByLabelText('Weekly target'), { target: { value } })
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
  })

  it('seeds tracking on with weekly recurrence and keeps the title "New event"', async () => {
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...createProps({
          onSubmit,
          initialValues: {
            title: 'Run',
            startAt: START_AT,
            endAt: END_AT,
            tracked: true,
            recurrence: { freq: 'weekly', weekdays: [3] },
          },
        })}
      />,
    )
    expect(screen.getByRole('heading', { name: 'New event' })).toBeInTheDocument()
    expect(screen.getByText('Create an event.')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Track this series' })).toBeChecked()
    expect(screen.getByLabelText('Weekly target')).toHaveValue(1)

    const payload = await save(onSubmit)
    expect(payload).toMatchObject({
      tracked: true,
      weeklyTarget: 1,
      recurrence: { freq: 'weekly', weekdays: [3] },
    })
  })

  it('hides tracking in edit mode and omits both keys from the payload', async () => {
    const onSubmit = vi.fn()
    render(<EventFormDialog {...createProps({ onSubmit, mode: 'edit' })} />)
    expect(screen.queryByRole('switch', { name: 'Track this series' })).not.toBeInTheDocument()
    const payload = await save(onSubmit)
    expect('tracked' in payload).toBe(false)
    expect('weeklyTarget' in payload).toBe(false)
  })

  it('shows tracking in edit mode when showTracking is set, seeded from the persisted target', async () => {
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...createProps({
          onSubmit,
          mode: 'edit',
          showTracking: true,
          initialValues: {
            title: 'Run',
            startAt: START_AT,
            endAt: END_AT,
            tracked: true,
            weeklyTarget: 5,
            recurrence: { freq: 'daily' },
          },
        })}
      />,
    )
    expect(screen.getByRole('heading', { name: 'Edit event' })).toBeInTheDocument()
    expect(screen.getByLabelText('Weekly target')).toHaveValue(5)
    const payload = await save(onSubmit)
    expect(payload).toMatchObject({ tracked: true, weeklyTarget: 5 })
  })

  it('a direct form submit with tracking on and no target sends a null target', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...createProps({ onSubmit })} />)
    await selectComboboxOption(user, 'Repeat', 'Daily')
    fireEvent.change(screen.getByLabelText('Weekly target'), { target: { value: '' } })
    fireEvent.submit(screen.getByLabelText('Weekly target').closest('form')!)
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ tracked: true, weeklyTarget: null })
  })

  it('switching tracking off clears the target from the payload', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...createProps({
          onSubmit,
          initialValues: {
            title: 'Run',
            startAt: START_AT,
            endAt: END_AT,
            tracked: true,
            recurrence: { freq: 'daily' },
          },
        })}
      />,
    )
    await user.click(screen.getByRole('switch', { name: 'Track this series' }))
    const payload = await save(onSubmit)
    expect(payload).toMatchObject({ tracked: false, weeklyTarget: null })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// Visibility — renders in every mode, seeded from initialValues / defaultVisibility,
// always emitted explicitly in the submit payload.
// ═══════════════════════════════════════════════════════════════════════════════

describe('visibility', () => {
  it('defaults to Private when neither initialValues.visibility nor defaultVisibility is given', () => {
    render(<EventFormDialog {...makeProps()} />)
    expect(screen.getByRole('combobox', { name: 'Visibility' })).toHaveTextContent(/^private$/i)
  })

  it('seeds from the defaultVisibility prop in create mode when initialValues carries no visibility', () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          defaultVisibility: 'public',
          initialValues: { title: 'X' },
        })}
      />,
    )
    expect(screen.getByRole('combobox', { name: 'Visibility' })).toHaveTextContent(/^public$/i)
  })

  it('seeds from initialValues.visibility in edit mode, overriding a defaultVisibility prop', () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'edit',
          defaultVisibility: 'public',
          initialValues: { title: 'X', visibility: 'busy' },
        })}
      />,
    )
    expect(screen.getByRole('combobox', { name: 'Visibility' })).toHaveTextContent(
      /^busy \(time only\)$/i,
    )
  })

  it('renders the Visibility select even when showRecurrence={false} (plain-event edit sites)', () => {
    render(<EventFormDialog {...makeProps({ showRecurrence: false })} />)
    expect(screen.getByRole('combobox', { name: 'Visibility' })).toBeInTheDocument()
  })

  it('renders all four visibility options', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps()} />)
    await user.click(screen.getByRole('combobox', { name: 'Visibility' }))
    const listbox = await screen.findByRole('listbox')
    expect(within(listbox).getByText('Public')).toBeInTheDocument()
    expect(within(listbox).getByText('Friends')).toBeInTheDocument()
    expect(within(listbox).getByText('Busy (time only)')).toBeInTheDocument()
    expect(within(listbox).getByText('Private')).toBeInTheDocument()
  })

  it('emits the default (unseeded) visibility explicitly in the submit payload', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          initialValues: {
            title: 'X',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.visibility).toBe('private')
  })

  it('carries a user-selected visibility into the submit payload', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          initialValues: {
            title: 'X',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
          },
        })}
      />,
    )
    await selectComboboxOption(user, 'Visibility', 'Public')
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.visibility).toBe('public')
  })

  it('carries a user-selected Friends visibility into the submit payload', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          initialValues: {
            title: 'X',
            startAt: '2025-06-15T09:00:00.000Z',
            endAt: '2025-06-15T10:00:00.000Z',
          },
        })}
      />,
    )
    await selectComboboxOption(user, 'Visibility', 'Friends')
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.visibility).toBe('friends')
  })

  it('reseeds the default visibility on a fresh mount after a prior edit dialog carried a different value (create-after-edit reseed)', () => {
    const { unmount } = render(
      <EventFormDialog
        {...makeProps({ mode: 'edit', initialValues: { title: 'X', visibility: 'public' } })}
      />,
    )
    expect(screen.getByRole('combobox', { name: 'Visibility' })).toHaveTextContent(/^public$/i)
    unmount()

    render(
      <EventFormDialog
        {...makeProps({ mode: 'create', defaultVisibility: 'private', initialValues: undefined })}
      />,
    )
    expect(screen.getByRole('combobox', { name: 'Visibility' })).toHaveTextContent(/^private$/i)
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// Labels, time-order validation and the disabled-Save reason (F-17)
// ═══════════════════════════════════════════════════════════════════════════════

describe('labels + validation feedback', () => {
  // Local wall-clock instants so the seeded times read the same in any host TZ.
  const localIso = (hour: number): string => new Date(2025, 5, 15, hour, 0).toISOString()

  it('associates the all-day "Date" label with its date picker', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { allDay: true, title: 'X' } })} />)
    const picker = screen.getByLabelText('Date')
    expect(picker.tagName).toBe('BUTTON')
    expect(picker).toHaveAccessibleName(/pick a date/i)
  })

  it('associates the "Ends on" label with the until date picker', () => {
    render(
      <EventFormDialog
        {...makeProps({
          initialValues: {
            title: 'X',
            startAt: localIso(9),
            endAt: localIso(10),
            recurrence: { freq: 'daily' },
          },
        })}
      />,
    )
    // Follow htmlFor explicitly: the trigger is named "<label> <date>" by
    // aria-labelledby, which alone would not prove the <label for> association.
    const label = screen.getByText('Ends on', { selector: 'label' }) as HTMLLabelElement
    const picker = document.getElementById(label.htmlFor)
    expect(picker?.tagName).toBe('BUTTON')
    expect(picker).toBe(screen.getByRole('button', { name: 'Ends on No end date' }))
  })

  it('names the color swatch group by its visible, non-hidden "Color" caption', () => {
    render(<EventFormDialog {...makeProps()} />)
    const caption = screen.getByText('Color')
    expect(caption.closest('[aria-hidden="true"]')).toBeNull()
    const group = screen.getByRole('group', { name: 'Color' })
    expect(group).toHaveAttribute('aria-labelledby', caption.id)
    expect(within(group).getByRole('button', { name: 'Color: blue' })).toBeInTheDocument()
  })

  it('wraps the swatches in that one named group, with no second group inside it', () => {
    render(<EventFormDialog {...makeProps()} />)
    const group = screen.getByRole('group', { name: 'Color' })
    const swatch = screen.getByRole('button', { name: 'Color: blue' })
    expect(swatch.closest('[role="group"]')).toBe(group)
    expect(screen.queryByRole('group', { name: 'Color swatches' })).toBeNull()
  })

  it('ties the time-order error to the end time it explains, and not to the start', () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          initialValues: { title: 'X', startAt: localIso(9), endAt: localIso(9) },
        })}
      />,
    )
    for (const part of ['hour', 'minute']) {
      const field = screen.getByRole('spinbutton', { name: `End time ${part}` })
      expect(field).toHaveAttribute('aria-invalid', 'true')
      expect(field).toHaveAccessibleDescription("End time can't be the same as the start time.")
      const start = screen.getByRole('spinbutton', { name: `Start time ${part}` })
      expect(start).not.toHaveAttribute('aria-invalid')
      expect(start).not.toHaveAttribute('aria-describedby')
    }
  })

  it('has no axe violations with the time-order error showing', async () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          initialValues: { title: 'X', startAt: localIso(9), endAt: localIso(9) },
        })}
      />,
    )
    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    expect(await axe(document.body, options)).toHaveNoViolations()
  })

  it('marks no time field invalid while the end is after the start', () => {
    render(
      <EventFormDialog
        {...makeProps({ initialValues: { title: 'X', startAt: localIso(9), endAt: localIso(10) } })}
      />,
    )
    for (const part of ['hour', 'minute']) {
      const field = screen.getByRole('spinbutton', { name: `End time ${part}` })
      expect(field).not.toHaveAttribute('aria-invalid')
      expect(field).not.toHaveAttribute('aria-describedby')
    }
  })

  it('flags an end time equal to the start time and disables Save with the reason', () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          initialValues: { title: 'X', startAt: localIso(9), endAt: localIso(9) },
        })}
      />,
    )
    // The destructive TEXT tone: the base tone measures 3.7:1 on the dark dialog.
    expect(screen.getByText("End time can't be the same as the start time.")).toHaveClass(
      'text-destructive-text',
    )
    const save = screen.getByRole('button', { name: /save/i })
    expect(save).toBeDisabled()
    expect(save).toHaveAccessibleDescription('Fix the end time to save.')
  })

  it('keeps the time error right under the time fields it explains', () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          initialValues: { title: 'X', startAt: localIso(9), endAt: localIso(9) },
        })}
      />,
    )
    const error = screen.getByText("End time can't be the same as the start time.")
    const group = error.parentElement!
    expect(group).toContainElement(screen.getByRole('spinbutton', { name: 'End time hour' }))
    expect(group).toHaveClass('gap-1.5')
  })

  it('stacks Save over Cancel with a gap on phones, the reason beside them from sm up', () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          initialValues: { title: 'X', startAt: localIso(9), endAt: localIso(9) },
        })}
      />,
    )
    const save = screen.getByRole('button', { name: /save/i })
    const cancel = screen.getByRole('button', { name: /cancel/i })
    const buttons = save.parentElement!
    expect(buttons).toBe(cancel.parentElement)
    expect(buttons).toHaveClass('flex-col-reverse', 'gap-2', 'sm:flex-row')
    const row = buttons.parentElement!
    expect(row).toContainElement(screen.getByText('Fix the end time to save.'))
    expect(row).toHaveClass('gap-3', 'sm:flex-row', 'sm:items-center')
  })

  it('fills a phone and is a panel at the right edge from sm up (#799)', () => {
    render(<EventFormDialog {...makeProps()} />)
    expect(screen.getByRole('dialog')).toHaveClass('right-0', 'h-dvh', 'w-full', 'sm:max-w-lg')
  })

  it('spaces fields 16px apart and keeps the Fixed and All day switches one tight set', () => {
    render(<EventFormDialog {...makeProps()} />)
    const fields = screen.getByLabelText('Title').parentElement!.parentElement!
    expect(fields).toHaveClass('flex', 'flex-col', 'gap-4')
    const switches = screen.getByTestId('time-switches')
    expect(switches).toHaveClass('gap-3')
    expect(switches).toContainElement(screen.getByRole('switch', { name: /fixed/i }))
    expect(switches).toContainElement(screen.getByRole('switch', { name: /all day/i }))
  })

  it('treats an end time equal to the start time as invalid', () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          initialValues: { title: 'X', startAt: localIso(9), endAt: localIso(9) },
        })}
      />,
    )
    expect(screen.getByText("End time can't be the same as the start time.")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
  })

  it('drops the time-order error once the event is all-day', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          initialValues: { title: 'X', startAt: localIso(9), endAt: localIso(9) },
        })}
      />,
    )
    await user.click(screen.getByRole('switch', { name: 'All day' }))
    expect(
      screen.queryByText("End time can't be the same as the start time."),
    ).not.toBeInTheDocument()
    const save = screen.getByRole('button', { name: /save/i })
    expect(save).not.toBeDisabled()
    expect(save).not.toHaveAttribute('aria-describedby')
  })

  it('explains a disabled Save when the title is missing', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { startAt: localIso(9) } })} />)
    const save = screen.getByRole('button', { name: /save/i })
    expect(save).toBeDisabled()
    expect(save).toHaveAccessibleDescription('Add a title to save.')
    expect(screen.getByText('Add a title to save.')).toBeVisible()
    const title = screen.getByRole('textbox', { name: 'Title' })
    expect(title).toBeRequired()
    // Nothing is wrong yet with a form just opened.
    expect(title).not.toHaveAttribute('aria-invalid')
    expect(title).toHaveAccessibleDescription('Add a title to save.')
    fireEvent.change(title, { target: { value: 'Swim' } })
    expect(title).not.toHaveAttribute('aria-invalid')
    expect(title).not.toHaveAttribute('aria-describedby')
    fireEvent.change(title, { target: { value: ' ' } })
    expect(title).toHaveAttribute('aria-invalid', 'true')
    expect(title).toHaveAccessibleDescription('Add a title to save.')
  })

  it('marks an untouched empty title invalid once Enter asks to save it', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { startAt: localIso(9) } })} />)
    const title = screen.getByRole('textbox', { name: 'Title' })
    fireEvent.keyDown(title, { key: 'a' })
    expect(title).not.toHaveAttribute('aria-invalid')
    fireEvent.keyDown(title, { key: 'Enter' })
    expect(title).toHaveAttribute('aria-invalid', 'true')
  })

  it('explains a disabled Save when the date is missing', () => {
    render(<EventFormDialog {...makeProps({ initialValues: { title: 'Run' } })} />)
    expect(screen.getByRole('button', { name: /save/i })).toHaveAccessibleDescription(
      'Pick a date to save.',
    )
  })

  it('explains a disabled Save when a weekly repeat has no days', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          initialValues: {
            title: 'X',
            startAt: localIso(9),
            endAt: localIso(10),
            recurrence: { freq: 'weekly', weekdays: [0] },
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Sunday' }))
    expect(screen.getByRole('button', { name: /save/i })).toHaveAccessibleDescription(
      'Pick at least one repeat day.',
    )
  })

  it('explains a disabled Save when the weekly target is out of range', () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          initialValues: {
            title: 'X',
            startAt: localIso(9),
            endAt: localIso(10),
            recurrence: { freq: 'daily' },
            tracked: true,
            weeklyTarget: 0,
          },
        })}
      />,
    )
    expect(screen.getByRole('button', { name: /save/i })).toHaveAccessibleDescription(
      'Set a weekly target from 1 to 50.',
    )
  })

  it('shows no reason while Save is only pending', () => {
    render(
      <EventFormDialog
        {...makeProps({
          isPending: true,
          initialValues: { title: 'Run', startAt: localIso(9), endAt: localIso(10) },
        })}
      />,
    )
    expect(screen.getByRole('button', { name: /saving/i })).not.toHaveAttribute('aria-describedby')
  })
})

// ─── displayName ────────────────────────────────────────────────────────────

describe('displayName', () => {
  it('has the correct displayName', () => {
    expect(EventFormDialog.displayName).toBe('EventFormDialog')
  })
})

// ─── Details ────────────────────────────────────────────────────────────────

describe('details', () => {
  const TIMED = {
    title: 'Standup',
    startAt: '2025-06-15T09:00:00.000Z',
    endAt: '2025-06-15T10:00:00.000Z',
  }
  const SEEDED: EventFormValues['details'] = [
    { id: 'n1', kind: 'note', text: 'Room 4', shared: false },
    { id: 'l1', kind: 'link', label: 'Call', url: 'https://meet.example.com', shared: false },
  ]

  it('emits an empty details list when none were added', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps({ onSubmit, mode: 'create', initialValues: TIMED })} />)
    expect(screen.getByRole('heading', { name: 'Details' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect((onSubmit.mock.calls[0]![0] as EventFormValues).details).toEqual([])
  })

  it('seeds from initialValues.details in edit mode and emits the full edited list', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({ onSubmit, mode: 'edit', initialValues: { ...TIMED, details: SEEDED } })}
      />,
    )
    expect(screen.getByRole('textbox', { name: 'Note 1 text' })).toHaveValue('Room 4')
    await user.click(screen.getByRole('button', { name: 'Move Link 1 up' }))
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect((onSubmit.mock.calls[0]![0] as EventFormValues).details).toEqual([SEEDED[1], SEEDED[0]])
  })

  it('refuses to submit an invalid block, naming it in the alert, and submits once fixed', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps({ onSubmit, mode: 'create', initialValues: TIMED })} />)
    await user.click(screen.getByRole('button', { name: 'Add link' }))
    await user.type(screen.getByRole('textbox', { name: 'Link 1 label' }), 'Call')
    await user.type(screen.getByRole('textbox', { name: 'Link 1 address' }), 'http://x.example')
    await user.click(screen.getByRole('button', { name: /save/i }))

    expect(screen.getByRole('alert')).toHaveTextContent('Link 1: enter an https:// address')
    expect(screen.getByRole('group', { name: 'Link 1' })).toHaveAccessibleDescription(
      'Link 1: enter an https:// address',
    )
    expect(onSubmit).not.toHaveBeenCalled()

    const address = screen.getByRole('textbox', { name: 'Link 1 address' })
    await user.clear(address)
    await user.type(address, 'https://x.example')
    // Any edit hides the stale error.
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect((onSubmit.mock.calls[0]![0] as EventFormValues).details).toEqual([
      {
        id: expect.any(String),
        kind: 'link',
        label: 'Call',
        url: 'https://x.example',
        shared: false,
      },
    ])
  })

  it('re-announces the same error on a second failed save (new keyed node)', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps({ mode: 'create', initialValues: TIMED })} />)
    await user.click(screen.getByRole('button', { name: 'Add note' }))
    await user.click(screen.getByRole('button', { name: /save/i }))
    const first = within(screen.getByRole('alert')).getByText('Note 1: write some text')
    await user.click(screen.getByRole('button', { name: /save/i }))
    const second = within(screen.getByRole('alert')).getByText('Note 1: write some text')
    expect(second).not.toBe(first)
  })

  it('drops blank checklist items a template added, then submits', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps({ onSubmit, mode: 'create', initialValues: TIMED })} />)
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Errand' }))
    await user.type(screen.getByRole('textbox', { name: 'Checklist 1 item 2' }), 'Milk')
    await user.click(screen.getByRole('button', { name: /save/i }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect((onSubmit.mock.calls[0]![0] as EventFormValues).details).toEqual([
      {
        id: expect.any(String),
        kind: 'checklist',
        label: 'To do',
        items: [{ id: expect.any(String), text: 'Milk', done: false }],
        shared: false,
      },
    ])
  })

  it('names a checklist left with no items once its blank items are dropped', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps({ onSubmit, mode: 'create', initialValues: TIMED })} />)
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Errand' }))
    await user.click(screen.getByRole('button', { name: /save/i }))

    expect(screen.getByRole('alert')).toHaveTextContent('Checklist 1: add at least one item')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('starts fresh after cancel and reopen (close→reopen freshness)', async () => {
    // Mirrors the callers' idiom: the dialog is mounted only while open.
    function Harness(): React.JSX.Element {
      const [open, setOpen] = React.useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open
          </button>
          {open && (
            <EventFormDialog
              {...makeProps({ mode: 'create', initialValues: TIMED, onOpenChange: setOpen })}
            />
          )}
        </>
      )
    }
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open' }))
    await user.click(screen.getByRole('button', { name: 'Add note' }))
    await user.type(screen.getByRole('textbox', { name: 'Note 1 text' }), 'Abandoned draft')
    await user.click(screen.getByRole('button', { name: /cancel/i }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Open' }))
    const details = screen.getByRole('region', { name: 'Details' })
    expect(within(details).queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('Abandoned draft')).not.toBeInTheDocument()
  })

  it('a series edit with untouched details sends no details, so the stored list stays', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'edit',
          showTracking: true,
          initialValues: { ...TIMED, recurrence: { freq: 'daily' }, details: SEEDED },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.recurrence).toEqual({ freq: 'daily' })
    expect(payload).not.toHaveProperty('details')
  })

  it('an edit with untouched details sends no details key', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({ onSubmit, mode: 'edit', initialValues: { ...TIMED, details: SEEDED } })}
      />,
    )
    await user.clear(screen.getByRole('textbox', { name: 'Title' }))
    await user.type(screen.getByRole('textbox', { name: 'Title' }), 'Renamed')
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload.title).toBe('Renamed')
    expect(payload).not.toHaveProperty('details')
  })

  it('an edit seeded with no details (event not loaded yet) never writes an empty list', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({ onSubmit, mode: 'edit', initialValues: { ...TIMED, details: [] } })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('details')
  })

  it('an edit that changes and then restores the list sends no details key', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({ onSubmit, mode: 'edit', initialValues: { ...TIMED, details: SEEDED } })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Move Link 1 up' }))
    await user.click(screen.getByRole('button', { name: 'Move Note 1 up' }))
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('details')
  })

  it('an edit that only adds a blank checklist item sends no details key', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    const seeded: EventFormValues['details'] = [
      {
        id: 'c1',
        kind: 'checklist',
        shared: false,
        label: 'Bring',
        items: [{ id: 'i1', text: 'Card', done: false }],
      },
    ]
    render(
      <EventFormDialog
        {...makeProps({ onSubmit, mode: 'edit', initialValues: { ...TIMED, details: seeded } })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /add item/i }))
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('details')
  })

  it('create mode always sends details, even an unchanged duplicated list', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({ onSubmit, mode: 'create', initialValues: { ...TIMED, details: SEEDED } })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect((onSubmit.mock.calls[0]![0] as EventFormValues).details).toEqual(SEEDED)
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// Fixed events (cybond-specs#9)
// ═══════════════════════════════════════════════════════════════════════════════

describe('fixed switch', () => {
  const START_AT = '2025-06-18T14:00:00.000Z'
  const END_AT = '2025-06-18T15:00:00.000Z'
  const FIXED_LABEL = FIXED_SWITCH_LABEL
  const HINT = /turn off fixed to change the time/i
  const ORIGINAL_TZ = process.env['TZ']

  beforeEach(() => {
    process.env['TZ'] = 'UTC'
  })

  afterEach(() => {
    if (ORIGINAL_TZ === undefined) {
      delete process.env['TZ']
    } else {
      process.env['TZ'] = ORIGINAL_TZ
    }
  })

  function isReadOnly(el: HTMLElement): boolean {
    return (
      (el as HTMLInputElement).disabled ||
      (el as HTMLInputElement).readOnly ||
      el.getAttribute('aria-disabled') === 'true' ||
      el.getAttribute('aria-readonly') === 'true'
    )
  }

  function editProps(overrides: Partial<EventFormDialogProps> = {}): EventFormDialogProps {
    return makeProps({
      mode: 'edit',
      initialValues: { title: 'Work', startAt: START_AT, endAt: END_AT, fixed: true },
      ...overrides,
    })
  }

  async function save(onSubmit: ReturnType<typeof vi.fn>): Promise<EventFormValues> {
    await userEvent.setup().click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    return onSubmit.mock.calls[0]![0] as EventFormValues
  }

  /** Moves the end of a `START_AT`-`END_AT` row (2 to 3 PM) onto its start. */
  async function typeEndAsStart(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    const hour = screen.getByRole('spinbutton', { name: 'End time hour' })
    await user.clear(hour)
    await user.type(hour, '2{Enter}')
  }

  it('renders an off "Fixed (can\'t be moved)" switch in create mode', () => {
    render(<EventFormDialog {...makeProps({ mode: 'create' })} />)
    expect(screen.getByRole('switch', { name: FIXED_LABEL })).not.toBeChecked()
  })

  it('shows the lock beside the Fixed label: open while off, closed while on', async () => {
    render(<EventFormDialog {...makeProps({ mode: 'create' })} />)
    const fixedSwitch = screen.getByRole('switch', { name: FIXED_LABEL })
    const row = fixedSwitch.parentElement!
    expect(row.querySelector('svg.lucide-lock-open')).toHaveAttribute('aria-hidden', 'true')
    expect(row.querySelector('svg.lucide-lock')).toBeNull()
    await userEvent.setup().click(fixedSwitch)
    expect(row.querySelector('svg.lucide-lock')).toHaveAttribute('aria-hidden', 'true')
    expect(row.querySelector('svg.lucide-lock-open')).toBeNull()
    // The glyph is decoration: the switch keeps its label as its whole name.
    expect(screen.getByRole('switch', { name: FIXED_LABEL })).toBeChecked()
  })

  it('renders the switch in edit mode, seeded from initialValues.fixed', () => {
    render(<EventFormDialog {...editProps()} />)
    expect(screen.getByRole('switch', { name: FIXED_LABEL })).toBeChecked()
  })

  it('offers the switch for a series edit too (Repeat shown)', () => {
    render(
      <EventFormDialog
        {...editProps({
          initialValues: {
            title: 'Work',
            startAt: START_AT,
            endAt: END_AT,
            fixed: true,
            recurrence: { freq: 'weekly', weekdays: [1] },
          },
        })}
      />,
    )
    expect(screen.getByRole('switch', { name: FIXED_LABEL })).toBeChecked()
  })

  it('shows no hint and editable time fields while Fixed is off', () => {
    render(
      <EventFormDialog
        {...editProps({ initialValues: { title: 'W', startAt: START_AT, endAt: END_AT } })}
      />,
    )
    expect(screen.queryByText(HINT)).not.toBeInTheDocument()
    expect(isReadOnly(screen.getByRole('spinbutton', { name: 'Start time hour' }))).toBe(false)
    expect(isReadOnly(screen.getByRole('switch', { name: /all day/i }))).toBe(false)
  })

  it('while Fixed is on: time fields, date and all-day are read-only, with the hint', () => {
    render(<EventFormDialog {...editProps()} />)
    expect(screen.getByText(HINT)).toBeInTheDocument()
    expect(isReadOnly(screen.getByRole('spinbutton', { name: 'Start time hour' }))).toBe(true)
    expect(isReadOnly(screen.getByRole('spinbutton', { name: 'End time hour' }))).toBe(true)
    expect(isReadOnly(screen.getByRole('button', { name: /pick a date|jun/i }))).toBe(true)
    expect(isReadOnly(screen.getByRole('switch', { name: /all day/i }))).toBe(true)
  })

  it('switching Fixed on in the dialog makes the time fields read-only and shows the hint', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...editProps({ initialValues: { title: 'W', startAt: START_AT, endAt: END_AT } })}
      />,
    )
    await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
    expect(screen.getByText(HINT)).toBeInTheDocument()
    expect(isReadOnly(screen.getByRole('spinbutton', { name: 'Start time hour' }))).toBe(true)
  })

  it('switching Fixed off unlocks the time fields and removes the hint', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...editProps()} />)
    await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
    expect(screen.queryByText(HINT)).not.toBeInTheDocument()
    expect(isReadOnly(screen.getByRole('spinbutton', { name: 'Start time hour' }))).toBe(false)
  })

  it('always emits fixed in the payload (false by default)', async () => {
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'create',
          initialValues: { title: 'Lunch', startAt: START_AT, endAt: END_AT },
        })}
      />,
    )
    expect((await save(onSubmit)).fixed).toBe(false)
  })

  it('emits fixed:true after switching it on in create mode', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'create',
          initialValues: { title: 'Work', startAt: START_AT, endAt: END_AT },
        })}
      />,
    )
    await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
    expect((await save(onSubmit)).fixed).toBe(true)
  })

  it('saving an untouched fixed event keeps fixed:true and the original time', async () => {
    const onSubmit = vi.fn()
    render(<EventFormDialog {...editProps({ onSubmit })} />)
    const payload = await save(onSubmit)
    expect(payload).toMatchObject({ fixed: true, startAt: START_AT, endAt: END_AT })
  })

  describe('series Repeat while Fixed', () => {
    function seriesProps(fixed: boolean): EventFormDialogProps {
      return editProps({
        initialValues: {
          title: 'Work',
          startAt: START_AT,
          endAt: END_AT,
          fixed,
          recurrence: { freq: 'weekly', weekdays: [1, 3], until: '2025-12-31' },
        },
      })
    }

    it('makes every Repeat control read-only, with the hint, while Fixed is on', () => {
      render(<EventFormDialog {...seriesProps(true)} />)
      const repeat = screen.getByRole('combobox', { name: 'Repeat' })
      expect(isReadOnly(repeat)).toBe(true)
      const hintIds = repeat.getAttribute('aria-describedby')!.split(' ')
      expect(hintIds.map((id) => document.getElementById(id)?.textContent)).toContain(
        'Turn off Fixed to change the time',
      )
      for (const day of within(screen.getByRole('group', { name: 'Repeat days' })).getAllByRole(
        'button',
      )) {
        expect(isReadOnly(day)).toBe(true)
      }
      expect(isReadOnly(screen.getByRole('button', { name: /ends on|december/i }))).toBe(true)
      expect(screen.getByText(HINT)).toBeInTheDocument()
    })

    it('leaves the Repeat controls editable while Fixed is off', () => {
      render(<EventFormDialog {...seriesProps(false)} />)
      expect(isReadOnly(screen.getByRole('combobox', { name: 'Repeat' }))).toBe(false)
      expect(isReadOnly(screen.getByRole('button', { name: 'Monday' }))).toBe(false)
      expect(screen.queryByText(HINT)).not.toBeInTheDocument()
    })

    it('turning Fixed off unlocks Repeat, and the rule edit saves with fixed:false', async () => {
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      render(<EventFormDialog {...seriesProps(true)} onSubmit={onSubmit} />)
      await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
      await user.click(screen.getByRole('button', { name: 'Friday' }))
      const payload = await save(onSubmit)
      expect(payload.fixed).toBe(false)
      expect(payload.recurrence?.weekdays).toEqual([1, 3, 5])
    })

    it('a click on a read-only weekday changes nothing', async () => {
      const onSubmit = vi.fn()
      render(<EventFormDialog {...seriesProps(true)} onSubmit={onSubmit} />)
      fireEvent.click(screen.getByRole('button', { name: 'Friday' }))
      expect((await save(onSubmit)).recurrence?.weekdays).toEqual([1, 3])
    })
  })

  // Owner ruling: changing a series' Fixed also changes its upcoming events, so
  // the series edit says so under the switch while the change is pending.
  describe('series Fixed change reaches upcoming events', () => {
    const FIX_HINT = 'Upcoming events in this series will be fixed too.'
    const UNFIX_HINT = 'Upcoming events in this series will be movable again.'

    function seriesProps(fixed: boolean): EventFormDialogProps {
      return editProps({
        initialValues: {
          title: 'Work',
          startAt: START_AT,
          endAt: END_AT,
          fixed,
          recurrence: { freq: 'weekly', weekdays: [1, 3] },
        },
      })
    }

    it('turning Fixed on says upcoming events will be fixed too, and clears when turned back', async () => {
      const user = userEvent.setup()
      render(<EventFormDialog {...seriesProps(false)} />)
      const region = screen.getByTestId('fixed-series-hint')
      expect(region).toHaveAttribute('role', 'status')
      expect(region).toHaveTextContent('')
      const fixedSwitch = screen.getByRole('switch', { name: FIXED_LABEL })

      await user.click(fixedSwitch)
      expect(screen.getByTestId('fixed-series-hint')).toBe(region)
      expect(region).toHaveTextContent(FIX_HINT)
      expect(fixedSwitch.getAttribute('aria-describedby')!.split(' ')).toContain(region.id)

      await user.click(fixedSwitch)
      expect(region).toHaveTextContent('')
      expect(fixedSwitch.getAttribute('aria-describedby') ?? '').not.toContain(region.id)
    })

    it('turning Fixed off says upcoming events will be movable again, and clears when turned back', async () => {
      const user = userEvent.setup()
      render(<EventFormDialog {...seriesProps(true)} />)
      const region = screen.getByTestId('fixed-series-hint')
      expect(region).toHaveTextContent('')
      const fixedSwitch = screen.getByRole('switch', { name: FIXED_LABEL })

      await user.click(fixedSwitch)
      expect(region).toHaveTextContent(UNFIX_HINT)
      expect(fixedSwitch.getAttribute('aria-describedby')).toBe(region.id)

      await user.click(fixedSwitch)
      expect(region).toHaveTextContent('')
    })

    it('shows nothing new on a one-off event edit', async () => {
      const user = userEvent.setup()
      render(<EventFormDialog {...editProps()} />)
      await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
      await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
      expect(screen.queryByTestId('fixed-series-hint')).not.toBeInTheDocument()
      expect(screen.queryByText(/upcoming events/i)).not.toBeInTheDocument()
    })

    it('shows nothing when creating a repeating event (no occurrences exist yet)', async () => {
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...makeProps({
            mode: 'create',
            initialValues: {
              title: 'Work',
              startAt: START_AT,
              endAt: END_AT,
              recurrence: { freq: 'weekly', weekdays: [1, 3] },
            },
          })}
        />,
      )
      await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
      expect(screen.queryByTestId('fixed-series-hint')).not.toBeInTheDocument()
      expect(screen.queryByText(/upcoming events/i)).not.toBeInTheDocument()
    })
  })

  // Director decision (fixed-events review): on a STORED-fixed event or series,
  // switching Fixed back on restores the seeded time (and Repeat rule), so the
  // read-only fields always show what will be saved; the callers then send no
  // time for it (editTimeFields / useSeriesActions), which is now the truth.
  describe('switching Fixed back on restores the stored time', () => {
    const RESTORED_HINT = 'Time restored — turn off Fixed to change it'

    async function setStartHour(user: ReturnType<typeof userEvent.setup>, hour: string) {
      const field = screen.getByRole('spinbutton', { name: 'Start time hour' })
      await user.clear(field)
      await user.type(field, hour)
    }

    function hourValue(name: string): string | null {
      return (screen.getByRole('spinbutton', { name }) as HTMLInputElement).value
    }

    it('event: off → move to 10:00 → on shows the stored time and saves it', async () => {
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      render(<EventFormDialog {...editProps({ onSubmit, use24h: true })} />)
      const fixedSwitch = screen.getByRole('switch', { name: FIXED_LABEL })
      await user.click(fixedSwitch)
      await setStartHour(user, '10')
      expect(hourValue('Start time hour')).toBe('10')
      await user.click(fixedSwitch)

      expect(hourValue('Start time hour')).toBe('14')
      expect(hourValue('End time hour')).toBe('15')
      expect(screen.getByRole('button', { name: 'Date June 18, 2025' })).toBeInTheDocument()
      expect(screen.getByRole('switch', { name: 'All day' })).not.toBeChecked()
      expect(screen.getByText(RESTORED_HINT)).toBeInTheDocument()

      const payload = await save(onSubmit)
      expect(payload).toMatchObject({
        fixed: true,
        startAt: START_AT,
        endAt: END_AT,
        allDay: false,
      })
      // The caller sends no time for a stored-fixed event that stays fixed —
      // which is exactly what the read-only fields show.
      expect(editTimeFields(payload, true, undefined)).toEqual({})
    })

    it('event: restores All day too', async () => {
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      render(<EventFormDialog {...editProps({ onSubmit, use24h: true })} />)
      const fixedSwitch = screen.getByRole('switch', { name: FIXED_LABEL })
      await user.click(fixedSwitch)
      await user.click(screen.getByRole('switch', { name: 'All day' }))
      await user.click(fixedSwitch)
      expect(screen.getByRole('switch', { name: 'All day' })).not.toBeChecked()
      expect(hourValue('Start time hour')).toBe('14')
      expect(await save(onSubmit)).toMatchObject({ allDay: false, startAt: START_AT })
    })

    it('series: off → move and change the rule → on shows the stored rule and saves it', async () => {
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...editProps({
            onSubmit,
            use24h: true,
            initialValues: {
              title: 'Work',
              startAt: START_AT,
              endAt: END_AT,
              fixed: true,
              recurrence: { freq: 'weekly', weekdays: [1, 3], until: '2025-12-31' },
            },
          })}
        />,
      )
      const fixedSwitch = screen.getByRole('switch', { name: FIXED_LABEL })
      await user.click(fixedSwitch)
      await setStartHour(user, '10')
      await user.click(screen.getByRole('button', { name: 'Friday' }))
      await user.click(fixedSwitch)

      expect(hourValue('Start time hour')).toBe('14')
      expect(screen.getByRole('button', { name: 'Friday' })).toHaveAttribute(
        'aria-pressed',
        'false',
      )
      expect(screen.getByRole('button', { name: 'Monday' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByText(RESTORED_HINT)).toBeInTheDocument()

      const payload = await save(onSubmit)
      expect(payload).toMatchObject({ fixed: true, startAt: START_AT, endAt: END_AT })
      expect(payload.recurrence).toEqual({ freq: 'weekly', weekdays: [1, 3], until: '2025-12-31' })
    })

    it('series: restores a weekday-only rule change (time untouched)', async () => {
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...editProps({
            onSubmit,
            initialValues: {
              title: 'Work',
              startAt: START_AT,
              endAt: END_AT,
              fixed: true,
              recurrence: { freq: 'weekly', weekdays: [3, 1] },
            },
          })}
        />,
      )
      const fixedSwitch = screen.getByRole('switch', { name: FIXED_LABEL })
      await user.click(fixedSwitch)
      await user.click(screen.getByRole('button', { name: 'Friday' }))
      await user.click(fixedSwitch)
      expect(screen.getByRole('button', { name: 'Friday' })).toHaveAttribute(
        'aria-pressed',
        'false',
      )
      expect(screen.getByText(RESTORED_HINT)).toBeInTheDocument()
      expect((await save(onSubmit)).recurrence?.weekdays).toEqual([1, 3])
    })

    it('series: an unchanged rule in a different stored order is not a restore', async () => {
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...editProps({
            initialValues: {
              title: 'Work',
              startAt: START_AT,
              endAt: END_AT,
              fixed: true,
              recurrence: { freq: 'weekly', weekdays: [3, 1] },
            },
          })}
        />,
      )
      const fixedSwitch = screen.getByRole('switch', { name: FIXED_LABEL })
      await user.click(fixedSwitch)
      await user.click(fixedSwitch)
      expect(screen.queryByText(RESTORED_HINT)).not.toBeInTheDocument()
    })

    it('series: restores a changed Repeat frequency', async () => {
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...editProps({
            onSubmit,
            initialValues: {
              title: 'Work',
              startAt: START_AT,
              endAt: END_AT,
              fixed: true,
              recurrence: { freq: 'monthly', nthOrdinal: 3, nthWeekday: 3 },
            },
          })}
        />,
      )
      const fixedSwitch = screen.getByRole('switch', { name: FIXED_LABEL })
      await user.click(fixedSwitch)
      await selectComboboxOption(user, 'Repeat', 'Daily')
      await user.click(fixedSwitch)
      expect(screen.getByRole('combobox', { name: 'Repeat' })).toHaveTextContent('Monthly')
      expect((await save(onSubmit)).recurrence).toEqual({
        freq: 'monthly',
        nthOrdinal: 3,
        nthWeekday: 3,
      })
    })

    it('announces the revert in the always-mounted hint region, once per revert', async () => {
      const user = userEvent.setup()
      render(<EventFormDialog {...editProps({ use24h: true })} />)
      const fixedSwitch = screen.getByRole('switch', { name: FIXED_LABEL })
      const region = screen.getByTestId('fixed-hint')
      expect(region).toHaveAttribute('role', 'status')
      await user.click(fixedSwitch)
      expect(screen.getByTestId('fixed-hint')).toBe(region)
      expect(region).toHaveTextContent('')
      await setStartHour(user, '10')
      await user.click(fixedSwitch)
      expect(region).toHaveTextContent(RESTORED_HINT)
      expect(fixedSwitch.getAttribute('aria-describedby')).toBe(region.id)
    })

    it('says nothing was restored when the time was not changed', async () => {
      const user = userEvent.setup()
      render(<EventFormDialog {...editProps({ use24h: true })} />)
      const fixedSwitch = screen.getByRole('switch', { name: FIXED_LABEL })
      await user.click(fixedSwitch)
      await user.click(fixedSwitch)
      expect(screen.getByTestId('fixed-hint')).toHaveTextContent(
        'Turn off Fixed to change the time',
      )
      expect(screen.queryByText(RESTORED_HINT)).not.toBeInTheDocument()
    })

    it('an event stored NOT fixed keeps the edited time when Fixed is switched on, and saves it', async () => {
      const onSubmit = vi.fn()
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...editProps({
            onSubmit,
            use24h: true,
            initialValues: { title: 'Lunch', startAt: START_AT, endAt: END_AT, fixed: false },
          })}
        />,
      )
      await setStartHour(user, '10')
      await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
      expect(hourValue('Start time hour')).toBe('10')
      expect(screen.queryByText(RESTORED_HINT)).not.toBeInTheDocument()
      const payload = await save(onSubmit)
      expect(payload.fixed).toBe(true)
      expect(payload.startAt).toBe('2025-06-18T10:00:00.000Z')
      // Stored not fixed: the caller sends the time with fixed:true.
      expect(editTimeFields(payload, false, undefined)).toEqual({
        startAt: '2025-06-18T10:00:00.000Z',
        endAt: END_AT,
        allDay: false,
      })
    })
  })

  describe('accessible names (browser axe button-name)', () => {
    function labelledText(el: HTMLElement): string {
      return el
        .getAttribute('aria-labelledby')!
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ')
    }

    it('names the Fixed and All day switches by aria-labelledby on their visible labels', () => {
      render(<EventFormDialog {...editProps()} />)
      expect(labelledText(screen.getByRole('switch', { name: FIXED_LABEL }))).toBe(FIXED_LABEL)
      expect(labelledText(screen.getByRole('switch', { name: 'All day' }))).toBe('All day')
    })

    it('names the Track this series switch by aria-labelledby on its visible label', () => {
      render(
        <EventFormDialog
          {...makeProps({
            mode: 'create',
            initialValues: { title: 'W', recurrence: { freq: 'daily' } },
          })}
        />,
      )
      const tracked = screen.getByRole('switch', { name: 'Track this series' })
      expect(labelledText(tracked)).toBe('Track this series')
    })

    it('names the one-off Track this event switch by its visible label', () => {
      render(<EventFormDialog {...makeProps({ mode: 'create', initialValues: { title: 'W' } })} />)
      const tracked = screen.getByRole('switch', { name: 'Track this event' })
      expect(labelledText(tracked)).toBe('Track this event')
    })

    it('wires the read-only Date label to the date button, keeping the date in its name', () => {
      render(<EventFormDialog {...editProps()} />)
      const dateButton = screen.getByRole('button', { name: 'Date June 18, 2025' })
      expect(isReadOnly(dateButton)).toBe(true)
      const label = screen.getByText('Date', { selector: 'label' })
      expect(label).toHaveAttribute('for', dateButton.id)
    })

    it('has no axe violations for a fixed series edit, in either theme', async () => {
      render(
        <EventFormDialog
          {...editProps({
            showTracking: true,
            initialValues: {
              title: 'Work',
              startAt: START_AT,
              endAt: END_AT,
              fixed: true,
              tracked: true,
              recurrence: { freq: 'weekly', weekdays: [1, 3], until: '2025-12-31' },
            },
          })}
        />,
      )
      // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
      const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        expect(await axe(document.body, options)).toHaveNoViolations()
      }
      document.documentElement.className = ''
    })

    it('wires the all-day Date label to its date button too', () => {
      render(
        <EventFormDialog
          {...editProps({
            initialValues: { title: 'Trip', startAt: START_AT, endAt: END_AT, allDay: true },
          })}
        />,
      )
      const dateButton = screen.getByRole('button', { name: 'Date June 18, 2025' })
      expect(isReadOnly(dateButton)).toBe(false)
      expect(screen.getByText('Date', { selector: 'label' })).toHaveAttribute('for', dateButton.id)
    })
  })

  it('turning Fixed off, changing the time and saving emits ONE payload with the new time and fixed:false', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...editProps({ onSubmit })} />)
    await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
    const hour = screen.getByRole('spinbutton', { name: 'Start time hour' })
    await user.clear(hour)
    // 1 PM keeps the start before the seeded 3 PM end on the same day.
    await user.type(hour, '1')
    const payload = await save(onSubmit)
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(payload.fixed).toBe(false)
    expect(payload.startAt).toBe('2025-06-18T13:00:00.000Z')
  })

  it('does not block Save on the time order while Fixed holds the time read-only', async () => {
    const onSubmit = vi.fn()
    // A stored-fixed row exactly a day long: its minute fields read the end
    // (09:00) equal to the start (09:00), which would block any other row.
    render(
      <EventFormDialog
        {...editProps({
          onSubmit,
          initialValues: {
            title: 'Night shift',
            startAt: '2025-06-18T09:00:00.000Z',
            endAt: '2025-06-19T09:00:00.000Z',
            fixed: true,
          },
        })}
      />,
    )
    const saveButton = screen.getByRole('button', { name: /save/i })
    expect(saveButton).not.toBeDisabled()
    expect(saveButton).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByText("End time can't be the same as the start time.")).toBeNull()
    const payload = await save(onSubmit)
    expect(payload.fixed).toBe(true)
  })

  // Only a row stored fixed that stays fixed sends no time; anything else with
  // Fixed on sends the time it shows, so an end equal to the start still blocks.
  it('still blocks Save on the time order for a new event with Fixed switched on', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          onSubmit,
          initialValues: { title: 'Shift', startAt: START_AT, endAt: START_AT },
        })}
      />,
    )
    await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
    const saveButton = screen.getByRole('button', { name: /save/i })
    expect(saveButton).toBeDisabled()
    expect(saveButton).toHaveAccessibleDescription('Fix the end time to save.')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('still blocks Save on the time order for a non-fixed row retimed, then switched to Fixed', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...editProps({ initialValues: { title: 'Shift', startAt: START_AT, endAt: END_AT } })}
      />,
    )
    await typeEndAsStart(user)
    await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
    const saveButton = screen.getByRole('button', { name: /save/i })
    expect(saveButton).toBeDisabled()
    expect(saveButton).toHaveAccessibleDescription('Fix the end time to save.')
  })

  describe('the inline time error with Fixed on (#625)', () => {
    const ORIGINAL_TZ = process.env['TZ']
    const ORDER_ERROR = "End time can't be the same as the start time."
    const GAP_ERROR = "This time doesn't exist on this day."
    // 01:30 EST to 03:00 EDT on the New York spring-forward day.
    const GAP_DAY = { startAt: '2026-03-08T06:30:00.000Z', endAt: '2026-03-08T07:00:00.000Z' }

    afterEach(() => {
      if (ORIGINAL_TZ === undefined) {
        delete process.env['TZ']
      } else {
        process.env['TZ'] = ORIGINAL_TZ
      }
    })

    function expectDescribedBy(error: HTMLElement): void {
      expect(error).toHaveClass('text-destructive-text')
      for (const name of ['Start time hour', 'End time hour', 'End time minute']) {
        const field = screen.getByRole('spinbutton', { name })
        expect(field).toBeDisabled()
        expect(field).toHaveAttribute('aria-describedby', error.id)
        expect(field).not.toHaveAttribute('aria-invalid')
      }
      expect(error.parentElement).toContainElement(
        screen.getByRole('spinbutton', { name: 'End time hour' }),
      )
    }

    it('shows an end equal to the start for a non-fixed row retimed, then switched to Fixed', async () => {
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...editProps({ initialValues: { title: 'Shift', startAt: START_AT, endAt: END_AT } })}
        />,
      )
      await typeEndAsStart(user)
      await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
      expectDescribedBy(screen.getByText(ORDER_ERROR))
    })

    it('shows an end equal to the start for a new event with Fixed on', async () => {
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...makeProps({
            mode: 'create',
            initialValues: { title: 'Shift', startAt: START_AT, endAt: START_AT },
          })}
        />,
      )
      await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
      expectDescribedBy(screen.getByText(ORDER_ERROR))
    })

    it('shows a typed spring-forward gap time once Fixed is switched on (#615)', async () => {
      process.env['TZ'] = 'America/New_York'
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...makeProps({
            mode: 'create',
            use24h: true,
            initialValues: { title: 'Gap', ...GAP_DAY },
          })}
        />,
      )
      const start = screen.getByRole('spinbutton', { name: 'Start time hour' })
      await user.clear(start)
      await user.type(start, '02{Enter}')
      const end = screen.getByRole('spinbutton', { name: 'End time hour' })
      await user.clear(end)
      await user.type(end, '03{Enter}')
      await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
      expectDescribedBy(screen.getByText(GAP_ERROR))
      expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
    })

    it('shows a copy days gap day inline, and every id the group names resolves (#624)', async () => {
      process.env['TZ'] = 'America/New_York'
      const user = userEvent.setup()
      render(
        <EventFormDialog
          {...makeProps({
            mode: 'create',
            use24h: true,
            showRepeatOn: true,
            initialValues: {
              title: 'Gap',
              startAt: '2026-03-09T06:30:00.000Z',
              endAt: '2026-03-09T07:00:00.000Z',
            },
          })}
        />,
      )
      await user.click(screen.getByRole('switch', { name: FIXED_LABEL }))
      await user.click(screen.getByRole('button', { name: 'Sunday' }))
      const error = screen.getByText("This time doesn't exist on Sunday.")
      expectDescribedBy(error)
      const ids = screen
        .getByRole('group', { name: 'Copy to other days' })
        .getAttribute('aria-describedby')!
        .split(' ')
      expect(ids).toContain(error.id)
      for (const id of ids) expect(document.getElementById(id)).not.toBeNull()
      expect(document.querySelectorAll(`[id="${error.id}"]`)).toHaveLength(1)
    })
  })

  it('shows no inline time error for a stored-fixed row that stays fixed (#625)', () => {
    // Exactly a day long: the fields read the end equal to the start.
    render(
      <EventFormDialog
        {...editProps({
          initialValues: {
            title: 'Night shift',
            startAt: '2025-06-18T09:00:00.000Z',
            endAt: '2025-06-19T09:00:00.000Z',
            fixed: true,
          },
        })}
      />,
    )
    expect(screen.queryByText("End time can't be the same as the start time.")).toBeNull()
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// Remind me (cybond-specs#5)
// ═══════════════════════════════════════════════════════════════════════════════

describe('remind me', () => {
  const START_AT = '2025-06-18T14:00:00.000Z'
  const END_AT = '2025-06-18T15:00:00.000Z'
  const TIMED = { title: 'Lift', startAt: START_AT, endAt: END_AT }
  const EXERCISE = {
    id: 'e1',
    kind: 'exercise',
    plan: {
      routes: [
        {
          id: 'r',
          name: 'Main',
          items: [{ id: 'a', name: 'Squat', dose: { kind: 'duration', minutes: 1 }, cues: [] }],
        },
      ],
    },
    shared: false,
  } as unknown as NonNullable<EventFormValues['details']>[number]
  const ORIGINAL_TZ = process.env['TZ']

  beforeEach(() => {
    process.env['TZ'] = 'UTC'
  })

  afterEach(() => {
    if (ORIGINAL_TZ === undefined) {
      delete process.env['TZ']
    } else {
      process.env['TZ'] = ORIGINAL_TZ
    }
  })

  function remindSelect(): HTMLElement | null {
    return screen.queryByRole('combobox', { name: 'Remind me' })
  }

  async function save(onSubmit: ReturnType<typeof vi.fn>): Promise<EventFormValues> {
    await userEvent.setup().click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    return onSubmit.mock.calls[0]![0] as EventFormValues
  }

  it('is not offered for a plain event, and the payload carries no lead time', async () => {
    const onSubmit = vi.fn()
    render(<EventFormDialog {...makeProps({ onSubmit, mode: 'create', initialValues: TIMED })} />)
    expect(remindSelect()).not.toBeInTheDocument()
    expect(await save(onSubmit)).not.toHaveProperty('remindMinutesBefore')
  })

  it('is offered, Off by default, once the event repeats (a series is tracked)', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps({ onSubmit, mode: 'create', initialValues: TIMED })} />)
    await selectComboboxOption(user, 'Repeat', 'Daily')
    expect(remindSelect()).toHaveTextContent(/^off$/i)
    expect((await save(onSubmit)).remindMinutesBefore).toBeNull()
  })

  it('is offered for a one-off once it is tracked (#798)', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps({ onSubmit, mode: 'create', initialValues: TIMED })} />)
    await user.click(screen.getByRole('switch', { name: 'Track this event' }))
    await selectComboboxOption(user, 'Remind me', '10 min before')
    expect(await save(onSubmit)).toMatchObject({ tracked: true, remindMinutesBefore: 10 })
  })

  it('emits the chosen lead time for a new habit', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'create',
          initialValues: { ...TIMED, tracked: true, recurrence: { freq: 'daily' } },
        })}
      />,
    )
    await selectComboboxOption(user, 'Remind me', '10 min before')
    expect(remindSelect()).toHaveTextContent('10 min before')
    expect((await save(onSubmit)).remindMinutesBefore).toBe(10)
  })

  it('offers every lead time from the shared constants', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({ mode: 'edit', initialValues: { ...TIMED, details: [EXERCISE] } })}
      />,
    )
    await user.click(remindSelect()!)
    const listbox = await screen.findByRole('listbox')
    expect(
      within(listbox)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Off', 'At start', '10 min before', '30 min before', '60 min before'])
  })

  it('is offered for an event with an exercise block, seeded from the stored value', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'edit',
          initialValues: { ...TIMED, details: [EXERCISE], remindMinutesBefore: 30 },
        })}
      />,
    )
    expect(remindSelect()).toHaveTextContent('30 min before')
    await selectComboboxOption(user, 'Remind me', 'At start')
    expect((await save(onSubmit)).remindMinutesBefore).toBe(0)
  })

  it('goes away when the exercise block is removed', async () => {
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'edit',
          initialValues: { ...TIMED, details: [EXERCISE] },
        })}
      />,
    )
    expect(remindSelect()).toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: /remove exercise/i }))
    expect(remindSelect()).not.toBeInTheDocument()
    expect(await save(onSubmit)).not.toHaveProperty('remindMinutesBefore')
  })

  it('stays offered for a stored reminder, so it can be turned off', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'edit',
          initialValues: { ...TIMED, remindMinutesBefore: 60 },
        })}
      />,
    )
    expect(remindSelect()).toHaveTextContent('60 min before')
    await selectComboboxOption(user, 'Remind me', 'Off')
    expect((await save(onSubmit)).remindMinutesBefore).toBeNull()
  })

  it('a stored at-start reminder counts as stored, not as off', () => {
    render(
      <EventFormDialog
        {...makeProps({ mode: 'edit', initialValues: { ...TIMED, remindMinutesBefore: 0 } })}
      />,
    )
    expect(remindSelect()).toHaveTextContent('At start')
  })

  it('is offered for a tracked occurrence edited where tracking is hidden', async () => {
    const onSubmit = vi.fn()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'edit',
          showRecurrence: false,
          initialValues: { ...TIMED, tracked: true },
        })}
      />,
    )
    expect(remindSelect()).toHaveTextContent(/^off$/i)
    const values = await save(onSubmit)
    expect(values.remindMinutesBefore).toBeNull()
    expect(values).not.toHaveProperty('tracked')
  })

  it('untracking a new series hides it again and drops the lead time', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(<EventFormDialog {...makeProps({ onSubmit, mode: 'create', initialValues: TIMED })} />)
    await selectComboboxOption(user, 'Repeat', 'Daily')
    await selectComboboxOption(user, 'Remind me', '30 min before')
    await user.click(screen.getByRole('switch', { name: 'Track this series' }))
    expect(remindSelect()).not.toBeInTheDocument()
    expect(await save(onSubmit)).not.toHaveProperty('remindMinutesBefore')
  })

  it('a new habit hides it and drops the lead time once tracking is switched off', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'create',
          initialValues: { ...TIMED, tracked: true, recurrence: { freq: 'daily' } },
        })}
      />,
    )
    await selectComboboxOption(user, 'Remind me', '30 min before')
    await user.click(screen.getByRole('switch', { name: 'Track this series' }))
    expect(remindSelect()).not.toBeInTheDocument()
    expect(await save(onSubmit)).not.toHaveProperty('remindMinutesBefore')
  })

  it('a new habit keeps it once Repeat is "Does not repeat": it stays a tracked one-off', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...makeProps({
          onSubmit,
          mode: 'create',
          initialValues: { ...TIMED, tracked: true, recurrence: { freq: 'daily' } },
        })}
      />,
    )
    await selectComboboxOption(user, 'Remind me', '30 min before')
    await selectComboboxOption(user, 'Repeat', 'Does not repeat')
    expect(screen.getByRole('switch', { name: 'Track this event' })).toBeChecked()
    expect(remindSelect()).toHaveTextContent('30 min before')
    expect(await save(onSubmit)).toMatchObject({ tracked: true, remindMinutesBefore: 30 })
  })

  it('wires its visible label to the select', () => {
    render(
      <EventFormDialog
        {...makeProps({ mode: 'edit', initialValues: { ...TIMED, remindMinutesBefore: 10 } })}
      />,
    )
    const label = screen.getByText('Remind me', { selector: 'label' })
    expect(label).toHaveAttribute('for', remindSelect()!.id)
  })

  it('has no axe violations with the select shown, in either theme', async () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'edit',
          initialValues: { ...TIMED, details: [EXERCISE], remindMinutesBefore: 10 },
        })}
      />,
    )
    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body, options)).toHaveNoViolations()
    }
    document.documentElement.className = ''
  })
})
