import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import { SERIES_SLOTS_IMPORTED } from '@/lib/refusals'
import { SERIES_SLOT_CLASH_ERROR } from '@/lib/schemas/series'
import { MAX_SERIES_SLOTS, type SeriesSlot } from '@/lib/schemas/series-variants'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'

// cybond-specs#58: a weekly or daily series can run several times a day. The
// extra times are added, edited and removed under "Per day", in a new series
// and in a series edit, and are sent as `slots` only when they changed.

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
const NINE = 540
const SIX_PM = 1080

const EVENING: SeriesSlot = { slot: 2, startMinutes: SIX_PM, durationMin: 45, title: 'Stretch' }
const MONDAY_NIGHT: SeriesSlot = {
  slot: 4,
  startMinutes: 1200,
  durationMin: 20,
  weekdays: [MON],
}

// 09:00 for an hour, on Mondays and Wednesdays.
const SERIES: Partial<EventFormValues> = {
  title: 'Run',
  startAt: '2025-06-16T09:00:00.000Z',
  endAt: '2025-06-16T10:00:00.000Z',
  recurrence: { freq: 'weekly', weekdays: [MON, WED] },
}

function open(
  initial: Partial<EventFormValues> = {},
  props: Partial<EventFormDialogProps> = {},
): ReturnType<typeof vi.fn<(values: EventFormValues) => void>> {
  const onSubmit = vi.fn<(values: EventFormValues) => void>()
  render(
    <EventFormDialog
      open
      onOpenChange={vi.fn()}
      onSubmit={onSubmit}
      mode="edit"
      use24h
      initialValues={{ ...SERIES, ...initial }}
      {...props}
    />,
  )
  return onSubmit
}

const saveButton = (): HTMLElement => screen.getByRole('button', { name: /^(save|create)/i })
const addTime = (): HTMLElement => screen.getByRole('button', { name: 'Add a time' })
const time = (name: string): HTMLElement => screen.getByRole('group', { name })

describe('EventFormDialog: several times a day (cybond-specs#58)', () => {
  it.each(['create', 'edit'] as const)('adds a time to a series in %s mode', async (mode) => {
    const user = userEvent.setup()
    const onSubmit = open({}, { mode })
    await user.click(addTime())
    const second = time('Time 2')
    const length = within(second).getByRole('spinbutton', { name: 'Time 2 length' })
    expect(length).toHaveValue(60)
    await user.clear(length)
    await user.type(length, '45')
    await user.type(within(second).getByRole('textbox', { name: 'Time 2 title' }), 'Stretch')
    await user.click(saveButton())
    expect(onSubmit.mock.calls[0]![0].slots).toEqual([
      { slot: 1, startMinutes: NINE + 60, durationMin: 45, title: 'Stretch' },
    ])
  })

  it('starts each new time an hour after the latest, past midnight at the first free hour', async () => {
    const user = userEvent.setup()
    const onSubmit = open({ slots: [{ slot: 1, startMinutes: 1410, durationMin: 5 }] })
    await user.click(addTime())
    await user.click(addTime())
    await user.click(saveButton())
    expect(onSubmit.mock.calls[0]![0].slots!.map((s) => s.startMinutes)).toEqual([1410, 30, 90])
  })

  it('sends no times when none were added, or when the stored ones were left alone', async () => {
    const user = userEvent.setup()
    const created = open({}, { mode: 'create' })
    await user.click(saveButton())
    expect(created.mock.calls[0]![0]).not.toHaveProperty('slots')
    cleanup()
    const edited = open({ slots: [EVENING, MONDAY_NIGHT] })
    await user.click(saveButton())
    expect(edited.mock.calls[0]![0]).not.toHaveProperty('slots')
  })

  it('edits a stored time, clears its title, and says which days it runs on', async () => {
    const user = userEvent.setup()
    const onSubmit = open({ slots: [EVENING, MONDAY_NIGHT] })
    expect(time('Time 3 (Mon)')).toBeInTheDocument()
    await user.clear(screen.getByRole('textbox', { name: 'Time 2 title' }))
    const hour = screen.getByRole('spinbutton', { name: 'Time 3 start hour' })
    await user.clear(hour)
    await user.type(hour, '21{Tab}')
    await user.click(saveButton())
    expect(onSubmit.mock.calls[0]![0].slots).toEqual([
      { slot: 2, startMinutes: SIX_PM, durationMin: 45 },
      { ...MONDAY_NIGHT, startMinutes: 21 * 60 },
    ])
  })

  it('removes a time with its weekday fields, and gives a new one another number', async () => {
    const user = userEvent.setup()
    const onSubmit = open({
      slots: [EVENING],
      dayVariants: [
        { weekday: MON, title: 'Legs' },
        { weekday: MON, slot: 2, title: 'Long stretch' },
      ],
    })
    expect(time('Monday, time 2')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Remove time 2' }))
    expect(screen.queryByRole('group', { name: 'Monday, time 2' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Times a day' })).toHaveFocus()
    await user.click(addTime())
    await user.click(saveButton())
    const { slots, dayVariants } = onSubmit.mock.calls[0]![0]
    expect(slots).toEqual([{ slot: 3, startMinutes: NINE + 60, durationMin: 60 }])
    expect(dayVariants).toEqual([{ weekday: MON, title: 'Legs' }])
  })

  it('keeps the weekday fields of the times that stay when another is removed', async () => {
    const user = userEvent.setup()
    const kept = { weekday: MON, slot: 4, title: 'Short' }
    const onSubmit = open({
      slots: [EVENING, MONDAY_NIGHT],
      dayVariants: [{ weekday: MON, slot: 2, title: 'Long stretch' }, kept],
    })
    await user.click(screen.getByRole('button', { name: 'Remove time 2' }))
    await user.click(saveButton())
    const { slots, dayVariants } = onSubmit.mock.calls[0]![0]
    expect(slots).toEqual([MONDAY_NIGHT])
    expect(dayVariants).toEqual([kept])
  })

  it('edits one time of a weekday without touching the other', async () => {
    const user = userEvent.setup()
    const legs = { weekday: MON, title: 'Legs' }
    const onSubmit = open({
      slots: [EVENING],
      dayVariants: [legs, { weekday: MON, slot: 2, durationMin: 15 }],
    })
    const row = within(time('Monday, time 2'))
    const title = row.getByRole('textbox', { name: 'Monday, time 2 title' })
    expect(title).toHaveAttribute('placeholder', 'Stretch')
    await user.type(title, 'Yoga')
    await user.click(saveButton())
    expect(onSubmit.mock.calls[0]![0].dayVariants).toEqual([
      legs,
      { weekday: MON, slot: 2, durationMin: 15, title: 'Yoga' },
    ])
  })

  it('keeps a time’s own days while a weekday is off the rule and back', async () => {
    const user = userEvent.setup()
    const onSubmit = open({ slots: [MONDAY_NIGHT] })
    const monday = screen.getByRole('button', { name: 'Monday' })
    await user.click(monday)
    expect(screen.queryByRole('group', { name: /^Time 2/ })).not.toBeInTheDocument()
    await user.click(monday)
    expect(time('Time 2 (Mon)')).toBeInTheDocument()
    await user.click(saveButton())
    expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('slots')
  })

  it('blocks Save, and says why, while two times start together or a length is empty', async () => {
    const user = userEvent.setup()
    open({ slots: [{ ...EVENING, startMinutes: NINE }] })
    expect(saveButton()).toBeDisabled()
    expect(saveButton()).toHaveAccessibleDescription(SERIES_SLOT_CLASH_ERROR)
    cleanup()
    open({ slots: [EVENING] })
    const length = screen.getByRole('spinbutton', { name: 'Time 2 length' })
    await user.clear(length)
    expect(length).toBeInvalid()
    expect(length).toHaveAccessibleDescription(/whole number of minutes/)
    expect(saveButton()).toBeDisabled()
  })

  it('offers no time outside a weekly or daily series, on an all-day one, or past the most it holds', async () => {
    const none = (): void =>
      expect(screen.queryByRole('button', { name: 'Add a time' })).not.toBeInTheDocument()
    open({ recurrence: null }, { mode: 'create' })
    none()
    cleanup()
    open({ recurrence: { freq: 'monthly', dayOfMonth: 16 } })
    none()
    cleanup()
    open({ allDay: true, slots: [EVENING] })
    none()
    expect(saveButton()).toBeEnabled()
    cleanup()
    open({
      slots: Array.from({ length: MAX_SERIES_SLOTS }, (_, i) => ({
        slot: i + 1,
        startMinutes: i,
        durationMin: 1,
      })),
    })
    none()
  })

  it('moves focus to the new time when adding it takes the button away', async () => {
    const user = userEvent.setup()
    open({
      slots: Array.from({ length: MAX_SERIES_SLOTS - 1 }, (_, i) => ({
        slot: i + 1,
        startMinutes: i,
        durationMin: 1,
      })),
    })
    await user.click(addTime())
    expect(screen.queryByRole('button', { name: 'Add a time' })).not.toBeInTheDocument()
    const last = `Time ${MAX_SERIES_SLOTS + 1}`
    expect(screen.getByRole('textbox', { name: `${last} title` })).toHaveFocus()
  })

  it('leaves focus on the button while another time can still be added', async () => {
    const user = userEvent.setup()
    open()
    await user.click(addTime())
    expect(addTime()).toHaveFocus()
  })

  it('shows the focus ring on the heading a removal moves focus to', () => {
    open({ slots: [EVENING] })
    expect(screen.getByRole('heading', { name: 'Times a day' })).toHaveClass(
      'focus-visible:ring-2',
      'focus-visible:ring-ring',
    )
  })

  it('says why a series from Google Calendar takes no second time', () => {
    open({}, { imported: true })
    expect(screen.getByText(SERIES_SLOTS_IMPORTED)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add a time' })).not.toBeInTheDocument()
  })

  it('keeps the times read-only while the series is fixed, as stored once Fixed is back on', async () => {
    const user = userEvent.setup()
    open({ slots: [EVENING], fixed: true })
    expect(screen.getByRole('textbox', { name: 'Time 2 title' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Add a time' })).not.toBeInTheDocument()
    const fixed = screen.getByRole('switch', { name: FIXED_SWITCH_LABEL })
    await user.click(fixed)
    await user.click(screen.getByRole('button', { name: 'Remove time 2' }))
    await user.click(fixed)
    expect(time('Time 2')).toBeInTheDocument()
  })

  it.each(['light', 'dark'])('has no axe violations in the %s theme', async (theme) => {
    document.documentElement.className = theme
    open({ slots: [EVENING, MONDAY_NIGHT] })
    // Radix's focus guards, as in event-form-per-day.test.tsx.
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    expect(await axe(document.body, options)).toHaveNoViolations()
  })
})
