import * as React from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { FormSheet, type FormSheetProps } from './form-sheet'

function renderSheet({ children, ...props }: Partial<FormSheetProps> = {}): {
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
      {children ?? (
        <label>
          Title
          <input name="title" />
        </label>
      )}
    </FormSheet>,
  )
  return { onOpenChange, onSubmit }
}

function focused(): HTMLElement {
  return document.activeElement as HTMLElement
}

function ClosingSheet({
  onCloseAutoFocus,
}: Required<Pick<FormSheetProps, 'onCloseAutoFocus'>>): React.JSX.Element {
  const [open, setOpen] = React.useState(true)
  return (
    <FormSheet
      open={open}
      onOpenChange={setOpen}
      onSubmit={vi.fn()}
      title="Edit event"
      description="Edit event details."
      footer={({ close }) => <button onClick={close}>Cancel</button>}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <input aria-label="Title" />
    </FormSheet>
  )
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

  it('opens on the first field, not on the close button', async () => {
    renderSheet()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Title' })).toHaveFocus())
  })

  it('selects the text it opens on, so typing replaces it', async () => {
    const user = userEvent.setup()
    renderSheet({
      children: <input aria-label="Title" defaultValue="Dentist" />,
    })
    const title = screen.getByRole('textbox', { name: 'Title' })
    await waitFor(() => expect(title).toHaveFocus())
    await user.keyboard('Gym')
    expect(title).toHaveValue('Gym')
  })

  it('marks its panel, so toasts rise over the footer', () => {
    renderSheet()
    expect(screen.getByRole('dialog')).toHaveAttribute('data-form-sheet')
  })

  it('skips a field that takes no focus', async () => {
    renderSheet({
      children: (
        <>
          <input type="hidden" name="id" />
          <input aria-label="Locked" disabled />
          <input aria-label="Title" />
        </>
      ),
    })
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Title' })).toHaveFocus())
  })

  it('keeps focus in the sheet when the form has nothing to focus', async () => {
    renderSheet({ children: <p>Nothing to fill in</p> })
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(focused()))
  })

  it('tells its opener when to take focus back', async () => {
    const user = userEvent.setup()
    const onCloseAutoFocus = vi.fn()
    render(<ClosingSheet onCloseAutoFocus={onCloseAutoFocus} />)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(onCloseAutoFocus).toHaveBeenCalledTimes(1))
  })

  it('keeps the fields and the close button clear of a landscape notch', () => {
    renderSheet()
    expect(screen.getByRole('dialog')).toHaveClass(
      'pr-[env(safe-area-inset-right)]',
      'pl-[env(safe-area-inset-left)]',
    )
  })
})
