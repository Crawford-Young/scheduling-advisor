import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormValues } from './event-form-dialog'

// Moving the start to the end or past it moves the end along, keeping the length,
// unless the person typed the end themselves.

const NEXT_DAY_HINT = 'Ends the next day'

beforeAll(() => {
  // Radix Select needs pointer capture and scrollIntoView, which happy-dom lacks.
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(cleanup)

/** A local wall-clock instant in June 2026. */
function local(day: number, hour: number, minute = 0): string {
  return new Date(2026, 5, day, hour, minute).toISOString()
}

function setup(
  startAt: string,
  endAt: string,
  mode: 'create' | 'edit' = 'create',
): { user: ReturnType<typeof userEvent.setup>; save: () => Promise<EventFormValues> } {
  const onSubmit = vi.fn()
  const user = userEvent.setup()
  render(
    <EventFormDialog
      open
      onOpenChange={vi.fn()}
      onSubmit={onSubmit}
      use24h
      mode={mode}
      showRecurrence={false}
      initialValues={{ title: 'Walk', startAt, endAt }}
    />,
  )
  const save = async (): Promise<EventFormValues> => {
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    return onSubmit.mock.calls[0]![0] as EventFormValues
  }
  return { user, save }
}

async function type(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  value: string,
): Promise<void> {
  const field = screen.getByRole('spinbutton', { name })
  await user.clear(field)
  await user.type(field, `${value}{Enter}`)
}

function end(): string {
  const read = (part: string): string =>
    screen.getByRole<HTMLInputElement>('spinbutton', { name: `End time ${part}` }).value
  return `${read('hour')}:${read('minute')}`
}

describe('moving the start of an event', () => {
  it.each(['create', 'edit'] as const)(
    'moves the end with a start past it, keeping the length (%s)',
    async (mode) => {
      const { user, save } = setup(local(15, 9), local(15, 10, 30), mode)
      await type(user, 'Start time hour', '14')
      expect(end()).toBe('15:30')
      expect(screen.queryByText(NEXT_DAY_HINT)).toBeNull()
      expect(await save()).toMatchObject({ startAt: local(15, 14), endAt: local(15, 15, 30) })
    },
  )

  it('moves the end with a start that reaches it', async () => {
    const { user } = setup(local(15, 9), local(15, 10))
    await type(user, 'Start time hour', '10')
    expect(end()).toBe('11:00')
  })

  it('leaves the end alone while the start stays before it', async () => {
    const { user } = setup(local(15, 9), local(15, 11))
    await type(user, 'Start time hour', '10')
    expect(end()).toBe('11:00')
  })

  it('keeps the length when the hour is typed before the minute', async () => {
    const { user } = setup(local(15, 9), local(15, 10))
    await type(user, 'Start time hour', '14')
    await type(user, 'Start time minute', '30')
    expect(end()).toBe('15:30')
  })

  it('puts the end back when the start goes back before it', async () => {
    const { user } = setup(local(15, 9), local(15, 10))
    await type(user, 'Start time hour', '14')
    await type(user, 'Start time hour', '09')
    expect(end()).toBe('10:00')
  })

  it('carries an end past midnight and says so', async () => {
    const { user, save } = setup(local(15, 20), local(15, 22))
    await type(user, 'Start time hour', '23')
    expect(end()).toBe('01:00')
    expect(screen.getByText(NEXT_DAY_HINT)).toBeInTheDocument()
    expect(await save()).toMatchObject({ startAt: local(15, 23), endAt: local(16, 1) })
    await type(user, 'Start time minute', '30')
    expect(end()).toBe('01:30')
  })

  it('keeps an end the person typed', async () => {
    const { user } = setup(local(15, 9), local(15, 10))
    await type(user, 'End time hour', '11')
    await type(user, 'Start time hour', '14')
    expect(end()).toBe('11:00')
    expect(screen.getByText(NEXT_DAY_HINT)).toBeInTheDocument()
  })

  it('still moves the end after its field was only passed through', async () => {
    const { user } = setup(local(15, 9), local(15, 10))
    await user.click(screen.getByRole('spinbutton', { name: 'End time hour' }))
    await user.tab()
    await type(user, 'Start time hour', '14')
    expect(end()).toBe('15:00')
  })

  it.each(['23', '01'])('leaves an overnight end alone for a start of %s', async (hour) => {
    const { user } = setup(local(15, 22), local(16, 2), 'edit')
    await type(user, 'Start time hour', hour)
    expect(end()).toBe('02:00')
  })
})
