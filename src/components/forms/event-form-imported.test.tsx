import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps } from './event-form-dialog'

// Issue #444: Google rewrites an imported row on its next change there, so the
// edit form of such a row says so before the person edits it. Google leaves a
// fixed row alone, so the note follows the form's own Fixed switch.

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

const NOTE_TEST_ID = 'google-import-note'
const NOTE =
  'Imported from Google Calendar. A change to it there replaces the title, time, location and description here.'
const SERIES_NOTE =
  'Imported from Google Calendar. A change to it there replaces the title, time, location, description, repeat rule, end date and time zone here.'
const OCCURRENCE_NOTE =
  'Imported from Google Calendar. A change to its series there regenerates this event, so colour, details and reminder edits are lost.'
const FIXED_LABEL = FIXED_SWITCH_LABEL
const TIMED = {
  title: 'Standup',
  startAt: '2027-01-11T09:00:00.000Z',
  endAt: '2027-01-11T09:30:00.000Z',
}
const WEEKLY = { freq: 'weekly', weekdays: [1, 3] } as const

function editProps(overrides: Partial<EventFormDialogProps> = {}): EventFormDialogProps {
  return {
    open: true,
    onOpenChange: vi.fn(),
    onSubmit: vi.fn(),
    mode: 'edit',
    initialValues: TIMED,
    ...overrides,
  }
}

function fixedSwitch(): HTMLElement {
  return screen.getByRole('switch', { name: FIXED_LABEL })
}

function describedBy(element: HTMLElement): readonly string[] {
  return (element.getAttribute('aria-describedby') ?? '').split(' ').filter((id) => id !== '')
}

describe('EventFormDialog: the imported-from-Google note (issue #444)', () => {
  it('says a Google change replaces the edit, on an imported event that is not fixed', () => {
    render(<EventFormDialog {...editProps({ imported: true })} />)
    const note = screen.getByTestId(NOTE_TEST_ID)
    expect(note.textContent).toBe(NOTE)
  })

  it.each([
    ['one-off', {}, NOTE],
    ['series', { initialValues: { ...TIMED, recurrence: WEEKLY } }, SERIES_NOTE],
    ['occurrence', { seriesOccurrence: true }, OCCURRENCE_NOTE],
  ])('names Outlook in the %s note of an event from there', (_, props, note) => {
    render(
      <EventFormDialog {...editProps({ imported: true, importedFrom: 'outlook', ...props })} />,
    )
    expect(screen.getByTestId(NOTE_TEST_ID).textContent).toBe(
      note.replace('Google Calendar', 'Outlook Calendar'),
    )
  })

  it('is its own paragraph of plain text: no link, no button, nothing to press', () => {
    render(<EventFormDialog {...editProps({ imported: true })} />)
    const note = screen.getByTestId(NOTE_TEST_ID)
    expect(note.tagName).toBe('P')
    expect(within(note).queryByRole('link')).not.toBeInTheDocument()
    expect(within(note).queryByRole('button')).not.toBeInTheDocument()
  })

  it('uses the full muted token, never an opacity step', () => {
    render(<EventFormDialog {...editProps({ imported: true })} />)
    const note = screen.getByTestId(NOTE_TEST_ID)
    expect(note).toHaveClass('text-muted-foreground')
    expect(note.className).not.toMatch(/\/\d|opacity/)
  })

  it('sits in the form beside the Fixed switch, which is described by it', () => {
    render(<EventFormDialog {...editProps({ imported: true })} />)
    const note = screen.getByTestId(NOTE_TEST_ID)
    expect(screen.getByTestId('time-switches')).toContainElement(note)
    expect(describedBy(fixedSwitch())).toContain(note.id)
  })

  it.each([undefined, false])('shows nothing while imported is %s', (imported) => {
    render(<EventFormDialog {...editProps({ imported })} />)
    expect(screen.queryByTestId(NOTE_TEST_ID)).not.toBeInTheDocument()
    expect(screen.queryByText(/Google Calendar/)).not.toBeInTheDocument()
  })

  it('mounts the status region empty on an imported event that is fixed', () => {
    render(
      <EventFormDialog
        {...editProps({ imported: true, initialValues: { ...TIMED, fixed: true } })}
      />,
    )
    const note = screen.getByTestId(NOTE_TEST_ID)
    expect(note).toHaveAttribute('role', 'status')
    expect(note).toBeEmptyDOMElement()
    expect(screen.queryByText(/Google Calendar/)).not.toBeInTheDocument()
    expect(describedBy(fixedSwitch())).not.toContain(note.id)
  })

  it('follows the Fixed switch: on hides the note, off fills the same region again', async () => {
    const user = userEvent.setup()
    render(<EventFormDialog {...editProps({ imported: true })} />)
    const note = screen.getByTestId(NOTE_TEST_ID)
    expect(note).toHaveAttribute('role', 'status')

    await user.click(fixedSwitch())
    expect(note).toBeEmptyDOMElement()
    expect(describedBy(fixedSwitch())).not.toContain(note.id)

    await user.click(fixedSwitch())
    expect(screen.getByTestId(NOTE_TEST_ID)).toBe(note)
    expect(note.textContent).toBe(NOTE)
    expect(describedBy(fixedSwitch())).toContain(note.id)
  })

  it('shows on an imported fixed event once Fixed is switched off', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        {...editProps({ imported: true, initialValues: { ...TIMED, fixed: true } })}
      />,
    )
    await user.click(fixedSwitch())
    expect(screen.getByTestId(NOTE_TEST_ID).textContent).toBe(NOTE)
  })

  it('shows on an imported series edit too', () => {
    render(
      <EventFormDialog
        {...editProps({ imported: true, initialValues: { ...TIMED, recurrence: WEEKLY } })}
      />,
    )
    expect(screen.getByTestId(NOTE_TEST_ID).textContent).toBe(SERIES_NOTE)
  })

  it('says a Google change regenerates an occurrence, losing colour, details and reminder edits', () => {
    render(<EventFormDialog {...editProps({ imported: true, seriesOccurrence: true })} />)
    expect(screen.getByTestId(NOTE_TEST_ID).textContent).toBe(OCCURRENCE_NOTE)
  })

  it('keeps the one-off note on an occurrence Google writes through its own link', () => {
    render(
      <EventFormDialog
        {...editProps({ imported: true, seriesOccurrence: true, importLinked: true })}
      />,
    )
    expect(screen.getByTestId(NOTE_TEST_ID).textContent).toBe(NOTE)
  })

  it('lets a series edit win over an occurrence and over its own link', () => {
    render(
      <EventFormDialog
        {...editProps({
          imported: true,
          seriesOccurrence: true,
          importLinked: true,
          initialValues: { ...TIMED, recurrence: WEEKLY },
        })}
      />,
    )
    expect(screen.getByTestId(NOTE_TEST_ID).textContent).toBe(SERIES_NOTE)
  })

  it('shows nothing when creating an event, whatever is passed', () => {
    render(<EventFormDialog {...editProps({ mode: 'create', imported: true })} />)
    expect(screen.queryByTestId(NOTE_TEST_ID)).not.toBeInTheDocument()
    expect(screen.queryByText(/Google Calendar/)).not.toBeInTheDocument()
  })

  it.each([false, true])(
    'has no violations in either theme with the event fixed: %s',
    async (fixed) => {
      // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
      const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
      render(
        <EventFormDialog {...editProps({ imported: true, initialValues: { ...TIMED, fixed } })} />,
      )
      for (const theme of ['dark', 'light'] as const) {
        document.documentElement.className = theme
        expect(await axe(document.body, options)).toHaveNoViolations()
      }
    },
  )
})
