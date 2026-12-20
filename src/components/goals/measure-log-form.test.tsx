import type { ReactElement } from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MeasureView } from '@/lib/goals/view'
import { MeasureLogForm } from './measure-log-form'

const refreshMock = vi.hoisted(() => vi.fn())
const logMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshMock }) }))
vi.mock('@/server/actions/measures', () => ({
  logMeasureEntry: (input: unknown) => logMock(input),
}))

const MEASURE_ID = '33333333-3333-4333-8333-333333333333'
const TODAY = '2027-02-18'

function measure(overrides: Partial<MeasureView> = {}): MeasureView {
  return {
    id: MEASURE_ID,
    name: 'Weight',
    dimension: 'mass',
    freeUnit: null,
    inputUnit: 'lb',
    entries: [],
    totalEntries: 0,
    ...overrides,
  }
}

function form(name = 'Log Weight'): ReturnType<typeof within> {
  return within(screen.getByRole('form', { name }))
}

beforeEach(() => {
  refreshMock.mockReset()
  logMock.mockReset()
  logMock.mockResolvedValue({ data: { id: 'e1' } })
})

describe('MeasureLogForm', () => {
  it('logs a value in the preferred unit for today, then refreshes and clears it', async () => {
    const user = userEvent.setup()
    render(<MeasureLogForm measure={measure()} today={TODAY} />)
    const f = form()
    await user.type(f.getByLabelText('Value (lb)'), '165.5')
    await user.type(f.getByLabelText('Note (optional)'), 'After run')
    await user.click(f.getByRole('button', { name: 'Log' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(logMock).toHaveBeenCalledWith({
      measureId: MEASURE_ID,
      value: 165.5,
      unit: 'lb',
      date: TODAY,
      note: 'After run',
    })
    expect(f.getByRole('status')).toHaveTextContent('Logged.')
    expect(f.getByLabelText('Value (lb)')).toHaveValue(null)
    expect(f.getByLabelText('Note (optional)')).toHaveValue('')
  })

  it('limits the date to the backfill window and sends a picked earlier day', async () => {
    const user = userEvent.setup()
    render(<MeasureLogForm measure={measure({ inputUnit: 'kg' })} today={TODAY} />)
    const f = form()
    const date = f.getByLabelText('Date')
    expect(date).toHaveAttribute('max', TODAY)
    expect(date).toHaveAttribute('min', '2026-02-18')
    await user.clear(date)
    await user.type(date, '2027-02-14')
    await user.type(f.getByLabelText('Value (kg)'), '79.4')
    await user.click(f.getByRole('button', { name: 'Log' }))
    await waitFor(() => expect(logMock).toHaveBeenCalled())
    expect(logMock.mock.lastCall?.[0]).toEqual({
      measureId: MEASURE_ID,
      value: 79.4,
      unit: 'kg',
      date: '2027-02-14',
    })
  })

  it('takes a duration as hours and minutes and sends minutes, with no unit', async () => {
    const user = userEvent.setup()
    render(
      <MeasureLogForm
        measure={measure({ name: 'Sleep', dimension: 'duration', inputUnit: null })}
        today={TODAY}
      />,
    )
    const f = form('Log Sleep')
    await user.type(f.getByLabelText('Hours'), '7')
    await user.type(f.getByLabelText('Minutes'), '30')
    await user.click(f.getByRole('button', { name: 'Log' }))
    await waitFor(() => expect(logMock).toHaveBeenCalled())
    expect(logMock.mock.lastCall?.[0]).toEqual({ measureId: MEASURE_ID, value: 450, date: TODAY })
  })

  it('accepts hours alone for a duration', async () => {
    const user = userEvent.setup()
    render(
      <MeasureLogForm
        measure={measure({ name: 'Sleep', dimension: 'duration', inputUnit: null })}
        today={TODAY}
      />,
    )
    await user.type(form('Log Sleep').getByLabelText('Hours'), '8')
    await user.click(form('Log Sleep').getByRole('button', { name: 'Log' }))
    await waitFor(() => expect(logMock).toHaveBeenCalled())
    expect(logMock.mock.lastCall?.[0]).toMatchObject({ value: 480 })
  })

  it('logs done or not done for a done measure', async () => {
    const user = userEvent.setup()
    render(
      <MeasureLogForm
        measure={measure({ name: 'Stretch', dimension: 'done', inputUnit: null })}
        today={TODAY}
      />,
    )
    const f = form('Log Stretch')
    await user.selectOptions(f.getByLabelText('Result'), 'Not done')
    await user.click(f.getByRole('button', { name: 'Log' }))
    await waitFor(() => expect(logMock).toHaveBeenCalled())
    expect(logMock.mock.lastCall?.[0]).toEqual({ measureId: MEASURE_ID, value: 0, date: TODAY })
  })

  it('labels a free measure with its own unit and a count with none', () => {
    render(
      <>
        <MeasureLogForm
          measure={measure({
            name: 'Reading',
            dimension: 'free',
            freeUnit: 'pages',
            inputUnit: null,
          })}
          today={TODAY}
        />
        <MeasureLogForm
          measure={measure({ name: 'Push-ups', dimension: 'count', inputUnit: null })}
          today={TODAY}
        />
      </>,
    )
    expect(form('Log Reading').getByLabelText('Value (pages)')).toBeInTheDocument()
    expect(form('Log Push-ups').getByLabelText('Value')).toHaveAttribute('step', '1')
  })

  it('refuses an empty or negative value next to the field without calling the server', async () => {
    const user = userEvent.setup()
    render(<MeasureLogForm measure={measure()} today={TODAY} />)
    const f = form()
    await user.click(f.getByRole('button', { name: 'Log' }))
    expect(f.getByLabelText('Value (lb)')).toHaveAccessibleDescription('Enter a value')
    await user.type(f.getByLabelText('Value (lb)'), '-3')
    await user.click(f.getByRole('button', { name: 'Log' }))
    expect(f.getByLabelText('Value (lb)')).toHaveAccessibleDescription('Enter zero or more')
    expect(logMock).not.toHaveBeenCalled()
  })

  describe('a duration', () => {
    const sleep = (): ReactElement => (
      <MeasureLogForm
        measure={measure({ name: 'Sleep', dimension: 'duration', inputUnit: null })}
        today={TODAY}
      />
    )

    it('groups Hours and Minutes under a Duration legend', async () => {
      const { container } = render(sleep())
      const group = form('Log Sleep').getByRole('group', { name: 'Duration' })
      expect(within(group).getByLabelText('Hours')).toBeInTheDocument()
      expect(within(group).getByLabelText('Minutes')).toBeInTheDocument()
      expect(await axe(container)).toHaveNoViolations()
    })

    it('with neither hours nor minutes, marks both fields', async () => {
      const user = userEvent.setup()
      const { container } = render(sleep())
      const f = form('Log Sleep')
      await user.click(f.getByRole('button', { name: 'Log' }))
      for (const name of ['Hours', 'Minutes']) {
        expect(f.getByLabelText(name)).toHaveAttribute('aria-invalid', 'true')
        expect(f.getByLabelText(name)).toHaveAccessibleDescription('Enter a value')
      }
      expect(f.getAllByText('Enter a value')).toHaveLength(1)
      expect(await axe(container)).toHaveNoViolations()
      expect(logMock).not.toHaveBeenCalled()
    })

    it('ties a negative minutes error to Minutes, not Hours', async () => {
      const user = userEvent.setup()
      render(sleep())
      const f = form('Log Sleep')
      await user.type(f.getByLabelText('Hours'), '1')
      await user.type(f.getByLabelText('Minutes'), '-5')
      await user.click(f.getByRole('button', { name: 'Log' }))
      expect(f.getByLabelText('Minutes')).toHaveAttribute('aria-invalid', 'true')
      expect(f.getByLabelText('Minutes')).toHaveAccessibleDescription('Enter zero or more')
      expect(f.getByLabelText('Hours')).not.toHaveAttribute('aria-invalid')
      expect(f.getByLabelText('Hours')).toHaveAccessibleDescription('')
      expect(logMock).not.toHaveBeenCalled()
    })

    it('ties a negative hours error to Hours, and clears it once fixed', async () => {
      const user = userEvent.setup()
      render(sleep())
      const f = form('Log Sleep')
      await user.type(f.getByLabelText('Hours'), '-2')
      await user.click(f.getByRole('button', { name: 'Log' }))
      expect(f.getByLabelText('Hours')).toHaveAccessibleDescription('Enter zero or more')
      expect(f.getByLabelText('Minutes')).not.toHaveAttribute('aria-invalid')
      await user.clear(f.getByLabelText('Hours'))
      await user.type(f.getByLabelText('Hours'), '2')
      await user.click(f.getByRole('button', { name: 'Log' }))
      expect(f.getByLabelText('Hours')).not.toHaveAttribute('aria-invalid')
      expect(logMock).toHaveBeenCalledWith(expect.objectContaining({ value: 120 }))
    })
  })

  it('shows the server refusal and keeps the typed value', async () => {
    const user = userEvent.setup()
    logMock.mockResolvedValue({ error: 'You can only log the last 365 days' })
    render(<MeasureLogForm measure={measure()} today={TODAY} />)
    const f = form()
    await user.type(f.getByLabelText('Value (lb)'), '170')
    await user.click(f.getByRole('button', { name: 'Log' }))
    expect(await f.findByRole('alert')).toHaveTextContent('You can only log the last 365 days')
    expect(f.getByLabelText('Value (lb)')).toHaveValue(170)
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('shows the save error and re-enables Log when the action throws', async () => {
    const user = userEvent.setup()
    logMock.mockRejectedValue(new Error('network down'))
    render(<MeasureLogForm measure={measure()} today={TODAY} />)
    const f = form()
    await user.type(f.getByLabelText('Value (lb)'), '170')
    await user.click(f.getByRole('button', { name: 'Log' }))
    expect(await f.findByRole('alert')).toHaveTextContent('Could not log the entry. Try again.')
    // The error renders inside the transition; `pending` clears on a later commit.
    await waitFor(() => expect(f.getByRole('button', { name: 'Log' })).toBeEnabled())
    expect(f.getByLabelText('Value (lb)')).toHaveValue(170)
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it.each(['dark', 'light'])('has no axe violations (%s)', async (theme) => {
    document.documentElement.className = theme
    const user = userEvent.setup()
    const { container } = render(<MeasureLogForm measure={measure()} today={TODAY} />)
    await user.click(form().getByRole('button', { name: 'Log' }))
    expect(await axe(container)).toHaveNoViolations()
  })
})
