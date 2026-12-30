import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
})
