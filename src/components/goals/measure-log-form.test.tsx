import type { ReactElement } from 'react'
import { renderToString } from 'react-dom/server'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MeasureView } from '@/lib/goals/view'
import { UNSURE_SAVE } from '@/components/forms/unsure-save'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { NOTHING_SAVED } from '@/lib/refusals'
import { ENTRY_SAVE_FAILED } from '@/lib/schemas/goals'
import { MeasureLogForm } from './measure-log-form'
import { UNSURE_LOG } from './unsure-log'

const refreshMock = vi.hoisted(() => vi.fn())
const logMock = vi.hoisted(() => vi.fn())
const updateMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/server/actions/measures', () => ({
  logMeasureEntry: (input: unknown) => logMock(input),
  saveMeasureEntryChanges: (input: unknown) => updateMock(input),
}))

const MEASURE_ID = '33333333-3333-4333-8333-333333333333'
const TODAY = '2027-02-18'
const ENTRY_ID = '44444444-4444-4444-8444-444444444444'
/** 80 kg stored, shown to a pounds user as 176.4 lb. */
const ENTRY = { id: ENTRY_ID, date: '2027-02-14', typed: 176.4, note: 'Morning' }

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

/** A measure no other test logs: an unanswered log is remembered until a reload. */
const oneOff = (): MeasureView => measure({ id: crypto.randomUUID() })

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

  it('is not dimmed while the page loads: only an unclear save dims Log', () => {
    const html = renderToString(<MeasureLogForm measure={measure()} today={TODAY} />)
    expect(html).toContain('aria-disabled="true"')
    expect(html).not.toContain('aria-disabled:opacity')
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

  it('keeps what was typed and logs again after a refusal that nothing was saved', async () => {
    const user = userEvent.setup()
    logMock.mockResolvedValue({ error: NOTHING_SAVED })
    render(<MeasureLogForm measure={measure()} today={TODAY} />)
    const value = form().getByLabelText('Value (lb)')
    const log = form().getByRole('button', { name: 'Log' })
    await user.type(value, '170')
    await user.click(log)
    expect(await form().findByRole('alert')).toHaveTextContent(NOTHING_SAVED)
    expect(value).toHaveValue('170')
    await waitFor(() => expect(log).not.toHaveAttribute('aria-disabled', 'true'))
    await user.click(log)
    await waitFor(() => expect(logMock).toHaveBeenCalledTimes(2))
  })

  it.each([
    ['no answer came', () => logMock.mockRejectedValue(new TypeError('Failed to fetch'))],
    [
      'the write answered that it failed',
      () => logMock.mockResolvedValue({ error: ENTRY_SAVE_FAILED }),
    ],
  ])('keeps what was typed and logs nothing more when %s', async (_name, answer) => {
    const user = userEvent.setup()
    answer()
    const { container } = render(<MeasureLogForm measure={oneOff()} today={TODAY} />)
    const f = form()
    const value = f.getByLabelText('Value (lb)')
    const log = f.getByRole('button', { name: 'Log' })
    await user.type(value, '170')
    await user.click(log)
    expect(await f.findByRole('alert')).toHaveTextContent(UNSURE_LOG)
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => undefined)
    await user.click(f.getByRole('button', { name: 'Reload' }))
    expect(reload).toHaveBeenCalled()
    await waitFor(() => expect(log).not.toHaveClass('pointer-events-none'))
    expect(log).toHaveAttribute('aria-disabled', 'true')
    await user.click(log)
    await user.type(value, '{Enter}')
    expect(logMock).toHaveBeenCalledOnce()
    expect(value).toHaveValue('170')
    expect(refreshMock).not.toHaveBeenCalled()
    expect(await axe(container)).toHaveNoViolations()
  })

  it.each([
    ['was lost', true],
    ['is still out', false],
  ])('still says so on coming back to the page when the answer %s', async (_name, lost) => {
    const user = userEvent.setup()
    let settle: (result: unknown) => void = () => undefined
    if (lost) logMock.mockRejectedValue(new TypeError('Failed to fetch'))
    else logMock.mockReturnValue(new Promise((resolve) => (settle = resolve)))
    const logged = oneOff()
    const left = render(<MeasureLogForm measure={logged} today={TODAY} />)
    await user.type(form().getByLabelText('Value (lb)'), '170')
    await user.click(form().getByRole('button', { name: 'Log' }))
    if (lost) await form().findByRole('alert')
    left.unmount()

    const back = render(<MeasureLogForm measure={logged} today={TODAY} />)
    expect(form().getByRole('alert')).toHaveTextContent(UNSURE_LOG)
    await user.type(form().getByLabelText('Value (lb)'), '170{Enter}')
    expect(logMock).toHaveBeenCalledOnce()
    back.unmount()
    await act(async () => settle({ data: { id: 'e1' } }))

    render(<MeasureLogForm measure={oneOff()} today={TODAY} />)
    expect(form().queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each([
    ['stored', () => logMock.mockResolvedValue({ data: { id: 'e1' } })],
    ['refused', () => logMock.mockResolvedValue({ error: NOTHING_SAVED })],
    ['turned away', () => logMock.mockRejectedValue(new Error(SIGNED_OUT_ACTION_MESSAGE))],
  ])('is ready to log on coming back after one was %s', async (_name, answer) => {
    const user = userEvent.setup()
    answer()
    const logged = oneOff()
    const left = render(<MeasureLogForm measure={logged} today={TODAY} />)
    await user.type(form().getByLabelText('Value (lb)'), '170')
    await user.click(form().getByRole('button', { name: 'Log' }))
    await waitFor(() =>
      expect(form().getByRole('button', { name: 'Log' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    )
    left.unmount()
    render(<MeasureLogForm measure={logged} today={TODAY} />)
    expect(form().queryByRole('alert')).not.toBeInTheDocument()
    expect(form().getByRole('button', { name: 'Log' })).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('takes another try after one was turned away signed out', async () => {
    const user = userEvent.setup()
    logMock.mockRejectedValueOnce(new Error(SIGNED_OUT_ACTION_MESSAGE))
    render(<MeasureLogForm measure={measure()} today={TODAY} />)
    const f = form()
    await user.type(f.getByLabelText('Value (lb)'), '170')
    const log = f.getByRole('button', { name: 'Log' })
    await user.click(log)
    await waitFor(() => expect(log).not.toHaveAttribute('aria-disabled', 'true'))
    expect(f.queryByRole('alert')).not.toBeInTheDocument()
    await user.click(log)
    await waitFor(() => expect(logMock).toHaveBeenCalledTimes(2))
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

    it('opens with the entry’s value, day and note, and sends only the changed note', async () => {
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
      expect(updateMock).toHaveBeenCalledWith({ id: ENTRY_ID, note: 'New scale' })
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

    it('sends a changed value in the preferred unit, a new day and an emptied note', async () => {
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
        value: { amount: 175, unit: 'lb' },
        date: '2027-02-15',
        note: null,
      })
    })

    it('sends nothing but the id when nothing was changed', async () => {
      const user = userEvent.setup()
      render(
        <MeasureLogForm
          measure={measure({ name: 'Run', dimension: 'distance', inputUnit: 'mi' })}
          today={TODAY}
          entry={{ ...ENTRY, typed: 11.18, note: null }}
        />,
      )
      const f = form('Edit Run entry')
      expect(f.getByLabelText('Value (mi)')).toHaveValue('11.18')
      expect(f.getByLabelText('Note (optional)')).toHaveValue('')
      await user.click(f.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(updateMock).toHaveBeenCalled())
      expect(updateMock.mock.lastCall?.[0]).toEqual({ id: ENTRY_ID })
    })

    it('opens a duration as hours and minutes and sends it once changed', async () => {
      const user = userEvent.setup()
      render(
        <MeasureLogForm
          measure={measure({ name: 'Sleep', dimension: 'duration', inputUnit: null })}
          today={TODAY}
          entry={{ ...ENTRY, typed: 450 }}
        />,
      )
      const f = form('Edit Sleep entry')
      expect(f.getByLabelText('Hours')).toHaveValue('7')
      expect(f.getByLabelText('Minutes')).toHaveValue('30')
      await user.clear(f.getByLabelText('Minutes'))
      await user.type(f.getByLabelText('Minutes'), '45')
      await user.click(f.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(updateMock).toHaveBeenCalled())
      expect(updateMock.mock.lastCall?.[0]).toEqual({ id: ENTRY_ID, value: { amount: 465 } })
    })

    it('opens a done entry on its result', () => {
      render(
        <MeasureLogForm
          measure={measure({ name: 'Stretch', dimension: 'done', inputUnit: null })}
          today={TODAY}
          entry={{ ...ENTRY, typed: 0 }}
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

    it.each([
      [
        'was refused',
        () => updateMock.mockResolvedValueOnce({ error: 'Entry not found' }),
        'Entry not found',
      ],
      [
        'was turned away signed out',
        () => updateMock.mockRejectedValueOnce(new Error(SIGNED_OUT_ACTION_MESSAGE)),
        null,
      ],
    ])('stays open and takes another save after one %s', async (_name, answer, shown) => {
      const user = userEvent.setup()
      const onSaved = vi.fn()
      answer()
      render(<MeasureLogForm measure={measure()} today={TODAY} entry={ENTRY} onSaved={onSaved} />)
      const f = form(EDIT)
      const save = f.getByRole('button', { name: 'Save' })
      await user.click(save)
      await waitFor(() => expect(save).not.toHaveAttribute('aria-disabled', 'true'))
      expect(f.queryByRole('alert')?.textContent ?? null).toBe(shown)
      expect(onSaved).not.toHaveBeenCalled()
      await user.click(save)
      await waitFor(() => expect(onSaved).toHaveBeenCalled())
    })

    it.each([
      ['no answer came', () => updateMock.mockRejectedValue(new TypeError('Failed to fetch'))],
      [
        'the write answered that it failed',
        () => updateMock.mockResolvedValue({ error: ENTRY_SAVE_FAILED }),
      ],
    ])('keeps what was typed and sends nothing more when %s', async (_name, answer) => {
      const user = userEvent.setup()
      const onUnsure = vi.fn()
      answer()
      const { container } = render(
        <MeasureLogForm measure={measure()} today={TODAY} entry={ENTRY} onUnsure={onUnsure} />,
      )
      const f = form(EDIT)
      const note = f.getByLabelText('Note (optional)')
      const save = f.getByRole('button', { name: 'Save' })
      await user.type(note, '!')
      await user.click(save)
      expect(await f.findByRole('alert')).toHaveTextContent(UNSURE_SAVE)
      expect(f.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
      await waitFor(() => expect(save).not.toHaveClass('pointer-events-none'))
      expect(save).toHaveAttribute('aria-disabled', 'true')
      await user.click(save)
      await user.type(note, '{Enter}')
      expect(updateMock).toHaveBeenCalledOnce()
      expect(note).toHaveValue('Morning!')
      expect(onUnsure).toHaveBeenCalledOnce()
      expect(refreshMock).not.toHaveBeenCalled()
      expect(await axe(container)).toHaveNoViolations()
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
        entry={{ ...ENTRY, typed: 1.125 }}
      />,
    )
    const f = form('Edit Weight entry')
    await user.type(f.getByLabelText('Note (optional)'), '!')
    await user.click(f.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateMock).toHaveBeenCalled())
    expect(updateMock.mock.calls[0]![0]).toEqual({ id: ENTRY_ID, note: 'Morning!' })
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

describe('MeasureLogForm — a refused value', () => {
  it('moves focus from Log to the field at fault, which carries the error', async () => {
    const user = userEvent.setup()
    render(<MeasureLogForm measure={measure()} today={TODAY} />)
    const f = form()
    f.getByRole('button', { name: 'Log' }).focus()
    await user.keyboard('{Enter}')
    const field = f.getByLabelText('Value (lb)')
    expect(field).toHaveFocus()
    expect(field).toHaveAccessibleDescription('Enter a value')
    expect(f.queryByRole('alert')).toBeNull()
  })

  it('says the error when Enter is pressed in the field itself, each time', async () => {
    const user = userEvent.setup()
    render(<MeasureLogForm measure={measure()} today={TODAY} />)
    const f = form()
    await user.type(f.getByLabelText('Value (lb)'), '-1{Enter}')
    const first = f.getByRole('alert').firstChild
    expect(f.getByRole('alert')).not.toBeEmptyDOMElement()
    await user.keyboard('{Enter}')
    expect(f.getByRole('alert').firstChild).not.toBe(first)
    expect(f.getByLabelText('Value (lb)')).toHaveFocus()
    await user.clear(f.getByLabelText('Value (lb)'))
    await user.type(f.getByLabelText('Value (lb)'), '5{Enter}')
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(f.queryByRole('alert')).toBeNull()
  })

  it('moves focus to the minutes box when only minutes are wrong', async () => {
    const user = userEvent.setup()
    render(
      <MeasureLogForm
        measure={measure({ name: 'Run', dimension: 'duration', inputUnit: null })}
        today={TODAY}
      />,
    )
    const f = form('Log Run')
    await user.type(f.getByLabelText('Minutes'), '-5')
    await user.click(f.getByRole('button', { name: 'Log' }))
    expect(f.getByLabelText('Minutes')).toHaveFocus()
  })
})

describe('MeasureLogForm — a value the server would refuse', () => {
  const BELOW = 'Enter a number below 1,000,000'
  const TOO_LONG = 'Enter a duration below 1,000,000 minutes'

  async function refused(label: string, name = 'Log Weight'): Promise<HTMLElement> {
    const button = form(name).getByRole('button', { name: /^(Log|Save)$/ })
    button.focus()
    await userEvent.setup().keyboard('{Enter}')
    expect(logMock).not.toHaveBeenCalled()
    expect(updateMock).not.toHaveBeenCalled()
    const field = form(name).getByLabelText(label)
    expect(field).toHaveFocus()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    return field
  }

  it('marks and focuses a value at the limit or over', async () => {
    const user = userEvent.setup()
    render(<MeasureLogForm measure={measure()} today={TODAY} />)
    await user.type(form().getByLabelText('Value (lb)'), '1000000')
    expect(await refused('Value (lb)')).toHaveAccessibleDescription(BELOW)
  })

  it('does the same on an edit whose value was changed', async () => {
    const user = userEvent.setup()
    render(<MeasureLogForm measure={measure()} today={TODAY} entry={ENTRY} />)
    const field = form('Edit Weight entry').getByLabelText('Value (lb)')
    await user.clear(field)
    await user.type(field, '99999999999')
    expect(await refused('Value (lb)', 'Edit Weight entry')).toHaveAccessibleDescription(BELOW)
  })

  it.each([
    ['Hours', 'Minutes', '20000', ''],
    ['Minutes', 'Hours', '1', '1000000'],
  ])('marks only the %s box when it alone is too big', async (big, other, hours, minutes) => {
    const user = userEvent.setup()
    render(
      <MeasureLogForm
        measure={measure({ name: 'Run', dimension: 'duration', inputUnit: null })}
        today={TODAY}
      />,
    )
    const f = form('Log Run')
    await user.type(f.getByLabelText('Hours'), hours)
    if (minutes !== '') await user.type(f.getByLabelText('Minutes'), minutes)
    expect(await refused(big, 'Log Run')).toHaveAccessibleDescription(TOO_LONG)
    expect(f.getByLabelText(other)).not.toHaveAttribute('aria-invalid')
  })

  it('marks both duration boxes when only together they are too long', async () => {
    const user = userEvent.setup()
    render(
      <MeasureLogForm
        measure={measure({ name: 'Run', dimension: 'duration', inputUnit: null })}
        today={TODAY}
      />,
    )
    await user.type(form('Log Run').getByLabelText('Hours'), '16000')
    await user.type(form('Log Run').getByLabelText('Minutes'), '60000')
    expect(await refused('Hours', 'Log Run')).toHaveAccessibleDescription(TOO_LONG)
    expect(form('Log Run').getByLabelText('Minutes')).toHaveAttribute('aria-invalid', 'true')
  })

  it('marks a distance that is only too large once converted', async () => {
    const user = userEvent.setup()
    render(
      <MeasureLogForm
        measure={measure({ name: 'Run', dimension: 'distance', inputUnit: 'mi' })}
        today={TODAY}
      />,
    )
    await user.type(form('Log Run').getByLabelText('Value (mi)'), '900000')
    expect(await refused('Value (mi)', 'Log Run')).toHaveAccessibleDescription('Value out of range')
  })

  it('marks a count that is not whole', async () => {
    const user = userEvent.setup()
    render(
      <MeasureLogForm
        measure={measure({ name: 'Pages', dimension: 'count', inputUnit: null })}
        today={TODAY}
      />,
    )
    await user.type(form('Log Pages').getByLabelText('Value'), '1.5')
    expect(await refused('Value', 'Log Pages')).toHaveAccessibleDescription('Enter a whole number')
  })
})

describe('MeasureLogForm — no date', () => {
  it('marks the date, ties the reason to it and puts focus there', async () => {
    const user = userEvent.setup()
    render(<MeasureLogForm measure={measure()} today={TODAY} />)
    const f = form()
    await user.type(f.getByLabelText('Value (lb)'), '5')
    await user.clear(f.getByLabelText('Date'))
    f.getByRole('button', { name: 'Log' }).focus()
    await user.keyboard('{Enter}')
    const date = f.getByLabelText('Date')
    expect(date).toHaveFocus()
    expect(date).toHaveAccessibleDescription('Enter a date')
    expect(f.queryByRole('alert')).toBeNull()
    await user.keyboard('{Enter}')
    expect(f.getByRole('alert')).toHaveTextContent('Enter a date')
    expect(logMock).not.toHaveBeenCalled()

    await user.type(date, '2027-02-14')
    await user.click(f.getByRole('button', { name: 'Log' }))
    await waitFor(() => expect(logMock).toHaveBeenCalled())
    expect(date).not.toHaveAttribute('aria-invalid')
  })
})
