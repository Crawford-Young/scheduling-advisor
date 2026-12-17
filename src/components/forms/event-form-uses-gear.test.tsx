import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'

// #758: a series or habit can be marked "Uses gear", which gives it a section in
// My gear on /me. The switch is offered on the series edit path only; a one-off
// event gets none, and the payload carries `usesGear` only when it changed.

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

const TIMED = {
  title: 'Leg day',
  startAt: '2025-06-15T09:00:00.000Z',
  endAt: '2025-06-15T10:00:00.000Z',
}
const HINT = 'Gives it its own section in My gear, on Me.'

function seriesProps(
  usesGear: boolean | undefined,
  overrides: Partial<EventFormDialogProps> = {},
): EventFormDialogProps {
  return {
    open: true,
    onOpenChange: vi.fn(),
    onSubmit: vi.fn(),
    mode: 'edit',
    showUsesGear: true,
    initialValues: {
      ...TIMED,
      recurrence: { freq: 'weekly', weekdays: [1, 3] },
      ...(usesGear !== undefined ? { usesGear } : {}),
    },
    ...overrides,
  }
}

function gearSwitch(): HTMLElement {
  return screen.getByRole('switch', { name: 'Uses gear' })
}

function submitted(onSubmit: EventFormDialogProps['onSubmit']): EventFormValues {
  const calls = vi.mocked(onSubmit).mock.calls
  expect(calls).toHaveLength(1)
  return calls[0]![0]
}

describe('EventFormDialog: "Uses gear" (#758)', () => {
  it('offers the switch on a series edit, seeded off, described by its hint', () => {
    render(<EventFormDialog {...seriesProps(false)} />)
    expect(gearSwitch()).not.toBeChecked()
    expect(gearSwitch()).toHaveAccessibleDescription(HINT)
  })

  it('seeds the switch on for a series already marked', () => {
    render(<EventFormDialog {...seriesProps(true)} />)
    expect(gearSwitch()).toBeChecked()
  })

  it('reads a seed without the flag as off', () => {
    render(<EventFormDialog {...seriesProps(undefined)} />)
    expect(gearSwitch()).not.toBeChecked()
  })

  it('is not offered where the caller does not ask for it', () => {
    render(<EventFormDialog {...seriesProps(false, { showUsesGear: undefined })} />)
    expect(screen.queryByRole('switch', { name: 'Uses gear' })).toBeNull()
  })

  it('is not offered for a one-off event', () => {
    render(
      <EventFormDialog {...seriesProps(false, { initialValues: { ...TIMED, usesGear: false } })} />,
    )
    expect(screen.queryByRole('switch', { name: 'Uses gear' })).toBeNull()
  })

  it('sends no usesGear when the switch was left alone', async () => {
    const user = userEvent.setup()
    const props = seriesProps(true)
    render(<EventFormDialog {...props} />)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(submitted(props.onSubmit)).not.toHaveProperty('usesGear')
  })

  it('sends usesGear true once switched on', async () => {
    const user = userEvent.setup()
    const props = seriesProps(false)
    render(<EventFormDialog {...props} />)
    await user.click(gearSwitch())
    expect(gearSwitch()).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(submitted(props.onSubmit)).toHaveProperty('usesGear', true)
  })

  it('sends usesGear false once switched off', async () => {
    const user = userEvent.setup()
    const props = seriesProps(true)
    render(<EventFormDialog {...props} />)
    await user.click(gearSwitch())
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(submitted(props.onSubmit)).toHaveProperty('usesGear', false)
  })

  it('sends nothing when switched on and back off', async () => {
    const user = userEvent.setup()
    const props = seriesProps(false)
    render(<EventFormDialog {...props} />)
    await user.click(gearSwitch())
    await user.click(gearSwitch())
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(submitted(props.onSubmit)).not.toHaveProperty('usesGear')
  })

  it('has no violations in either theme with the switch on', async () => {
    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    render(<EventFormDialog {...seriesProps(true)} />)
    for (const theme of ['dark', 'light'] as const) {
      document.documentElement.className = theme
      expect(await axe(document.body, options)).toHaveNoViolations()
    }
  })
})
