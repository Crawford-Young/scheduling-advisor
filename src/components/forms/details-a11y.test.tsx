import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { EventFormDialog } from './event-form-dialog'

beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

const THEMES = ['dark', 'light'] as const

const DETAILS = [
  { id: 'n1', kind: 'note', text: 'Room 4' },
  {
    id: 'c1',
    kind: 'checklist',
    label: 'Bring',
    items: [
      { id: 'i1', text: 'Laptop', done: true },
      { id: 'i2', text: 'Charger', done: false },
    ],
  },
  { id: 'l1', kind: 'link', label: 'Call', url: 'http://not-https.example' },
  {
    id: 'e1',
    kind: 'exercise',
    plan: {
      routes: [
        {
          id: 'r',
          name: 'Main',
          items: [{ id: 'a', name: 'Squat', dose: { kind: 'duration', minutes: 1 }, cues: [] }],
        },
      ],
    },
  },
] as unknown as DetailBlock[]

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

// `aria-hidden-focus` is disabled for Radix's focus-guard sentinels only: they
// are aria-hidden + tabindex=0 BY DESIGN (the dialog's focus trap), the same
// disable friends-a11y.test.tsx documents for its dialog.
const DIALOG_AXE_OPTIONS = { rules: { 'aria-hidden-focus': { enabled: false } } }

async function expectNoViolationsInBothThemes(root: Element = document.body): Promise<void> {
  for (const theme of THEMES) {
    document.documentElement.className = theme
    expect(await axe(root, DIALOG_AXE_OPTIONS)).toHaveNoViolations()
  }
}

describe('event dialog Details section accessibility', () => {
  it('every block kind, with an inline error on a block, has no violations in either theme', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        open
        mode="edit"
        onOpenChange={vi.fn()}
        onSubmit={vi.fn()}
        initialValues={{
          title: 'Standup',
          startAt: '2025-06-15T09:00:00.000Z',
          endAt: '2025-06-15T10:00:00.000Z',
          details: DETAILS,
        }}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(screen.getByRole('alert')).toHaveTextContent('Link 1: enter an https:// address')
    await expectNoViolationsInBothThemes()
  })

  it('the open template menu has no violations', async () => {
    const user = userEvent.setup()
    render(
      <EventFormDialog
        open
        mode="create"
        onOpenChange={vi.fn()}
        onSubmit={vi.fn()}
        initialValues={{ title: 'Standup', startAt: '2025-06-15T09:00:00.000Z' }}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    expect(await screen.findByRole('menuitem', { name: 'Errand' })).toBeInTheDocument()
    // Scoped to the menu: while a modal menu is open Radix aria-hides the rest
    // of the page, and its portal sits outside any landmark on this harness.
    await expectNoViolationsInBothThemes(screen.getByRole('menu'))
  })
})
