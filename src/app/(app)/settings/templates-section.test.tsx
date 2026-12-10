import * as React from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import type { EventTemplate } from '@/lib/event-templates'
import { TemplatesSection } from './templates-section'

const renameMock = vi.hoisted(() => vi.fn())
const deleteMock = vi.hoisted(() => vi.fn())

vi.mock('@/server/actions/event-templates', () => ({
  renameTemplate: (input: unknown) => renameMock(input),
  deleteTemplate: (input: unknown) => deleteMock(input),
}))

const LEG_ID = '0b000000-0000-4000-8000-00000000000b'
const READ_ID = '0c000000-0000-4000-8000-00000000000c'

const TEMPLATES: readonly EventTemplate[] = [
  { id: LEG_ID, name: 'Leg day', title: 'Legs', durationMinutes: 90, color: 'blue', details: [] },
  { id: READ_ID, name: 'Reading', title: 'Read', durationMinutes: 30, color: null, details: [] },
]

/** The section sits inside the settings page; an outer form proves Enter never submits one. */
const outerSubmit = vi.fn((e: React.FormEvent) => e.preventDefault())

function renderSection(templates: readonly EventTemplate[] = TEMPLATES): void {
  render(
    <main>
      <form aria-label="settings" onSubmit={outerSubmit}>
        <TemplatesSection templates={templates} />
      </form>
    </main>,
  )
}

function section(): HTMLElement {
  return screen.getByRole('region', { name: 'My templates' })
}

beforeEach(() => {
  renameMock.mockReset()
  deleteMock.mockReset()
  outerSubmit.mockClear()
})

afterEach(() => {
  document.documentElement.className = ''
})

describe('TemplatesSection', () => {
  it('says how to make one when there are no templates', () => {
    renderSection([])
    expect(section()).toHaveAttribute('id', 'templates')
    expect(within(section()).getByText(/No templates yet/)).toBeInTheDocument()
    expect(within(section()).queryByRole('list')).toBeNull()
  })

  it('lists each template by name with the title and length it fills in', () => {
    renderSection()
    const items = within(section()).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('Leg day')
    expect(items[0]).toHaveTextContent('Legs · 1 h 30 min')
    expect(items[1]).toHaveTextContent('Reading')
    expect(items[1]).toHaveTextContent('Read · 30 min')
    expect(within(section()).queryByText(/No templates yet/)).toBeNull()
  })

  it('renames on Enter without submitting the settings form', async () => {
    renameMock.mockResolvedValue({ data: { id: LEG_ID, name: 'Legs and core' } })
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    const field = screen.getByRole('textbox', { name: 'Template name' })
    expect(field).toHaveValue('Leg day')
    expect(field).toHaveFocus()
    await user.clear(field)
    await user.type(field, '  Legs and core {Enter}')

    expect(outerSubmit).not.toHaveBeenCalled()
    expect(renameMock).toHaveBeenCalledWith({ id: LEG_ID, name: 'Legs and core' })
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    expect(within(section()).getAllByRole('listitem')[0]).toHaveTextContent('Legs and core')
    expect(screen.getByRole('status')).toHaveTextContent('Renamed to Legs and core')
    expect(screen.getByRole('button', { name: 'Rename Legs and core' })).toHaveFocus()
  })

  it('renames with the Save button', async () => {
    renameMock.mockResolvedValue({ data: { id: READ_ID, name: 'Books' } })
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Rename Reading' }))
    const field = screen.getByRole('textbox', { name: 'Template name' })
    await user.clear(field)
    await user.type(field, 'Books')
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    expect(renameMock).toHaveBeenCalledWith({ id: READ_ID, name: 'Books' })
    await waitFor(() =>
      expect(within(section()).getAllByRole('listitem')[1]).toHaveTextContent('Books'),
    )
  })

  it('refuses an empty name at the field and sends nothing', async () => {
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    const field = screen.getByRole('textbox', { name: 'Template name' })
    await user.clear(field)
    await user.type(field, '{Enter}')

    expect(renameMock).not.toHaveBeenCalled()
    expect(outerSubmit).not.toHaveBeenCalled()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(field).toHaveAccessibleDescription('Enter a name')
  })

  it('moves focus back to the field when Save name finds it empty', async () => {
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    const field = screen.getByRole('textbox', { name: 'Template name' })
    await user.clear(field)
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    expect(renameMock).not.toHaveBeenCalled()
    expect(field).toHaveFocus()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(field).toHaveAccessibleDescription('Enter a name')
  })

  it('ignores keys other than Enter and Escape in the field', async () => {
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    await user.type(screen.getByRole('textbox', { name: 'Template name' }), '{Tab}')
    expect(renameMock).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Template name' })).toBeInTheDocument()
  })

  it.each([
    ['Escape', '{Escape}'],
    ['Cancel', null],
  ])('%s leaves the name as it was', async (_how, keys) => {
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    const field = screen.getByRole('textbox', { name: 'Template name' })
    await user.type(field, ' extra')
    if (keys === null) await user.click(screen.getByRole('button', { name: 'Cancel rename' }))
    else await user.type(field, keys)

    expect(screen.queryByRole('textbox')).toBeNull()
    expect(renameMock).not.toHaveBeenCalled()
    expect(within(section()).getAllByRole('listitem')[0]).toHaveTextContent('Leg day')
    expect(screen.getByRole('button', { name: 'Rename Leg day' })).toHaveFocus()
  })

  it.each([
    [
      'the action message for invalid',
      { error: 'Keep it short', code: 'invalid' },
      'Keep it short',
    ],
    [
      'the action message for not_found',
      { error: 'Template not found', code: 'not_found' },
      'Template not found',
    ],
    ['a generic line for failed', { error: 'boom', code: 'failed' }, 'Could not save. Try again.'],
  ])('a refused rename shows %s and keeps the field open', async (_name, result, text) => {
    renameMock.mockResolvedValue(result)
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    await user.type(screen.getByRole('textbox', { name: 'Template name' }), '!{Enter}')

    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(screen.getByRole('textbox', { name: 'Template name' })).toHaveValue('Leg day!')
    // Cancel shows the name the template still has.
    await user.click(screen.getByRole('button', { name: 'Cancel rename' }))
    expect(screen.getByRole('button', { name: 'Rename Leg day' })).toBeInTheDocument()
  })

  it('a rename that throws shows the generic line', async () => {
    renameMock.mockRejectedValue(new Error('network'))
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    await user.type(screen.getByRole('textbox', { name: 'Template name' }), '{Enter}')

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save. Try again.')
  })

  it('sends one rename while one is open', async () => {
    let answer: (value: unknown) => void = () => {}
    renameMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    await user.type(screen.getByRole('textbox', { name: 'Template name' }), '{Enter}{Enter}')
    expect(screen.getByRole('button', { name: 'Saving…' })).toHaveAttribute('aria-disabled', 'true')
    expect(renameMock).toHaveBeenCalledTimes(1)
    answer({ data: { id: LEG_ID, name: 'Leg day' } })
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
  })

  it('deletes after a confirm and moves focus to the next template', async () => {
    deleteMock.mockResolvedValue({ data: { id: LEG_ID } })
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Delete Leg day' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Delete "Leg day"?' })
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }))

    expect(deleteMock).toHaveBeenCalledWith({ id: LEG_ID })
    await waitFor(() => expect(within(section()).getAllByRole('listitem')).toHaveLength(1))
    expect(screen.getByRole('status')).toHaveTextContent('Deleted Leg day')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Rename Reading' })).toHaveFocus(),
    )
  })

  it('moves focus to the template before when the last one goes', async () => {
    deleteMock.mockResolvedValue({ data: { id: READ_ID } })
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Delete Reading' }))
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
    )

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Rename Leg day' })).toHaveFocus(),
    )
  })

  it('shows the empty state, focused, once the only template goes', async () => {
    deleteMock.mockResolvedValue({ data: { id: LEG_ID } })
    const user = userEvent.setup()
    renderSection([TEMPLATES[0]!])

    await user.click(screen.getByRole('button', { name: 'Delete Leg day' }))
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
    )

    await waitFor(() => expect(screen.getByText(/No templates yet/)).toHaveFocus())
  })

  it.each([
    ['refused', () => deleteMock.mockResolvedValue({ error: 'x', code: 'failed' })],
    ['thrown', () => deleteMock.mockRejectedValue(new Error('network'))],
  ])('a %s delete keeps the template and says so', async (_name, arrange) => {
    arrange()
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: 'Delete Leg day' }))
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete. Try again.')
    expect(within(section()).getAllByRole('listitem')).toHaveLength(2)
  })

  it('has no axe violations in dark and light themes, listed and empty', async () => {
    const user = userEvent.setup()
    renderSection()
    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })

  it('has no axe violations when empty', async () => {
    renderSection([])
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
