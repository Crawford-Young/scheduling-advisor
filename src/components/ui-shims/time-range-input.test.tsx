import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { formatTimeOfDay, TimeRangeInput } from './time-range-input'

const BASE = {
  id: 'day-hours',
  label: 'Day',
  startLabel: 'Wake',
  endLabel: 'Sleep',
  start: '09:00',
  end: '17:00',
  use24h: false,
} as const

describe('formatTimeOfDay', () => {
  it('writes a 12-hour time with no leading zero and AM/PM', () => {
    expect(formatTimeOfDay('09:05', false)).toBe('9:05 AM')
    expect(formatTimeOfDay('17:00', false)).toBe('5:00 PM')
  })

  it('writes midnight and noon as 12', () => {
    expect(formatTimeOfDay('00:30', false)).toBe('12:30 AM')
    expect(formatTimeOfDay('12:00', false)).toBe('12:00 PM')
    expect(formatTimeOfDay('24:00', false)).toBe('12:00 AM')
  })

  it('writes a 24-hour time as HH:MM', () => {
    expect(formatTimeOfDay('07:00', true)).toBe('07:00')
    expect(formatTimeOfDay('22:30', true)).toBe('22:30')
  })
})

describe('TimeRangeInput', () => {
  function renderRange(props: Partial<React.ComponentProps<typeof TimeRangeInput>> = {}) {
    const onStartChange = vi.fn()
    const onEndChange = vi.fn()
    render(
      <TimeRangeInput
        {...BASE}
        onStartChange={onStartChange}
        onEndChange={onEndChange}
        {...props}
      />,
    )
    return { onStartChange, onEndChange }
  }

  it('shows the range on a button named by its label and the range', () => {
    renderRange()
    const trigger = screen.getByRole('button', { name: 'Day, 9:00 AM – 5:00 PM' })
    expect(trigger).toHaveTextContent('9:00 AM – 5:00 PM')
    expect(trigger).toHaveAttribute('id', 'day-hours')
  })

  it('shows the range in 24-hour time when asked', () => {
    renderRange({ use24h: true, start: '07:00', end: '22:30' })
    expect(screen.getByRole('button', { name: 'Day, 07:00 – 22:30' })).toBeInTheDocument()
  })

  it('keeps the editors closed until the button is pressed', () => {
    renderRange()
    expect(screen.queryByLabelText('Wake hour')).not.toBeInTheDocument()
  })

  it('opens two labelled time editors seeded from the range', async () => {
    const user = userEvent.setup()
    renderRange()
    await user.click(screen.getByRole('button', { name: /^Day,/ }))
    expect(screen.getByRole('dialog', { name: 'Day' })).toBeInTheDocument()
    expect(screen.getByText('Wake')).toBeInTheDocument()
    expect(screen.getByText('Sleep')).toBeInTheDocument()
    expect(screen.getByLabelText('Wake hour')).toHaveValue('9')
    expect(screen.getByLabelText('Sleep hour')).toHaveValue('5')
  })

  it('reports an edited start and end', async () => {
    const user = userEvent.setup()
    const { onStartChange, onEndChange } = renderRange({ use24h: true })
    await user.click(screen.getByRole('button', { name: /^Day,/ }))
    const wakeHour = screen.getByLabelText('Wake hour')
    await user.clear(wakeHour)
    await user.type(wakeHour, '6{Enter}')
    expect(onStartChange).toHaveBeenLastCalledWith('06:00')
    const sleepHour = screen.getByLabelText('Sleep hour')
    await user.clear(sleepHour)
    await user.type(sleepHour, '22{Enter}')
    expect(onEndChange).toHaveBeenLastCalledWith('22:00')
  })

  it('has no axe violations, open or closed', async () => {
    const user = userEvent.setup()
    renderRange()
    expect(await axe(document.body)).toHaveNoViolations()
    await user.click(screen.getByRole('button', { name: /^Day,/ }))
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
