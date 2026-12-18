import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'

// cybond-specs#46: the Events page's series edit lists the days of the rule that
// have their own title, start or length under "Per day", and saves an edit to
// them as the series' `dayVariants`. An untouched save leaves the stored list.

beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

const MON = 1
const WED = 3
const FRI = 5
const MONDAY_START = 7 * 60 + 15

const TIMED = {
  title: 'Run',
  startAt: '2025-06-16T09:00:00.000Z',
  endAt: '2025-06-16T10:00:00.000Z',
}

// Friday is no longer a rule day: a stored variant there is not listed or sent.
const VARIANTS: readonly DayVariant[] = [
  { weekday: MON, title: 'Legs', startMinutes: MONDAY_START, durationMin: 45 },
  { weekday: WED, title: 'Easy' },
  { weekday: FRI, title: 'Long' },
]

function seriesProps(overrides: Partial<EventFormDialogProps> = {}): EventFormDialogProps {
  return {
    open: true,
    onOpenChange: vi.fn(),
    onSubmit: vi.fn(),
    mode: 'edit',
    use24h: true,
    initialValues: {
      ...TIMED,
      recurrence: { freq: 'weekly', weekdays: [MON, WED] },
      dayVariants: VARIANTS,
    },
    ...overrides,
  }
}

function submitted(onSubmit: EventFormDialogProps['onSubmit']): EventFormValues {
  const calls = vi.mocked(onSubmit).mock.calls
  expect(calls).toHaveLength(1)
  return calls[0]![0]
}

async function save(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: /save/i }))
}

describe('EventFormDialog: "Per day" (cybond-specs#46)', () => {
  it("lists the rule's days that have their own fields, with the series' as fallback", () => {
    render(<EventFormDialog {...seriesProps()} />)
    const section = screen.getByRole('region', { name: 'Per day' })
    const days = within(section)
      .getAllByRole('group')
      .map((g) => g.getAttribute('data-weekday'))
      .filter((w) => w !== null)
    expect(days).toEqual([String(MON), String(WED)])
    const wednesday = within(section).getByRole('group', { name: 'Wednesday' })
    expect(within(wednesday).getByRole('spinbutton', { name: 'Wednesday length' })).toHaveAttribute(
      'placeholder',
      '60',
    )
  })

  // #888: a day with nothing of its own can be given a variant.
  it('offers a series without per-day fields its rule days to add', () => {
    const props = seriesProps()
    render(
      <EventFormDialog {...props} initialValues={{ ...props.initialValues, dayVariants: [] }} />,
    )
    const section = screen.getByRole('region', { name: 'Per day' })
    const add = within(section).getByRole('group', { name: 'Add a day' })
    expect(
      within(add)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Monday', 'Wednesday'])
  })

  it('saves a day added with its own title', async () => {
    const user = userEvent.setup()
    const props = seriesProps()
    render(
      <EventFormDialog {...props} initialValues={{ ...props.initialValues, dayVariants: [] }} />,
    )
    await user.click(screen.getByRole('button', { name: 'Add Wednesday' }))
    await user.type(screen.getByRole('textbox', { name: 'Wednesday title' }), 'Easy')
    await save(user)
    expect(submitted(props.onSubmit).dayVariants).toEqual([{ weekday: WED, title: 'Easy' }])
  })

  it('adds a day beside the stored ones, the list in weekday order', async () => {
    const user = userEvent.setup()
    const props = seriesProps()
    render(
      <EventFormDialog
        {...props}
        initialValues={{
          ...props.initialValues,
          recurrence: { freq: 'weekly', weekdays: [0, MON, WED] },
        }}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Add Sunday' }))
    await user.type(screen.getByRole('textbox', { name: 'Sunday title' }), 'Rest')
    await save(user)
    expect(submitted(props.onSubmit).dayVariants).toEqual([
      { weekday: 0, title: 'Rest' },
      VARIANTS[0],
      VARIANTS[1],
    ])
  })

  it('is not shown for a monthly series', () => {
    const props = seriesProps()
    render(
      <EventFormDialog
        {...props}
        initialValues={{ ...props.initialValues, recurrence: { freq: 'monthly', dayOfMonth: 16 } }}
      />,
    )
    expect(screen.queryByRole('region', { name: 'Per day' })).toBeNull()
  })

  it("saves a day's cleared start without it", async () => {
    const user = userEvent.setup()
    const props = seriesProps()
    render(<EventFormDialog {...props} />)
    await user.click(screen.getByRole('button', { name: 'Clear Monday start' }))
    await save(user)
    expect(submitted(props.onSubmit).dayVariants).toEqual([
      { weekday: MON, title: 'Legs', durationMin: 45 },
      VARIANTS[1],
    ])
  })

  // #888: a typed 0 or fraction blocks Save, with the field's own message.
  it.each([
    ['0', '0'],
    ['a fraction', '1.5'],
  ])('blocks Save on a typed length of %s', async (_, typed) => {
    const user = userEvent.setup()
    const props = seriesProps()
    render(<EventFormDialog {...props} />)
    const length = screen.getByRole('spinbutton', { name: 'Monday length' })
    await user.clear(length)
    await user.type(length, typed)
    expect(length).toHaveAttribute('aria-invalid', 'true')
    expect(length).toHaveAccessibleDescription(/whole number of minutes/)
    const saveButton = screen.getByRole('button', { name: /save/i })
    expect(saveButton).toBeDisabled()
    expect(saveButton).toHaveAccessibleDescription("Fix a day's length to save.")
    await user.click(saveButton)
    expect(props.onSubmit).not.toHaveBeenCalled()
  })

  it("does not block Save on a stored length an all-day series doesn't show", () => {
    const props = seriesProps()
    render(
      <EventFormDialog
        {...props}
        initialValues={{
          ...props.initialValues,
          allDay: true,
          dayVariants: [{ weekday: MON, title: 'Legs', durationMin: 0 }],
        }}
      />,
    )
    expect(screen.getByRole('button', { name: /save/i })).toBeEnabled()
  })

  it("is not shown where the dialog hides the series' rule", () => {
    render(<EventFormDialog {...seriesProps({ showRecurrence: false })} />)
    expect(screen.queryByRole('region', { name: 'Per day' })).toBeNull()
  })

  it('leaves the stored list alone on an untouched save', async () => {
    const user = userEvent.setup()
    const props = seriesProps()
    render(<EventFormDialog {...props} />)
    await save(user)
    expect(submitted(props.onSubmit)).not.toHaveProperty('dayVariants')
  })

  it("saves an edited day as the rule's full list", async () => {
    const user = userEvent.setup()
    const props = seriesProps()
    render(<EventFormDialog {...props} />)
    await user.type(screen.getByRole('textbox', { name: 'Wednesday title' }), ' jog')
    await save(user)
    expect(submitted(props.onSubmit).dayVariants).toEqual([
      VARIANTS[0],
      { weekday: WED, title: 'Easy jog' },
    ])
  })

  it("keeps a day's fields while it is off the rule, for when it is back on", async () => {
    const user = userEvent.setup()
    const props = seriesProps()
    render(<EventFormDialog {...props} />)
    const wednesdayToggle = screen.getByRole('button', { name: 'Wednesday' })
    await user.click(wednesdayToggle)
    expect(screen.queryByRole('group', { name: 'Wednesday' })).toBeNull()
    await user.type(screen.getByRole('textbox', { name: 'Monday title' }), 's')
    await user.click(wednesdayToggle)
    await save(user)
    expect(submitted(props.onSubmit).dayVariants).toEqual([
      { ...VARIANTS[0], title: 'Legss' },
      VARIANTS[1],
    ])
  })

  it('drops a day left with nothing of its own', async () => {
    const user = userEvent.setup()
    const props = seriesProps()
    render(<EventFormDialog {...props} />)
    await user.clear(screen.getByRole('textbox', { name: 'Wednesday title' }))
    await save(user)
    expect(submitted(props.onSubmit).dayVariants).toEqual([VARIANTS[0]])
  })

  it("makes the days' times read-only while Fixed is on, and puts them back when it returns", async () => {
    const user = userEvent.setup()
    const props = seriesProps()
    render(<EventFormDialog {...props} initialValues={{ ...props.initialValues, fixed: true }} />)
    const hour = (): HTMLElement => screen.getByRole('spinbutton', { name: 'Monday start hour' })
    expect(hour()).toBeDisabled()
    expect(hour()).toHaveAccessibleDescription(/fixed/i)

    const fixedSwitch = screen.getByRole('switch', { name: FIXED_SWITCH_LABEL })
    await user.click(fixedSwitch)
    expect(hour()).toBeEnabled()
    await user.clear(hour())
    await user.type(hour(), '09{Enter}')
    await user.type(screen.getByRole('textbox', { name: 'Monday title' }), 's')
    expect(hour()).toHaveValue('09')

    await user.click(fixedSwitch)
    expect(hour()).toHaveValue('07')
    await save(user)
    expect(submitted(props.onSubmit).dayVariants).toEqual([
      { ...VARIANTS[0], title: 'Legss' },
      VARIANTS[1],
    ])
  })

  it('has no violations in either theme', async () => {
    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    render(<EventFormDialog {...seriesProps()} />)
    for (const theme of ['dark', 'light'] as const) {
      document.documentElement.className = theme
      expect(await axe(document.body, options)).toHaveNoViolations()
    }
  })
})
