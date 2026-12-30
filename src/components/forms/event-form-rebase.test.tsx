import { cleanup, render, screen } from '@testing-library/react'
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
