import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps } from './event-form-dialog'

// Issue #285: a series rule change keeps the occurrences a person fixed on
// their own. A rule edit has no confirm dialog, so the series edit form says
// so itself, beside Save, whenever the caller's count is one or more.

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

const LINE_TEST_ID = 'kept-fixed-line'
const ONE = '1 occurrence is kept.'
const THREE = '3 occurrences are kept.'
const TIMED = {
  title: 'Run',
  startAt: '2025-06-15T09:00:00.000Z',
  endAt: '2025-06-15T10:00:00.000Z',
}

function makeProps(overrides: Partial<EventFormDialogProps> = {}): EventFormDialogProps {
  return { open: true, onOpenChange: vi.fn(), onSubmit: vi.fn(), ...overrides }
}

function seriesProps(keptFixedCount?: number): EventFormDialogProps {
  return makeProps({
    mode: 'edit',
    keptFixedCount,
    initialValues: { ...TIMED, recurrence: { freq: 'weekly', weekdays: [1, 3] } },
  })
}

function saveButton(): HTMLElement {
  return screen.getByRole('button', { name: 'Save' })
}

function describedBy(element: HTMLElement): readonly string[] {
  return (element.getAttribute('aria-describedby') ?? '').split(' ').filter((id) => id !== '')
}

describe('EventFormDialog: kept fixed occurrences (issue #285)', () => {
  it('says one fixed occurrence is kept, in a polite status line Save is described by', () => {
    render(<EventFormDialog {...seriesProps(1)} />)
    const line = screen.getByTestId(LINE_TEST_ID)
    expect(line).toHaveAttribute('role', 'status')
    expect(line).toHaveTextContent(ONE)
    expect(line.textContent).toBe(ONE)
    expect(describedBy(saveButton())).toContain(line.id)
  })

  it('says how many are kept in digits, in the plural', () => {
    render(<EventFormDialog {...seriesProps(3)} />)
    expect(screen.getByTestId(LINE_TEST_ID).textContent).toBe(THREE)
  })

  it.each([undefined, 0])('mounts the status line empty while the count is %s', (count) => {
    render(<EventFormDialog {...seriesProps(count)} />)
    const line = screen.getByTestId(LINE_TEST_ID)
    expect(line).toHaveAttribute('role', 'status')
    expect(line).toBeEmptyDOMElement()
    expect(screen.queryByText(/occurrences? (is|are) kept/)).not.toBeInTheDocument()
    expect(describedBy(saveButton())).not.toContain(line.id)
  })

  it('fills the same status line when the count arrives after the dialog opened', () => {
    const { rerender } = render(<EventFormDialog {...seriesProps()} />)
    const line = screen.getByTestId(LINE_TEST_ID)
    expect(line).toBeEmptyDOMElement()

    rerender(<EventFormDialog {...seriesProps(3)} />)
    expect(screen.getByTestId(LINE_TEST_ID)).toBe(line)
    expect(line.textContent).toBe(THREE)
  })

  it('shows the line beside the reason Save is blocked, and Save is described by both', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...seriesProps(3)} />)
    await user.clear(screen.getByRole('textbox', { name: 'Title' }))

    const line = screen.getByTestId(LINE_TEST_ID)
    expect(line.textContent).toBe(THREE)
    expect(saveButton()).toBeDisabled()
    const ids = describedBy(saveButton())
    expect(ids).toHaveLength(2)
    expect(ids).toContain(line.id)
    const reason = document.getElementById(ids.find((id) => id !== line.id)!)
    expect(reason).toHaveTextContent(/title/i)
  })

  it('shows nothing on a one-off event edit, whatever count is passed', () => {
    render(
      <EventFormDialog {...makeProps({ mode: 'edit', keptFixedCount: 3, initialValues: TIMED })} />,
    )
    expect(screen.queryByTestId(LINE_TEST_ID)).not.toBeInTheDocument()
    expect(screen.queryByText(/occurrences? (is|are) kept/)).not.toBeInTheDocument()
  })

  it('shows nothing when creating a repeating event (no occurrences exist yet)', () => {
    render(
      <EventFormDialog
        {...makeProps({
          mode: 'create',
          keptFixedCount: 3,
          initialValues: { ...TIMED, recurrence: { freq: 'weekly', weekdays: [1, 3] } },
        })}
      />,
    )
    expect(screen.queryByTestId(LINE_TEST_ID)).not.toBeInTheDocument()
    expect(screen.queryByText(/occurrences? (is|are) kept/)).not.toBeInTheDocument()
  })

  it.each([0, 3])('has no violations in either theme with a count of %i', async (count) => {
    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    render(<EventFormDialog {...seriesProps(count)} />)
    for (const theme of ['dark', 'light'] as const) {
      document.documentElement.className = theme
      expect(await axe(document.body, options)).toHaveNoViolations()
    }
  })
})
