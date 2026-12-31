import type { ReactElement } from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MeasureView } from '@/lib/goals/view'
import { MeasureLogForm } from './measure-log-form'

const refreshMock = vi.hoisted(() => vi.fn())
const logMock = vi.hoisted(() => vi.fn())
const updateMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/server/actions/measures', () => ({
  logMeasureEntry: (input: unknown) => logMock(input),
  updateMeasureEntry: (input: unknown) => updateMock(input),
}))

const MEASURE_ID = '33333333-3333-4333-8333-333333333333'
const TODAY = '2027-02-18'
const ENTRY_ID = '44444444-4444-4444-8444-444444444444'
/** 80 kg stored, shown to a pounds user as 176.4 lb. */
const ENTRY = { id: ENTRY_ID, date: '2027-02-14', value: 80, typed: 176.4, note: 'Morning' }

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
  updateMock.mockReset()
  updateMock.mockResolvedValue({ data: { id: ENTRY_ID } })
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
    expect(f.getByLabelText('Value (lb)')).toHaveValue('')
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
    expect(form('Log Push-ups').getByLabelText('Value')).toHaveAttribute('inputmode', 'numeric')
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
    expect(f.getByLabelText('Value (lb)')).toHaveValue('170')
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
    await waitFor(() =>
      expect(f.getByRole('button', { name: 'Log' })).not.toHaveAttribute('aria-disabled'),
    )
    expect(f.getByLabelText('Value (lb)')).toHaveValue('170')
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('keeps focus on Log while it saves and ignores a repeat press', async () => {
    const user = userEvent.setup()
    let settle: (result: unknown) => void = () => undefined
    logMock.mockReturnValue(new Promise((resolve) => (settle = resolve)))
    render(<MeasureLogForm measure={measure()} today={TODAY} />)
    const f = form()
    await user.type(f.getByLabelText('Value (lb)'), '170')
    const button = f.getByRole('button', { name: 'Log' })

    await user.click(button)
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'))
    await user.keyboard('{Enter}')

    expect(button).toHaveFocus()
    expect(button).toBeEnabled()
    expect(logMock).toHaveBeenCalledTimes(1)
    settle({ data: { id: 'e1' } })
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'))
  })

  it.each(['dark', 'light'])('has no axe violations (%s)', async (theme) => {
    document.documentElement.className = theme
    const user = userEvent.setup()
    const { container } = render(<MeasureLogForm measure={measure()} today={TODAY} />)
    await user.click(form().getByRole('button', { name: 'Log' }))
    expect(await axe(container)).toHaveNoViolations()
  })

  describe('editing an entry', () => {
    const EDIT = 'Edit Weight entry'

    it('opens with the entry’s value, day and note, and saves an untouched value as stored', async () => {
      const user = userEvent.setup()
      const onSaved = vi.fn()
      render(<MeasureLogForm measure={measure()} today={TODAY} entry={ENTRY} onSaved={onSaved} />)
      const f = form(EDIT)
      expect(f.getByLabelText('Value (lb)')).toHaveValue('176.4')
      expect(f.getByLabelText('Date')).toHaveValue('2027-02-14')
      expect(f.getByLabelText('Note (optional)')).toHaveValue('Morning')
      await user.clear(f.getByLabelText('Note (optional)'))
      await user.type(f.getByLabelText('Note (optional)'), 'New scale')
      await user.click(f.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(onSaved).toHaveBeenCalled())
      // Display rounding never moves a value the person left alone: it goes back in kg, exact.
      expect(updateMock).toHaveBeenCalledWith({
        id: ENTRY_ID,
        measureId: MEASURE_ID,
        value: 80,
        unit: 'kg',
        date: '2027-02-14',
        note: 'New scale',
      })
      expect(refreshMock).toHaveBeenCalled()
      expect(logMock).not.toHaveBeenCalled()
    })

    it('reports a save as pending until the action settles', async () => {
      const user = userEvent.setup()
      const onPendingChange = vi.fn()
      let settle: (result: unknown) => void = () => undefined
      updateMock.mockReturnValue(
        new Promise((resolve) => {
          settle = resolve
        }),
      )
      render(
        <MeasureLogForm
          measure={measure()}
          today={TODAY}
          entry={ENTRY}
          onPendingChange={onPendingChange}
        />,
      )
      expect(onPendingChange).toHaveBeenLastCalledWith(false)
      await user.click(form(EDIT).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(true))
      settle({ error: 'Entry not found' })
      await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(false))
    })

    it('sends a changed value in the preferred unit, a new day and no emptied note', async () => {
      const user = userEvent.setup()
      render(<MeasureLogForm measure={measure()} today={TODAY} entry={ENTRY} />)
      const f = form(EDIT)
      await user.clear(f.getByLabelText('Value (lb)'))
      await user.type(f.getByLabelText('Value (lb)'), '175')
      await user.clear(f.getByLabelText('Date'))
      await user.type(f.getByLabelText('Date'), '2027-02-15')
      await user.clear(f.getByLabelText('Note (optional)'))
      await user.click(f.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(refreshMock).toHaveBeenCalled())
      expect(updateMock.mock.lastCall?.[0]).toEqual({
        id: ENTRY_ID,
        measureId: MEASURE_ID,
        value: 175,
        unit: 'lb',
        date: '2027-02-15',
      })
    })

    it('sends an untouched distance back in km', async () => {
      const user = userEvent.setup()
      render(
        <MeasureLogForm
          measure={measure({ name: 'Run', dimension: 'distance', inputUnit: 'mi' })}
          today={TODAY}
          entry={{ ...ENTRY, value: 18, typed: 11.18, note: null }}
        />,
      )
      const f = form('Edit Run entry')
      expect(f.getByLabelText('Value (mi)')).toHaveValue('11.18')
      expect(f.getByLabelText('Note (optional)')).toHaveValue('')
      await user.click(f.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(updateMock).toHaveBeenCalled())
      expect(updateMock.mock.lastCall?.[0]).toMatchObject({ value: 18, unit: 'km' })
    })

    it('opens a duration as hours and minutes and sends an untouched one as stored', async () => {
      const user = userEvent.setup()
      render(
        <MeasureLogForm
          measure={measure({ name: 'Sleep', dimension: 'duration', inputUnit: null })}
          today={TODAY}
          entry={{ ...ENTRY, value: 450.4, typed: 450 }}
        />,
      )
      const f = form('Edit Sleep entry')
      expect(f.getByLabelText('Hours')).toHaveValue('7')
      expect(f.getByLabelText('Minutes')).toHaveValue('30')
      await user.click(f.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(updateMock).toHaveBeenCalled())
      expect(updateMock.mock.lastCall?.[0]).toEqual({
        id: ENTRY_ID,
        measureId: MEASURE_ID,
        value: 450.4,
        date: '2027-02-14',
        note: 'Morning',
      })
      await user.clear(f.getByLabelText('Minutes'))
      await user.type(f.getByLabelText('Minutes'), '45')
      await user.click(f.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(2))
      expect(updateMock.mock.lastCall?.[0]).toMatchObject({ value: 465 })
    })

    it('opens a done entry on its result', () => {
      render(
        <MeasureLogForm
          measure={measure({ name: 'Stretch', dimension: 'done', inputUnit: null })}
          today={TODAY}
          entry={{ ...ENTRY, value: 0, typed: 0 }}
        />,
      )
      expect(form('Edit Stretch entry').getByLabelText('Result')).toHaveValue('0')
    })

    it('lets the date field reach back to an entry older than the window', () => {
      render(
        <MeasureLogForm
          measure={measure()}
          today={TODAY}
          entry={{ ...ENTRY, date: '2025-06-01' }}
        />,
      )
      const date = form(EDIT).getByLabelText('Date')
      expect(date).toHaveValue('2025-06-01')
      expect(date).toHaveAttribute('min', '2025-06-01')
      expect(date).toHaveAttribute('max', TODAY)
    })

    it('shows a refusal or a failed save, and stays open', async () => {
      const user = userEvent.setup()
      const onSaved = vi.fn()
      updateMock.mockResolvedValueOnce({ error: 'Entry not found' })
      render(<MeasureLogForm measure={measure()} today={TODAY} entry={ENTRY} onSaved={onSaved} />)
      const f = form(EDIT)
      await user.click(f.getByRole('button', { name: 'Save' }))
      expect(await f.findByRole('alert')).toHaveTextContent('Entry not found')
      updateMock.mockRejectedValueOnce(new Error('network down'))
      await user.click(f.getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(f.getByRole('alert')).toHaveTextContent('Could not save the entry. Try again.'),
      )
      expect(onSaved).not.toHaveBeenCalled()
      expect(refreshMock).not.toHaveBeenCalled()
    })
  })
})

describe('MeasureLogForm typed numbers', () => {
  it.each(['82,5', '82.5'])('logs %s as 82.5', async (typed) => {
    const user = userEvent.setup()
    render(<MeasureLogForm measure={measure({ inputUnit: 'kg' })} today={TODAY} />)
    const value = form().getByLabelText('Value (kg)')
    expect(value).toHaveAttribute('inputmode', 'decimal')
    await user.type(value, typed)
    await user.click(form().getByRole('button', { name: 'Log' }))
    await waitFor(() => expect(logMock).toHaveBeenCalled())
    expect(logMock.mock.calls[0]![0]).toMatchObject({ value: 82.5 })
  })

  it.each([
    ['1,000', 'Write 1000 or 1 instead of 1,000'],
    ['1.000,5', 'Write it with no thousands marks'],
    ['abc', 'Enter a number'],
  ])('keeps %s in the box and says why it is not saved', async (typed, message) => {
    const user = userEvent.setup()
    render(<MeasureLogForm measure={measure({ inputUnit: 'kg' })} today={TODAY} />)
    const value = form().getByLabelText('Value (kg)')
    await user.type(value, typed)
    await user.click(form().getByRole('button', { name: 'Log' }))
    expect(form().getByText(message)).toBeInTheDocument()
    expect(value).toHaveValue(typed)
    expect(value).toHaveAttribute('aria-invalid', 'true')
    expect(logMock).not.toHaveBeenCalled()
  })

  it('reads a comma in hours, and marks only the box it cannot read', async () => {
    const user = userEvent.setup()
    render(
      <MeasureLogForm
        measure={measure({ dimension: 'duration', inputUnit: null })}
        today={TODAY}
      />,
    )
    const hours = form().getByLabelText('Hours')
    const minutes = form().getByLabelText('Minutes')
    await user.type(hours, '1,5')
    await user.type(minutes, 'x')
    await user.click(form().getByRole('button', { name: 'Log' }))
    expect(form().getByText('Enter a number')).toBeInTheDocument()
    expect(minutes).toHaveAttribute('aria-invalid', 'true')
    expect(hours).not.toHaveAttribute('aria-invalid')
    expect(logMock).not.toHaveBeenCalled()

    await user.clear(minutes)
    await user.click(form().getByRole('button', { name: 'Log' }))
    await waitFor(() => expect(logMock).toHaveBeenCalled())
    expect(logMock.mock.calls[0]![0]).toMatchObject({ value: 90 })
  })

  it('saves an edit of the note on an entry with three decimals', async () => {
    const user = userEvent.setup()
    render(
      <MeasureLogForm
        measure={measure({ dimension: 'free', freeUnit: 'l', inputUnit: null })}
        today={TODAY}
        entry={{ ...ENTRY, value: 1.125, typed: 1.125 }}
      />,
    )
    const f = form('Edit Weight entry')
    await user.type(f.getByLabelText('Note (optional)'), '!')
    await user.click(f.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateMock).toHaveBeenCalled())
    expect(updateMock.mock.calls[0]![0]).toMatchObject({ value: 1.125 })
  })

  it.each([
    ['Hours', 'x', 'Enter a number'],
    ['Minutes', '-5', 'Enter zero or more'],
    ['Hours', '-1', 'Enter zero or more'],
  ])('refuses %s of %s and marks that box', async (label, typed, message) => {
    const user = userEvent.setup()
    render(
      <MeasureLogForm
        measure={measure({ dimension: 'duration', inputUnit: null })}
        today={TODAY}
      />,
    )
    await user.type(form().getByLabelText(label), typed)
    await user.click(form().getByRole('button', { name: 'Log' }))
    expect(form().getByText(message)).toBeInTheDocument()
    expect(form().getByLabelText(label)).toHaveAttribute('aria-invalid', 'true')
    expect(logMock).not.toHaveBeenCalled()
  })
})
