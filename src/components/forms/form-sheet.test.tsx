import * as React from 'react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { FormSheet, type FormSheetProps } from './form-sheet'

function renderSheet(props: Partial<FormSheetProps> = {}): {
  readonly onOpenChange: ReturnType<typeof vi.fn>
  readonly onSubmit: ReturnType<typeof vi.fn>
} {
  const onOpenChange = vi.fn()
  const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault())
  render(
    <FormSheet
      open
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
      title="Edit event"
      description="Edit event details."
      footer={({ formId, close }) => (
        <>
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="submit" form={formId}>
            Save
          </button>
        </>
      )}
      {...props}
    >
      <label>
        Title
        <input name="title" />
      </label>
    </FormSheet>,
  )
  return { onOpenChange, onSubmit }
}

describe('FormSheet', () => {
  it('is a dialog named by its title and described by its line', () => {
    renderSheet()
    const sheet = screen.getByRole('dialog', { name: 'Edit event' })
    expect(sheet).toHaveAccessibleDescription('Edit event details.')
    expect(within(sheet).getByRole('textbox', { name: 'Title' })).toBeInTheDocument()
  })

  it('renders nothing while closed', () => {
    renderSheet({ open: false })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('submits from the footer, outside the form element', async () => {
    const user = userEvent.setup()
    const { onSubmit } = renderSheet()
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save.closest('form')).toBeNull()
    await user.click(save)
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it.each(['Cancel', 'Close'])('closes from %s', async (name) => {
    const user = userEvent.setup()
    const { onOpenChange } = renderSheet()
    await user.click(screen.getByRole('button', { name }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('leaves the fields to the form: the browser shows no bubble of its own', () => {
    renderSheet()
    expect(screen.getByRole('textbox', { name: 'Title' }).closest('form')).toHaveAttribute(
      'novalidate',
    )
  })

  it('scrolls the fields between a header and a footer that stay in place', () => {
    renderSheet()
    const form = screen.getByRole('textbox', { name: 'Title' }).closest('form') as HTMLElement
    expect(form).toHaveClass('overflow-y-auto', 'min-h-0', 'flex-1')
    expect(form).not.toContainElement(screen.getByRole('heading', { name: 'Edit event' }))
  })
})
