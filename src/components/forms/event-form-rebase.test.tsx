import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import { EventFormDialog, type EventFormValues } from './event-form-dialog'

// `rebaseKey`: the row changed under the open form, which takes it in place.

beforeEach(() => vi.stubEnv('TZ', 'UTC'))
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

const at = (hour: number, day = 9): string => new Date(Date.UTC(2026, 11, day, hour)).toISOString()

const FIRST: Partial<EventFormValues> = {
  title: 'Run',
  startAt: at(7),
  endAt: at(8),
  allDay: false,
  location: 'Park',
  description: 'Easy',
  color: '#22c55e',
  visibility: 'private',
  recurrence: { freq: 'weekly', weekdays: [3], until: '2027-03-01' },
  tracked: true,
  weeklyTarget: null,
  usesGear: false,
  details: [],
}

const NEXT: Partial<EventFormValues> = {
  ...FIRST,
  startAt: at(9, 10),
  endAt: at(11, 10),
  location: 'Track',
  description: 'Hard',
  recurrence: { freq: 'weekly', weekdays: [1, 3], until: '2027-04-01' },
  weeklyTarget: 5,
  usesGear: true,
  details: [{ id: 'n', kind: 'note', text: 'Laps', shared: false }],
  remindMinutesBefore: 10,
}

const form = (values: Partial<EventFormValues>, rebaseKey?: string): React.JSX.Element => (
  <EventFormDialog
    open
    mode="edit"
    editsSeries
    showTracking
    showUsesGear
    use24h
    onOpenChange={vi.fn()}
    onSubmit={submit}
    initialValues={values}
    rebaseKey={rebaseKey}
  />
)

const submit = vi.fn()
const textBox = (name: string): HTMLInputElement => screen.getByRole('textbox', { name })
const spin = (name: string): HTMLInputElement => screen.getByRole('spinbutton', { name })
const save = async (): Promise<unknown> => {
  await userEvent.click(screen.getByRole('button', { name: /^save$/i }))
  return submit.mock.lastCall![0]
}

describe('EventFormDialog rebaseKey', () => {
  beforeEach(() => submit.mockReset())

  it('takes each changed field, and counts it as the row’s own', async () => {
    const { rerender } = render(form(FIRST))
    rerender(form(NEXT, 'later'))

    expect(textBox('Location').value).toBe('Track')
    expect(textBox('Description').value).toBe('Hard')
    expect(spin('Start time hour').value).toBe('09')
    expect(spin('End time hour').value).toBe('11')
    expect(await save()).toMatchObject({
      startAt: at(9, 10),
      endAt: at(11, 10),
      recurrence: { freq: 'weekly', weekdays: [1, 3], until: '2027-04-01' },
      weeklyTarget: 5,
      remindMinutesBefore: 10,
    })
    // The list is the row's, not an edit of the person's.
    expect(submit.mock.lastCall![0]).not.toHaveProperty('details')
  })

  it('goes back to the rule’s target when the row has none of its own', async () => {
    const { rerender } = render(form({ ...FIRST, weeklyTarget: 5 }))
    rerender(form({ ...FIRST, weeklyTarget: null }, 'later'))

    expect(await save()).toMatchObject({ weeklyTarget: 1 })
  })

  it('leaves text that differs by outer spaces alone', async () => {
    const { rerender } = render(form(FIRST))
    await userEvent.type(textBox('Location'), ' ')
    rerender(form({ ...FIRST, title: 'Run', location: 'Park' }, 'later'))

    expect(textBox('Location').value).toBe('Park ')
  })

  const fixedSwitch = (): HTMLElement => screen.getByRole('switch', { name: FIXED_SWITCH_LABEL })
  const startHour = async (hour: string): Promise<void> => {
    await userEvent.clear(spin('Start time hour'))
    await userEvent.type(spin('Start time hour'), `${hour}{Enter}`)
    await userEvent.tab()
  }

  it('measures the next start move from the row once it replaced a carried end', async () => {
    const one: Partial<EventFormValues> = { title: 'Call', startAt: at(9), endAt: at(10) }
    const { rerender } = render(form(one))
    await startHour('11')
    expect(spin('End time hour').value).toBe('12')
    rerender(form({ ...one, startAt: at(6), endAt: at(12) }, 'later'))
    await startHour('13')

    expect(spin('End time hour').value).toBe('19')
  })

  it('carries the end again once the row replaced a typed one', async () => {
    const one: Partial<EventFormValues> = { title: 'Call', startAt: at(9), endAt: at(10) }
    const { rerender } = render(form(one))
    await userEvent.clear(spin('End time hour'))
    await userEvent.type(spin('End time hour'), '11{Enter}')
    await userEvent.tab()
    rerender(form({ ...one, endAt: at(12) }, 'later'))
    await startHour('13')

    expect(spin('End time hour').value).toBe('16')
  })

  it('keeps a typed end as the person’s while the row keeps it', async () => {
    const one: Partial<EventFormValues> = { title: 'Call', startAt: at(9), endAt: at(10) }
    const { rerender } = render(form(one))
    await userEvent.clear(spin('End time hour'))
    await userEvent.type(spin('End time hour'), '18{Enter}')
    await userEvent.tab()
    rerender(form({ ...one, startAt: at(8), endAt: at(18) }, 'later'))
    await startHour('13')

    expect(spin('End time hour').value).toBe('18')
  })

  it('stops following Repeat once the row says whether it is tracked', async () => {
    const one: Partial<EventFormValues> = { title: 'Call', startAt: at(9), endAt: at(10) }
    const { rerender } = render(form(one))
    rerender(form({ ...one, tracked: false }, 'later'))
    await userEvent.click(screen.getByRole('switch', { name: 'All day' }))

    await userEvent.click(screen.getByRole('combobox', { name: /repeat/i }))
    await userEvent.click(screen.getByRole('option', { name: /daily/i }))

    expect(screen.getByRole('switch', { name: /track/i })).not.toBeChecked()
  })

  it('drops the restored-time hint once the row replaces that time', async () => {
    const fixed: Partial<EventFormValues> = {
      title: 'Call',
      startAt: at(9),
      endAt: at(10),
      fixed: true,
    }
    const { rerender } = render(form(fixed))
    await userEvent.click(fixedSwitch())
    await startHour('11')
    await userEvent.click(fixedSwitch())
    const hint = screen.getByText(/restored/i).textContent
    rerender(form({ ...fixed, startAt: at(14), endAt: at(15) }, 'later'))

    expect(screen.queryByText(hint!)).not.toBeInTheDocument()
  })
})

// A time field holding digits not yet committed, when a new row lands with the
// same value for it.
describe('EventFormDialog rebaseKey, half-typed time over an unchanged value', () => {
  beforeEach(() => submit.mockReset())

  const row: Partial<EventFormValues> = {
    ...FIRST,
    startAt: '2026-12-09T13:00:00.000Z',
    endAt: '2026-12-09T14:00:00.000Z',
    dayVariants: [{ weekday: 3, startMinutes: 600 }],
    slots: [{ slot: 1, startMinutes: 900, durationMin: 60 }],
  }
  const forms = [
    { kind: 'series', editsSeries: true, use24h: true },
    { kind: 'series', editsSeries: true, use24h: false },
    { kind: 'one-off', editsSeries: false, use24h: true },
    { kind: 'one-off', editsSeries: false, use24h: false },
  ] as const
  const ruleFields = ['Start time hour', 'Start time minute', 'End time hour', 'End time minute']

  const view = (
    shape: (typeof forms)[number],
    values: Partial<EventFormValues>,
    rebaseKey?: string,
  ): React.JSX.Element => (
    <EventFormDialog
      open
      mode="edit"
      editsSeries={shape.editsSeries}
      use24h={shape.use24h}
      onOpenChange={vi.fn()}
      onSubmit={submit}
      initialValues={shape.editsSeries ? values : { ...values, recurrence: undefined }}
      rebaseKey={rebaseKey}
    />
  )

  /** One digit in `field`, which keeps the focus. */
  async function typeDigit(field: string, digit: string): Promise<void> {
    await userEvent.clear(spin(field))
    await userEvent.keyboard(digit)
    expect(spin(field).value).toBe(digit)
  }

  async function halfType(shape: (typeof forms)[number], field: string): Promise<void> {
    const { rerender } = render(view(shape, row))
    const shown = spin(field).value
    await typeDigit(field, '5')
    rerender(view(shape, { ...row, title: 'Walk' }, 'later'))

    expect(spin(field).value).toBe(shown)
    expect(textBox('Title')).toHaveFocus()
  }

  it.each(forms.flatMap((shape) => ruleFields.map((field) => ({ ...shape, field }))))(
    'shows and saves the row’s $field ($kind, 24h: $use24h)',
    async ({ field, ...shape }) => {
      await halfType(shape, field)

      expect(await save()).toMatchObject({ startAt: row.startAt, endAt: row.endAt })
    },
  )

  it.each(
    forms
      .filter((shape) => shape.editsSeries)
      .flatMap((shape) =>
        ['Wednesday start', 'Time 2 start'].flatMap((name) =>
          ['hour', 'minute'].map((part) => ({ ...shape, field: `${name} ${part}` })),
        ),
      ),
  )('shows and saves the row’s $field (24h: $use24h)', async ({ field, ...shape }) => {
    await halfType(shape, field)

    // Neither list is sent: nothing of it was edited.
    const saved = await save()
    expect(saved).not.toHaveProperty('dayVariants')
    expect(saved).not.toHaveProperty('slots')
  })

  it('does not count dropped digits as a typed end', async () => {
    const { rerender } = render(view(forms[2], row))
    await typeDigit('End time hour', '2')
    rerender(view(forms[2], { ...row, title: 'Walk' }, 'later'))
    await userEvent.clear(spin('Start time hour'))
    await userEvent.type(spin('Start time hour'), '16{Enter}')
    await userEvent.tab()

    expect(spin('End time hour').value).toBe('17')
    expect(await save()).toMatchObject({
      startAt: '2026-12-09T16:00:00.000Z',
      endAt: '2026-12-09T17:00:00.000Z',
    })
  })

  it.each(['Start time hour', 'End time hour'])(
    'still counts a committed typed end with %s focused at the update',
    async (field) => {
      const { rerender } = render(view(forms[2], row))
      await userEvent.clear(spin('End time hour'))
      await userEvent.type(spin('End time hour'), '18{Enter}')
      await userEvent.tab()
      await typeDigit(field, '1')
      rerender(view(forms[2], { ...row, endAt: '2026-12-09T18:00:00.000Z' }, 'later'))
      await userEvent.clear(spin('Start time hour'))
      await userEvent.type(spin('Start time hour'), '15{Enter}')
      await userEvent.tab()

      expect(spin('End time hour').value).toBe('18')
    },
  )
})

describe('EventFormDialog rebaseKey, focus on a control that keeps it', () => {
  beforeEach(() => submit.mockReset())

  const row: Partial<EventFormValues> = {
    ...FIRST,
    startAt: '2026-12-09T13:00:00.000Z',
    endAt: '2026-12-09T14:00:00.000Z',
    dayVariants: [{ weekday: 3, startMinutes: 780 }],
    slots: [{ slot: 1, startMinutes: 900, durationMin: 60 }],
  }
  const later: Partial<EventFormValues> = {
    ...row,
    startAt: '2026-12-09T16:00:00.000Z',
    endAt: '2026-12-09T17:00:00.000Z',
    dayVariants: [{ weekday: 3, startMinutes: 960 }],
    slots: [{ slot: 1, startMinutes: 1080, durationMin: 60 }],
  }

  const view = (
    editsSeries: boolean,
    values: Partial<EventFormValues>,
    rebaseKey?: string,
  ): React.JSX.Element => (
    <EventFormDialog
      open
      mode="edit"
      editsSeries={editsSeries}
      onOpenChange={vi.fn()}
      onSubmit={submit}
      initialValues={editsSeries ? values : { ...values, recurrence: undefined }}
      rebaseKey={rebaseKey}
    />
  )

  // Each field with the hour it shows once `later` is taken (12h, PM).
  const fields = [
    { kind: 'one-off', editsSeries: false, field: 'Start time', hour: 4 },
    { kind: 'one-off', editsSeries: false, field: 'End time', hour: 5 },
    { kind: 'series', editsSeries: true, field: 'Start time', hour: 4 },
    { kind: 'series', editsSeries: true, field: 'End time', hour: 5 },
    { kind: 'per-day', editsSeries: true, field: 'Wednesday start', hour: 4 },
    { kind: 'extra time', editsSeries: true, field: 'Time 2 start', hour: 6 },
  ] as const

  const input = (field: string): HTMLElement => spin(`${field} hour`)

  it.each(
    fields.flatMap((shape) =>
      [
        { control: 'Decrement hour', step: -1 },
        { control: 'Increment hour', step: 1 },
      ].map((button) => ({ ...shape, ...button })),
    ),
  )(
    'keeps focus on $control of $field and steps from the new time ($kind)',
    async ({ editsSeries, field, hour, control, step }) => {
      const { rerender } = render(view(editsSeries, row))
      const button = within(input(field).parentElement!).getByRole('button', { name: control })
      button.focus()
      rerender(view(editsSeries, later, 'later'))

      expect(button).toHaveFocus()
      await userEvent.keyboard('{Enter}')
      expect(input(field)).toHaveValue(String(hour + step))
    },
  )

  it.each(fields)(
    'keeps focus on AM of $field and sets it on the new time ($kind)',
    async ({ editsSeries, field, hour }) => {
      const { rerender } = render(view(editsSeries, row))
      const am = within(input(field).parentElement!.parentElement!).getByRole('button', {
        name: 'AM',
      })
      am.focus()
      rerender(view(editsSeries, later, 'later'))

      expect(am).toHaveFocus()
      await userEvent.keyboard('{Enter}')
      expect(am).toHaveAttribute('aria-pressed', 'true')
      expect(input(field)).toHaveValue(String(hour))
    },
  )

  const dateButton = (): HTMLElement => screen.getByRole('button', { name: /December 9, 2026/ })

  it.each([false, true])(
    'keeps focus on the date field, which opens with Enter (series: %s)',
    async (editsSeries) => {
      const { rerender } = render(view(editsSeries, row))
      const date = dateButton()
      date.focus()
      rerender(view(editsSeries, later, 'later'))

      expect(date).toHaveFocus()
      await userEvent.keyboard('{Enter}')
      expect(date).toHaveAttribute('aria-expanded', 'true')
    },
  )

  it.each([false, true])(
    'keeps the open date picker and the focus in it (series: %s)',
    async (editsSeries) => {
      const { rerender } = render(view(editsSeries, row))
      const date = dateButton()
      await userEvent.click(date)
      const day = screen.getByRole('button', { name: /December 9th, 2026/ })
      day.focus()
      rerender(view(editsSeries, later, 'later'))

      expect(day).toHaveFocus()
      await userEvent.keyboard('{ArrowRight}{Enter}')
      expect(screen.getByRole('button', { name: /December 10, 2026/ })).toBe(date)
    },
  )
})
