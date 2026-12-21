import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import {
  BLANK_MEASURE_DRAFT,
  checkInMeasureFields,
  type MeasureDraft,
  type MeasureDrafts,
} from '@/lib/goals/check-in-measures'
import type { CheckInPromptMeasure } from '@/server/queries/goals'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'
import { CheckInMeasureFields, type CheckInMeasureFieldsProps } from './check-in-measure-fields'

function prompt(overrides: Partial<CheckInPromptMeasure>): CheckInPromptMeasure {
  return { id: 'm', name: 'M', dimension: 'count', freeUnit: null, saved: null, ...overrides }
}

const FIELDS = checkInMeasureFields(
  [
    prompt({ id: 'distance', name: 'Run distance', dimension: 'distance', saved: 8 }),
    prompt({ id: 'sleep', name: 'Sleep', dimension: 'duration' }),
    prompt({ id: 'stretched', name: 'Stretched', dimension: 'done' }),
    prompt({ id: 'pages', name: 'Pages read', dimension: 'free', freeUnit: 'pages' }),
  ],
  DEFAULT_UNIT_PREFS,
)

function props(overrides: Partial<CheckInMeasureFieldsProps> = {}): CheckInMeasureFieldsProps {
  return {
    fields: FIELDS,
    drafts: {},
    idPrefix: 'cm',
    onChange: vi.fn(),
    ...overrides,
  }
}

/** A controlled host, so typing lands in the drafts as the page would hold them. */
function Host(initial: Partial<CheckInMeasureFieldsProps>): React.JSX.Element {
  const [drafts, setDrafts] = React.useState<MeasureDrafts>({})
  return (
    <CheckInMeasureFields
      {...props(initial)}
      drafts={drafts}
      onChange={(id, draft) => setDrafts((current) => ({ ...current, [id]: draft }))}
    />
  )
}

describe('CheckInMeasureFields', () => {
  it('renders nothing when the check-in asks for no measure', () => {
    const { container } = render(<CheckInMeasureFields {...props({ fields: [] })} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('groups the fields under "For your goals"', () => {
    render(<CheckInMeasureFields {...props()} />)
    expect(screen.getByRole('group', { name: 'For your goals' })).toBeInTheDocument()
  })

  it('names each field with its unit and pre-fills what was saved', () => {
    render(<CheckInMeasureFields {...props()} />)
    expect(screen.getByRole('spinbutton', { name: 'Run distance (km)' })).toHaveValue(8)
    expect(screen.getByRole('spinbutton', { name: 'Pages read (pages)' })).toHaveValue(null)
    expect(screen.getByRole('group', { name: 'Sleep' })).toBeInTheDocument()
    expect(screen.getByRole('spinbutton', { name: 'Hours, Sleep' })).toBeInTheDocument()
    expect(screen.getByRole('spinbutton', { name: 'Minutes, Sleep' })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: 'Stretched' })).toBeInTheDocument()
  })

  it('names Done and Not done in words, neither chosen at first', () => {
    render(<CheckInMeasureFields {...props()} />)
    const done = screen.getByRole('radio', { name: 'Done' })
    const notDone = screen.getByRole('radio', { name: 'Not done' })
    expect(done).toHaveAttribute('aria-checked', 'false')
    expect(notDone).toHaveAttribute('aria-checked', 'false')
  })

  it('keeps every control at least 44px tall', () => {
    render(<CheckInMeasureFields {...props()} />)
    for (const input of screen.getAllByRole('spinbutton')) expect(input).toHaveClass('h-11')
    for (const radio of screen.getAllByRole('radio')) expect(radio).toHaveClass('h-11')
  })

  it('hands each edit up as that measure draft', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<CheckInMeasureFields {...props({ onChange })} />)
    await user.type(screen.getByRole('spinbutton', { name: 'Pages read (pages)' }), '9')
    expect(onChange).toHaveBeenLastCalledWith('pages', { ...BLANK_MEASURE_DRAFT, amount: '9' })
    await user.type(screen.getByRole('spinbutton', { name: 'Hours, Sleep' }), '7')
    expect(onChange).toHaveBeenLastCalledWith('sleep', { ...BLANK_MEASURE_DRAFT, hours: '7' })
    await user.type(screen.getByRole('spinbutton', { name: 'Minutes, Sleep' }), '5')
    expect(onChange).toHaveBeenLastCalledWith('sleep', { ...BLANK_MEASURE_DRAFT, minutes: '5' })
    await user.click(screen.getByRole('radio', { name: 'Not done' }))
    expect(onChange).toHaveBeenLastCalledWith('stretched', { ...BLANK_MEASURE_DRAFT, done: '0' })
  })

  it('edits the pre-filled value from what was saved', async () => {
    const user = userEvent.setup()
    render(<Host />)
    const distance = screen.getByRole('spinbutton', { name: 'Run distance (km)' })
    await user.clear(distance)
    await user.type(distance, '10')
    expect(distance).toHaveValue(10)
  })

  it('lets a chosen Done be un-chosen, so the measure is skipped', async () => {
    const user = userEvent.setup()
    render(<Host />)
    const done = screen.getByRole('radio', { name: 'Done' })
    await user.click(done)
    expect(done).toHaveAttribute('aria-checked', 'true')
    await user.click(done)
    expect(done).toHaveAttribute('aria-checked', 'false')
  })

  it('adds the row context to every name when several rows show fields', () => {
    render(<CheckInMeasureFields {...props({ context: 'Run' })} />)
    expect(screen.getByRole('group', { name: 'For your goals, Run' })).toBeInTheDocument()
    expect(screen.getByRole('spinbutton', { name: 'Run distance (km), Run' })).toBeInTheDocument()
    expect(screen.getByRole('spinbutton', { name: 'Hours, Sleep, Run' })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: 'Stretched, Run' })).toBeInTheDocument()
  })

  it('marks the measure at fault invalid and ties it to the error', () => {
    render(<CheckInMeasureFields {...props({ invalidId: 'sleep', describedBy: 'save-error' })} />)
    for (const name of ['Hours, Sleep', 'Minutes, Sleep']) {
      const input = screen.getByRole('spinbutton', { name })
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(input).toHaveAttribute('aria-describedby', 'save-error')
    }
    const distance = screen.getByRole('spinbutton', { name: 'Run distance (km)' })
    expect(distance).not.toHaveAttribute('aria-invalid')
    expect(distance).not.toHaveAttribute('aria-describedby')
  })

  it('marks an amount or a done choice invalid too', () => {
    const { rerender } = render(<CheckInMeasureFields {...props({ invalidId: 'pages' })} />)
    expect(screen.getByRole('spinbutton', { name: 'Pages read (pages)' })).toHaveAttribute(
      'aria-invalid',
      'true',
    )
    rerender(<CheckInMeasureFields {...props({ invalidId: 'stretched', describedBy: 'e' })} />)
    expect(screen.getByRole('radiogroup', { name: 'Stretched' })).toHaveAttribute(
      'aria-describedby',
      'e',
    )
  })

  it('shows a draft over the saved value', () => {
    const drafts: Record<string, MeasureDraft> = {
      distance: { ...BLANK_MEASURE_DRAFT, amount: '3' },
      stretched: { ...BLANK_MEASURE_DRAFT, done: '1' },
    }
    render(<CheckInMeasureFields {...props({ drafts })} />)
    expect(screen.getByRole('spinbutton', { name: 'Run distance (km)' })).toHaveValue(3)
    expect(screen.getByRole('radio', { name: 'Done' })).toHaveAttribute('aria-checked', 'true')
  })

  /** Makes the browser report `input`'s text as unreadable (or readable again). */
  function readable(input: HTMLElement, ok: boolean): void {
    Object.defineProperty(input, 'validity', {
      configurable: true,
      get: () => ({ badInput: !ok }),
    })
  }

  it('hands up text the number box cannot read as unreadable, not as blank (#249)', () => {
    const onChange = vi.fn()
    render(<CheckInMeasureFields {...props({ onChange })} />)
    const pages = screen.getByRole('spinbutton', { name: 'Pages read (pages)' })
    // The box reports '' for "abc", so only the input event carries it.
    readable(pages, false)
    fireEvent.input(pages)
    expect(onChange).toHaveBeenLastCalledWith('pages', {
      ...BLANK_MEASURE_DRAFT,
      unreadable: { amount: true },
    })
    const minutes = screen.getByRole('spinbutton', { name: 'Minutes, Sleep' })
    readable(minutes, false)
    fireEvent.input(minutes)
    expect(onChange).toHaveBeenLastCalledWith('sleep', {
      ...BLANK_MEASURE_DRAFT,
      unreadable: { minutes: true },
    })
  })

  it('clears the mark once the text reads as a number, or the box is emptied', () => {
    const onChange = vi.fn()
    const unread: MeasureDraft = { ...BLANK_MEASURE_DRAFT, unreadable: { amount: true } }
    const { rerender } = render(
      <CheckInMeasureFields {...props({ onChange, drafts: { pages: unread } })} />,
    )
    const pages = screen.getByRole('spinbutton', { name: 'Pages read (pages)' })
    readable(pages, true)
    fireEvent.input(pages)
    expect(onChange).toHaveBeenLastCalledWith('pages', {
      ...BLANK_MEASURE_DRAFT,
      unreadable: { amount: false },
    })
    rerender(<CheckInMeasureFields {...props({ onChange, drafts: { pages: unread } })} />)
    fireEvent.change(pages, { target: { value: '12' } })
    expect(onChange).toHaveBeenLastCalledWith('pages', {
      ...BLANK_MEASURE_DRAFT,
      amount: '12',
      unreadable: { amount: false },
    })
  })

  it('hands up nothing on an input event that changes neither the text nor its readability', () => {
    const onChange = vi.fn()
    render(<CheckInMeasureFields {...props({ onChange })} />)
    const pages = screen.getByRole('spinbutton', { name: 'Pages read (pages)' })
    readable(pages, true)
    fireEvent.input(pages)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('wraps a long measure name inside its field instead of overflowing it (#249)', () => {
    const long = 'Supercalifragilisticexpialidociousdistance'
    const fields = checkInMeasureFields(
      [
        prompt({ id: 'a', name: long, dimension: 'distance' }),
        prompt({ id: 'b', name: `${long} sleep`, dimension: 'duration' }),
        prompt({ id: 'c', name: `${long} done`, dimension: 'done' }),
      ],
      DEFAULT_UNIT_PREFS,
    )
    render(<CheckInMeasureFields {...props({ fields })} />)
    expect(screen.getByText(`${long} (km)`)).toHaveClass('wrap-anywhere')
    expect(screen.getByText(`${long} sleep`)).toHaveClass('wrap-anywhere')
    expect(screen.getByText(`${long} done`)).toHaveClass('wrap-anywhere')
  })

  it('has no axe violations', async () => {
    const { container } = render(<CheckInMeasureFields {...props({ context: 'Run' })} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
