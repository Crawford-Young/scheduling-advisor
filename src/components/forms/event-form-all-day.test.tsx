import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventFormDialog, type EventFormValues } from './event-form-dialog'

// An all-day event over several days keeps its length when its date is moved.

beforeEach(() => {
  vi.stubEnv('TZ', 'America/New_York')
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

const local = (month: number, day: number, hours = 0, minutes = 0): string =>
  new Date(2026, month - 1, day, hours, minutes).toISOString()

interface Span {
  readonly startAt: string
  readonly endAt: string
}

// The date picker opens on the current month.
async function moveTo(
  month: number,
  stored: () => Span,
  dayName: RegExp,
): Promise<EventFormValues> {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, month - 1, 1, 12))
  const user = userEvent.setup()
  const onSubmit = vi.fn<(values: EventFormValues) => void>()
  render(
    <EventFormDialog
      open
      mode="edit"
      onOpenChange={vi.fn()}
      onSubmit={onSubmit}
      initialValues={{ title: 'Trip', allDay: true, ...stored() }}
    />,
  )
  await user.click(screen.getByRole('button', { name: /^Date / }))
  await user.click(screen.getByRole('button', { name: dayName }))
  await user.click(screen.getByRole('button', { name: /^save$/i }))
  return onSubmit.mock.calls[0]![0]
}

describe('an all-day event over several days moved to another date', () => {
  // March 8, 2026 is 23 hours long in New York.
  it('keeps its days across a clock change', async () => {
    const sent = await moveTo(
      3,
      () => ({ startAt: local(3, 2), endAt: local(3, 4, 23, 59) }),
      /March 7th, 2026/,
    )
    expect(sent).toMatchObject({ startAt: local(3, 7), endAt: local(3, 9, 23, 59), allDay: true })
  })

  it('keeps its days when it was made in another zone', async () => {
    // Jan 8 to 9 in Auckland.
    const sent = await moveTo(
      1,
      () => ({ startAt: '2026-01-07T11:00:00.000Z', endAt: '2026-01-09T10:59:00.000Z' }),
      /January 20th, 2026/,
    )
    expect(sent).toMatchObject({ startAt: local(1, 20), endAt: local(1, 21, 23, 59) })
  })

  it('leaves a one-day event one day long', async () => {
    const sent = await moveTo(
      3,
      () => ({ startAt: local(3, 2), endAt: local(3, 2, 23, 59) }),
      /March 5th, 2026/,
    )
    expect(sent).toMatchObject({ startAt: local(3, 5), endAt: local(3, 5, 23, 59) })
  })
})
