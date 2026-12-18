import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { PerDayFields, variantsOnRuleDays, withSeededTimes } from './per-day-fields'

// cybond-specs#46: the series edit dialog lists each weekday that has its own
// title, start or length, and edits them in place.

afterEach(cleanup)

const MON = 1
const WED = 3
const FRI = 5

// Monday: its own title and time; Wednesday: its own length only.
const VARIANTS: readonly DayVariant[] = [
  { weekday: MON, title: 'Legs', startMinutes: 7 * 60 + 15, durationMin: 45 },
  { weekday: WED, durationMin: 20, description: 'easy' },
]

interface Rendered {
  readonly onChange: ReturnType<typeof vi.fn<(next: readonly DayVariant[]) => void>>
  readonly container: HTMLElement
}

function renderFields(over: Partial<React.ComponentProps<typeof PerDayFields>> = {}): Rendered {
  const onChange = vi.fn<(next: readonly DayVariant[]) => void>()
  const { container } = render(
    <PerDayFields
      variants={VARIANTS}
      onChange={onChange}
      baseTitle="Run"
      baseStartMinutes={6 * 60}
      baseDurationMin={30}
      showTime
      timeDisabled={false}
      use24h
      {...over}
    />,
  )
  return { onChange, container }
}

function day(name: string): HTMLElement {
  return screen.getByRole('group', { name })
}

describe('PerDayFields', () => {
  it('lists each variant under a "Per day" heading, one group per weekday in order', () => {
    renderFields()
    const section = screen.getByRole('region', { name: 'Per day' })
    expect(within(section).getByRole('group', { name: 'Monday' })).toBeInTheDocument()
    expect(within(section).getByRole('group', { name: 'Wednesday' })).toBeInTheDocument()
    const order = within(section)
      .getAllByRole('group')
      .map((g) => g.getAttribute('data-weekday'))
      .filter((w) => w !== null)
    expect(order).toEqual([String(MON), String(WED)])
  })

  it("shows the day's own title, start and length, and the series' where it has none", () => {
    renderFields()
    const monday = day('Monday')
    expect(within(monday).getByRole('textbox', { name: 'Monday title' })).toHaveValue('Legs')
    expect(within(monday).getByRole('spinbutton', { name: 'Monday start hour' })).toHaveValue('07')
    expect(within(monday).getByRole('spinbutton', { name: 'Monday start minute' })).toHaveValue(
      '15',
    )
    expect(within(monday).getByRole('spinbutton', { name: 'Monday length' })).toHaveValue(45)

    const wednesday = day('Wednesday')
    const title = within(wednesday).getByRole('textbox', { name: 'Wednesday title' })
    expect(title).toHaveValue('')
    expect(title).toHaveAttribute('placeholder', 'Run')
    expect(within(wednesday).getByRole('spinbutton', { name: 'Wednesday start hour' })).toHaveValue(
      '06',
    )
    expect(within(wednesday).getByRole('spinbutton', { name: 'Wednesday length' })).toHaveValue(20)
  })

  it("leaves an unset length empty, the series' length as its placeholder", () => {
    renderFields({ variants: [{ weekday: FRI, title: 'Long run' }] })
    const length = screen.getByRole('spinbutton', { name: 'Friday length' })
    expect(length).toHaveValue(null)
    expect(length).toHaveAttribute('placeholder', '30')
  })

  it('writes a typed title to its day only, keeping its other fields', async () => {
    const user = userEvent.setup()
    const { onChange } = renderFields()
    await user.type(screen.getByRole('textbox', { name: 'Wednesday title' }), 'E')
    expect(onChange).toHaveBeenLastCalledWith([
      VARIANTS[0],
      { weekday: WED, durationMin: 20, description: 'easy', title: 'E' },
    ])
  })

  it("drops a cleared title, so the day takes the series' title again", async () => {
    const user = userEvent.setup()
    const { onChange } = renderFields({ variants: [{ weekday: MON, title: 'L' }] })
    await user.clear(screen.getByRole('textbox', { name: 'Monday title' }))
    expect(onChange).toHaveBeenLastCalledWith([{ weekday: MON }])
  })

  it('writes a typed start as minutes since midnight', async () => {
    const user = userEvent.setup()
    const { onChange } = renderFields()
    const hour = screen.getByRole('spinbutton', { name: 'Wednesday start hour' })
    await user.clear(hour)
    await user.type(hour, '08{Enter}')
    expect(onChange).toHaveBeenLastCalledWith([
      VARIANTS[0],
      { weekday: WED, durationMin: 20, description: 'easy', startMinutes: 8 * 60 },
    ])
  })

  it("drops a cleared length, so the day takes the series' length again", async () => {
    const user = userEvent.setup()
    const { onChange } = renderFields()
    const length = screen.getByRole('spinbutton', { name: 'Monday length' })
    await user.clear(length)
    expect(onChange).toHaveBeenLastCalledWith([
      { weekday: MON, title: 'Legs', startMinutes: 7 * 60 + 15 },
      VARIANTS[1],
    ])
  })

  it('writes a length typed into an unset one', async () => {
    const user = userEvent.setup()
    const { onChange } = renderFields({ variants: [{ weekday: MON, title: 'Legs' }] })
    await user.type(screen.getByRole('spinbutton', { name: 'Monday length' }), '6')
    expect(onChange).toHaveBeenLastCalledWith([{ weekday: MON, title: 'Legs', durationMin: 6 }])
  })

  it('makes the start and length read-only while the time is, titles still editable', () => {
    renderFields({ timeDisabled: true, timeDescribedBy: 'fixed-hint' })
    const monday = day('Monday')
    const hour = within(monday).getByRole('spinbutton', { name: 'Monday start hour' })
    expect(hour).toBeDisabled()
    expect(hour).toHaveAttribute('aria-describedby', 'fixed-hint')
    const length = within(monday).getByRole('spinbutton', { name: 'Monday length' })
    expect(length).toBeDisabled()
    expect(length).toHaveAttribute('aria-describedby', 'fixed-hint')
    expect(within(monday).getByRole('textbox', { name: 'Monday title' })).toBeEnabled()
  })

  it('shows titles only for an all-day series', () => {
    renderFields({ showTime: false })
    expect(screen.getByRole('textbox', { name: 'Monday title' })).toBeInTheDocument()
    expect(screen.queryByRole('spinbutton', { name: 'Monday start hour' })).not.toBeInTheDocument()
    expect(screen.queryByRole('spinbutton', { name: 'Monday length' })).not.toBeInTheDocument()
  })

  it('has no axe violations', async () => {
    const { container } = renderFields()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no axe violations while the time is read-only', async () => {
    const { container } = renderFields({ timeDisabled: true })
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('variantsOnRuleDays', () => {
  it('keeps every variant on a daily series', () => {
    expect(variantsOnRuleDays(VARIANTS, 'daily', [])).toEqual(VARIANTS)
  })

  it("keeps only a weekly series' picked days", () => {
    expect(variantsOnRuleDays(VARIANTS, 'weekly', [WED, FRI])).toEqual([VARIANTS[1]])
  })

  it('keeps none on a monthly, yearly or one-off rule', () => {
    expect(variantsOnRuleDays(VARIANTS, 'monthly', [MON])).toEqual([])
    expect(variantsOnRuleDays(VARIANTS, 'none', [MON])).toEqual([])
  })
})

describe('withSeededTimes', () => {
  it("puts each day's seeded start and length back, keeping the edited titles", () => {
    const edited: readonly DayVariant[] = [
      { weekday: MON, title: 'Hills', startMinutes: 9 * 60 },
      { weekday: WED, startMinutes: 10 * 60, durationMin: 50, description: 'easy' },
    ]
    expect(withSeededTimes(edited, VARIANTS)).toEqual([
      { weekday: MON, title: 'Hills', startMinutes: 7 * 60 + 15, durationMin: 45 },
      { weekday: WED, durationMin: 20, description: 'easy' },
    ])
  })
})
