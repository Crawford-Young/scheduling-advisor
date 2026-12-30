import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'

// cybond-specs#49: a save from an older build opens the edit dialog again over
// what was typed. The typed draft only seeds what the fields show; every "did it
// change" check (details, Uses gear, Per day) and the stored Fixed read the
// stored event (`baselineValues`), so a resubmitted draft keeps its edits.

beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

const ORIGINAL_TZ = process.env['TZ']

beforeEach(() => {
  process.env['TZ'] = 'UTC'
})

afterEach(() => {
  if (ORIGINAL_TZ === undefined) delete process.env['TZ']
  else process.env['TZ'] = ORIGINAL_TZ
  cleanup()
})

const MON = 1
const WED = 3
const STORED_START = '2025-06-16T09:00:00.000Z'
const STORED_END = '2025-06-16T10:00:00.000Z'
const DRAFT_START = '2025-06-16T11:00:00.000Z'
const DRAFT_END = '2025-06-16T12:00:00.000Z'

const STORED_DETAILS: readonly DetailBlock[] = [
  { id: 'n1', kind: 'note', text: 'Stretch first', shared: false },
]
const DRAFT_DETAILS: readonly DetailBlock[] = [
  { id: 'n1', kind: 'note', text: 'Stretch first, then jog', shared: false },
]
const DRAFT_VARIANTS: readonly DayVariant[] = [{ weekday: MON, title: 'Hills' }]

const STORED_SERIES: Partial<EventFormValues> = {
  title: 'Run',
  startAt: STORED_START,
  endAt: STORED_END,
  fixed: true,
  recurrence: { freq: 'weekly', weekdays: [MON, WED] },
  details: STORED_DETAILS,
  usesGear: false,
  dayVariants: [],
}

// What the person had typed when the save was refused: Fixed off, every
// compared field changed.
const DRAFT_SERIES: Partial<EventFormValues> = {
  ...STORED_SERIES,
  fixed: false,
  details: DRAFT_DETAILS,
  usesGear: true,
  dayVariants: DRAFT_VARIANTS,
}

function keptProps(
  initialValues: Partial<EventFormValues>,
  baselineValues: Partial<EventFormValues>,
  overrides: Partial<EventFormDialogProps> = {},
): EventFormDialogProps {
  return {
    open: true,
    onOpenChange: vi.fn(),
    onSubmit: vi.fn(),
    mode: 'edit',
    use24h: true,
    initialValues,
    baselineValues,
    ...overrides,
  }
}

function submitted(onSubmit: EventFormDialogProps['onSubmit']): EventFormValues {
  const calls = vi.mocked(onSubmit).mock.calls
  expect(calls).toHaveLength(1)
  return calls[0]![0]
}

async function save(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: /^save$/i }))
}

function hourValue(name: string): string {
  return (screen.getByRole('spinbutton', { name }) as HTMLInputElement).value
}

describe('EventFormDialog: a kept edit draft over its stored event (#49)', () => {
  it('resubmits the draft details, Uses gear and Per day it was reopened with', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...keptProps(DRAFT_SERIES, STORED_SERIES, { onSubmit, showUsesGear: true })}
      />,
    )
    expect(screen.getByRole('switch', { name: 'Uses gear' })).toBeChecked()

    await save(user)
    const payload = submitted(onSubmit)
    expect(payload.details).toEqual(DRAFT_DETAILS)
    expect(payload.usesGear).toBe(true)
    expect(payload.dayVariants).toEqual(DRAFT_VARIANTS)
    expect(payload.fixed).toBe(false)
  })

  it('sends none of them when the draft left them as stored', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...keptProps({ ...STORED_SERIES, title: 'Long run' }, STORED_SERIES, {
          onSubmit,
          showUsesGear: true,
        })}
      />,
    )
    await save(user)
    const payload = submitted(onSubmit)
    expect(payload.title).toBe('Long run')
    expect(payload).not.toHaveProperty('details')
    expect(payload).not.toHaveProperty('usesGear')
    expect(payload).not.toHaveProperty('dayVariants')
  })

  it('reads a draft with Fixed off over a stored-fixed series as a change', () => {
    render(<EventFormDialog {...keptProps(DRAFT_SERIES, STORED_SERIES)} />)
    expect(screen.getByRole('switch', { name: FIXED_SWITCH_LABEL })).not.toBeChecked()
    expect(screen.getByTestId('fixed-series-hint')).toHaveTextContent(
      'Upcoming events in this series will be movable again.',
    )
  })

  it('reads a draft with Fixed on over a stored series not fixed as a change', () => {
    render(
      <EventFormDialog
        {...keptProps({ ...STORED_SERIES, fixed: true }, { ...STORED_SERIES, fixed: false })}
      />,
    )
    expect(screen.getByRole('switch', { name: FIXED_SWITCH_LABEL })).toBeChecked()
    expect(screen.getByTestId('fixed-series-hint')).toHaveTextContent(
      'Upcoming events in this series will be fixed too.',
    )
  })

  it('shows the moved draft time, and Fixed on restores the stored time, not the draft', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    const stored = { title: 'Shift', startAt: STORED_START, endAt: STORED_END, fixed: true }
    const draft = { ...stored, startAt: DRAFT_START, endAt: DRAFT_END, fixed: false }
    render(<EventFormDialog {...keptProps(draft, stored, { onSubmit })} />)
    expect(hourValue('Start time hour')).toBe('11')

    await user.click(screen.getByRole('switch', { name: FIXED_SWITCH_LABEL }))
    expect(hourValue('Start time hour')).toBe('09')
    expect(screen.getByText('Time restored — turn off Fixed to change it')).toBeInTheDocument()

    await save(user)
    expect(submitted(onSubmit)).toMatchObject({
      fixed: true,
      startAt: STORED_START,
      endAt: STORED_END,
    })
  })
  it('resubmits a cleared stored reminder as null', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    const stored: Partial<EventFormValues> = {
      title: 'A',
      startAt: '2025-06-16T09:00:00.000Z',
      endAt: '2025-06-16T10:00:00.000Z',
      fixed: false,
      remindMinutesBefore: 10,
    }
    render(
      <EventFormDialog
        open
        onOpenChange={vi.fn()}
        onSubmit={onSubmit}
        mode="edit"
        use24h
        initialValues={{ ...stored, remindMinutesBefore: null }}
        baselineValues={stored}
      />,
    )
    await user.click(screen.getByRole('button', { name: /^save$/i }))
    const payload = onSubmit.mock.calls[0]![0] as EventFormValues
    expect(payload).toHaveProperty('remindMinutesBefore', null)
  })
})

describe('EventFormDialog: telling a form kept open what Save would send', () => {
  const STORED = {
    title: 'Run',
    startAt: STORED_START,
    endAt: STORED_END,
    location: 'Track',
    details: STORED_DETAILS,
  }
  const props = (overrides: Partial<EventFormDialogProps>): EventFormDialogProps =>
    keptProps(STORED, STORED, overrides)

  it('tells it what was typed so far once asked, then each change', async () => {
    const user = userEvent.setup()
    const onFieldsChange = vi.fn<(values: EventFormValues) => void>()
    const { rerender } = render(<EventFormDialog {...props({})} />)
    await user.type(screen.getByRole('textbox', { name: 'Title' }), 's')
    expect(onFieldsChange).not.toHaveBeenCalled()

    rerender(<EventFormDialog {...props({ onFieldsChange })} />)
    expect(onFieldsChange).toHaveBeenCalledTimes(1)
    expect(onFieldsChange.mock.lastCall![0]).toMatchObject({ title: 'Runs', location: 'Track' })
    expect(onFieldsChange.mock.lastCall![0]).not.toHaveProperty('details')

    await user.type(screen.getByRole('textbox', { name: 'Location' }), 's')
    expect(onFieldsChange).toHaveBeenCalledTimes(2)
    expect(onFieldsChange.mock.lastCall![0].location).toBe('Tracks')

    rerender(<EventFormDialog {...props({ onFieldsChange: (values) => onFieldsChange(values) })} />)
    expect(onFieldsChange).toHaveBeenCalledTimes(2)
  })

  it('tells it nothing while there is no date to send', () => {
    const onFieldsChange = vi.fn()
    render(
      <EventFormDialog open onOpenChange={vi.fn()} onSubmit={vi.fn()} {...{ onFieldsChange }} />,
    )
    expect(onFieldsChange).not.toHaveBeenCalled()
  })
})
