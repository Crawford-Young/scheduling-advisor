import * as React from 'react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CalendarDatePicker, yearOptions } from './calendar-date-picker'

// Radix Select does not run in happy-dom: a native select named by the
// trigger's aria-label, its options the items.
vi.mock('@/lib/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ui')>()
  function SelectTrigger(props: {
    readonly 'aria-label'?: string
    readonly className?: string
  }): null {
    void props
    return null
  }
  function SelectContent({ children }: { readonly children: React.ReactNode }): React.ReactNode {
    return children
  }
  return {
    ...actual,
    Select: ({
      value,
      onValueChange,
      children,
    }: {
      readonly value: string
      readonly onValueChange: (value: string) => void
      readonly children: React.ReactNode
    }) => {
      const kids = React.Children.toArray(children) as React.ReactElement<{
        'aria-label'?: string
        className?: string
        children?: React.ReactNode
      }>[]
      const trigger = kids.find((c) => c.type === SelectTrigger)
      const content = kids.find((c) => c.type === SelectContent)
      return (
        <select
          aria-label={trigger?.props['aria-label']}
          className={trigger?.props.className}
          value={value}
          onChange={(event) => onValueChange(event.target.value)}
        >
          {content?.props.children}
        </select>
      )
    },
    SelectTrigger,
    SelectValue: () => null,
    SelectContent,
    SelectItem: ({
      value,
      children,
    }: {
      readonly value: string
      readonly children: React.ReactNode
    }) => <option value={value}>{children}</option>,
  }
})

const TODAY = new Date(2026, 11, 12, 9, 0, 0)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(TODAY)
})

afterEach(() => {
  vi.useRealTimers()
})

interface Options {
  readonly value?: Date
  readonly onValueChange?: (day: Date) => void
  readonly highlightRange?: { readonly start: Date; readonly end: Date }
  readonly markedDates?: readonly Date[]
}

function renderPicker(options: Options = {}): void {
  render(
    <CalendarDatePicker
      value={options.value ?? new Date(2026, 11, 9)}
      onValueChange={options.onValueChange ?? vi.fn()}
      highlightRange={options.highlightRange}
      markedDates={options.markedDates}
    />,
  )
}

function monthSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: 'Month' })
}

function yearSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: 'Year' })
}

describe('yearOptions', () => {
  it('spans ten years either side of today', () => {
    const years = yearOptions(2026, 2026)
    expect(years[0]).toBe(2016)
    expect(years.at(-1)).toBe(2036)
    expect(years).toHaveLength(21)
  })

  it('adds a far shown year as ONE extra option, so the list stays bounded', () => {
    expect(yearOptions(2026, 9999)).toHaveLength(22)
    expect(yearOptions(2026, 9999).at(-1)).toBe(9999)
    expect(yearOptions(2026, 9999).at(-2)).toBe(2036)
    expect(yearOptions(2026, 1)).toHaveLength(22)
    expect(yearOptions(2026, 1)[0]).toBe(1)
    expect(yearOptions(2026, 1)[1]).toBe(2016)
  })

  it('always includes a year outside that window, in order', () => {
    expect(yearOptions(2026, 2050).at(-1)).toBe(2050)
    expect(yearOptions(2026, 2001)[0]).toBe(2001)
    expect(yearOptions(2026, 2001)).toContain(2026)
  })
})

describe('CalendarDatePicker', () => {
  it('shows the value month and year in two labelled selects', () => {
    renderPicker({ value: new Date(2027, 2, 4) })
    expect(monthSelect()).toHaveValue('2')
    expect(yearSelect()).toHaveValue('2027')
    expect(within(monthSelect()).getAllByRole('option')).toHaveLength(12)
    expect(within(monthSelect()).getByRole('option', { name: 'March' })).toBeInTheDocument()
  })

  it('offers a year far from today when the shown date is there', () => {
    renderPicker({ value: new Date(2050, 0, 4) })
    expect(yearSelect()).toHaveValue('2050')
  })

  it('jumps to a month from the select without picking a day', async () => {
    const onValueChange = vi.fn()
    const user = userEvent.setup()
    renderPicker({ onValueChange })
    await user.selectOptions(monthSelect(), 'May')
    expect(screen.getByRole('button', { name: /May 31, 2026/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /December 24, 2026/ })).not.toBeInTheDocument()
    expect(onValueChange).not.toHaveBeenCalled()
  })

  it('jumps to a year from the select', async () => {
    const user = userEvent.setup()
    renderPicker()
    await user.selectOptions(yearSelect(), '2031')
    expect(screen.getByRole('button', { name: 'Thursday, December 25, 2031' })).toBeInTheDocument()
    expect(monthSelect()).toHaveValue('11')
  })

  it('keeps the arrows stepping a month, across a year end, and the selects follow', async () => {
    const user = userEvent.setup()
    renderPicker()
    await user.click(screen.getByRole('button', { name: 'Next month' }))
    expect(monthSelect()).toHaveValue('0')
    expect(yearSelect()).toHaveValue('2027')
    await user.click(screen.getByRole('button', { name: 'Previous month' }))
    await user.click(screen.getByRole('button', { name: 'Previous month' }))
    expect(monthSelect()).toHaveValue('10')
    expect(yearSelect()).toHaveValue('2026')
  })

  it('reports the day picked after a select jump', async () => {
    const onValueChange = vi.fn()
    const user = userEvent.setup()
    renderPicker({ onValueChange })
    await user.selectOptions(monthSelect(), 'February')
    await user.click(screen.getByRole('button', { name: 'Sunday, February 15, 2026' }))
    expect(onValueChange).toHaveBeenCalledTimes(1)
    expect(onValueChange.mock.calls[0]![0]).toEqual(new Date(2026, 1, 15))
  })

  it('follows a new value into its month', () => {
    const { rerender } = render(
      <CalendarDatePicker value={new Date(2026, 11, 9)} onValueChange={vi.fn()} />,
    )
    rerender(<CalendarDatePicker value={new Date(2027, 4, 9)} onValueChange={vi.fn()} />)
    expect(monthSelect()).toHaveValue('4')
    expect(yearSelect()).toHaveValue('2027')
  })

  it('marks the selected day, today, the range and event days like the library MiniMonth', () => {
    renderPicker({
      highlightRange: { start: new Date(2026, 11, 8), end: new Date(2026, 11, 10) },
      markedDates: [new Date(2026, 11, 20, 14)],
    })
    const day = (name: RegExp): HTMLElement => screen.getByRole('button', { name })
    expect(day(/December 9, 2026/)).toHaveAttribute('aria-pressed', 'true')
    expect(day(/December 9, 2026/)).toHaveAttribute('data-in-range', 'true')
    expect(day(/December 11, 2026/)).not.toHaveAttribute('data-in-range')
    expect(day(/December 12, 2026/)).toHaveAttribute('aria-current', 'date')
    expect(day(/December 20, 2026/)).toHaveAttribute('data-marked', 'true')
    expect(day(/December 21, 2026/)).not.toHaveAttribute('data-marked')
    expect(day(/December 9, 2026/)).toHaveAttribute('data-date', '2026-11-9')
  })

  it('moves focus between days with the arrow keys, across a month edge', async () => {
    const user = userEvent.setup()
    renderPicker({ value: new Date(2026, 11, 31) })
    const last = screen.getByRole('button', { name: /December 31, 2026/ })
    expect(last).toHaveAttribute('tabindex', '0')
    last.focus()
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('button', { name: /January 1, 2027/ })).toHaveFocus()
    expect(monthSelect()).toHaveValue('0')
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('button', { name: /January 8, 2027/ })).toHaveFocus()
    await user.keyboard('{ArrowLeft}{ArrowUp}')
    expect(screen.getByRole('button', { name: /December 31, 2026/ })).toHaveFocus()
    expect(monthSelect()).toHaveValue('11')
  })

  it('Home and End go to the start and end of the week row', async () => {
    const user = userEvent.setup()
    renderPicker()
    screen.getByRole('button', { name: /December 9, 2026/ }).focus()
    await user.keyboard('{Home}')
    expect(screen.getByRole('button', { name: /December 6, 2026/ })).toHaveFocus()
    await user.keyboard('{End}')
    expect(screen.getByRole('button', { name: /December 12, 2026/ })).toHaveFocus()
  })

  it('PageUp and PageDown move a month, keeping the day or clamping to month end', async () => {
    const user = userEvent.setup()
    renderPicker({ value: new Date(2026, 11, 31) })
    screen.getByRole('button', { name: /December 31, 2026/ }).focus()
    await user.keyboard('{PageDown}')
    expect(screen.getByRole('button', { name: /January 31, 2027/ })).toHaveFocus()
    expect(monthSelect()).toHaveValue('0')
    await user.keyboard('{PageDown}')
    expect(screen.getByRole('button', { name: /February 28, 2027/ })).toHaveFocus()
    await user.keyboard('{PageUp}{PageUp}')
    expect(screen.getByRole('button', { name: /December 28, 2026/ })).toHaveFocus()
    expect(monthSelect()).toHaveValue('11')
  })

  it('ignores other keys on a day', async () => {
    const user = userEvent.setup()
    renderPicker()
    screen.getByRole('button', { name: /December 9, 2026/ }).focus()
    await user.keyboard('a')
    expect(screen.getByRole('button', { name: /December 9, 2026/ })).toHaveFocus()
  })

  it('has 44px day, step and select controls', () => {
    renderPicker()
    expect(screen.getByRole('button', { name: /December 9, 2026/ })).toHaveClass('size-11')
    expect(screen.getByRole('button', { name: 'Next month' })).toHaveClass('size-11')
    expect(monthSelect()).toHaveClass('h-11')
    expect(yearSelect()).toHaveClass('h-11')
  })

  it('announces the shown month and year politely as it changes', async () => {
    const user = userEvent.setup()
    renderPicker()
    const live = screen.getByText('December 2026')
    expect(live).toHaveAttribute('aria-live', 'polite')
    await user.click(screen.getByRole('button', { name: 'Next month' }))
    expect(live).toHaveTextContent('January 2027')
    await user.selectOptions(monthSelect(), 'March')
    expect(live).toHaveTextContent('March 2027')
  })

  it('keeps focus visible in forced-colors mode: a transparent outline plus inset bands', () => {
    renderPicker()
    for (const control of [
      screen.getByRole('button', { name: 'Next month' }),
      screen.getByRole('button', { name: /December 9, 2026/ }),
    ]) {
      expect(control).toHaveClass(
        'focus-visible:outline-transparent',
        'focus-visible:-outline-offset-2',
      )
      expect(control.className).toContain('focus-visible:shadow-focus-bands')
      expect(control).not.toHaveClass('focus-visible:outline-none')
    }
  })

  it('has no axe violations', async () => {
    renderPicker()
    expect(await axe(document.body, { rules: { region: { enabled: false } } })).toHaveNoViolations()
  })
})
