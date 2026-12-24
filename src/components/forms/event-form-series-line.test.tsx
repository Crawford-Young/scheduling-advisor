import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps } from './event-form-dialog'

// cybond-specs#46: the calendar's edit dialog of a series occurrence says how
// the series repeats, as the chip popover does, with a link to the series.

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

const THEMES = ['dark', 'light'] as const
const LINK = {
  pattern: 'Mon, Wed, Fri',
  href: '/events?edit=series-1',
  hasVariants: false,
  timeZone: 'UTC',
  ruleDays: [1, 3, 5],
  sharing: {
    visibility: 'private' as const,
    locationVisible: false,
    descriptionVisible: false,
    details: [],
  },
}

function editProps(overrides: Partial<EventFormDialogProps> = {}): EventFormDialogProps {
  return {
    open: true,
    onOpenChange: vi.fn(),
    onSubmit: vi.fn(),
    mode: 'edit',
    showRecurrence: false,
    seriesOccurrence: true,
    initialValues: {
      title: 'Morning walk',
      startAt: '2027-01-11T09:00:00.000Z',
      endAt: '2027-01-11T09:30:00.000Z',
    },
    ...overrides,
  }
}

describe('EventFormDialog: the series line', () => {
  it('says how the series repeats and links to it', () => {
    render(<EventFormDialog {...editProps({ seriesLink: LINK })} />)
    const dialog = screen.getByRole('dialog', { name: 'Edit event' })
    expect(screen.getByTestId('series-pattern')).toHaveTextContent('Repeats · Mon, Wed, Fri')
    expect(dialog).toContainElement(screen.getByRole('link', { name: 'View series' }))
    expect(screen.getByRole('link', { name: 'View series' })).toHaveAttribute(
      'href',
      '/events?edit=series-1',
    )
  })

  it('comes before the Title field', () => {
    render(<EventFormDialog {...editProps({ seriesLink: LINK })} />)
    const line = screen.getByTestId('series-pattern')
    const title = screen.getByRole('textbox', { name: 'Title' })
    expect(line.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows no line without one', () => {
    render(<EventFormDialog {...editProps()} />)
    expect(screen.queryByTestId('series-pattern')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'View series' })).not.toBeInTheDocument()
  })

  it('has no axe violations in either theme', async () => {
    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    render(<EventFormDialog {...editProps({ seriesLink: LINK })} />)
    for (const theme of THEMES) {
      document.documentElement.className = theme
      expect(await axe(document.body, options)).toHaveNoViolations()
    }
  })
})
