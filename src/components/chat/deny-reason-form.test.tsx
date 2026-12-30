import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { DenyReasonForm } from './deny-reason-form'

function renderForm(
  disabled?: boolean,
  takesFocus = true,
): {
  readonly onSend: ReturnType<typeof vi.fn>
  readonly onCancel: ReturnType<typeof vi.fn>
  readonly onReasonChange: ReturnType<typeof vi.fn>
} {
  const handlers = { onSend: vi.fn(), onCancel: vi.fn(), onReasonChange: vi.fn() }
  render(
    <DenyReasonForm reason="too late" disabled={disabled} takesFocus={takesFocus} {...handlers} />,
  )
  return handlers
}

describe('DenyReasonForm', () => {
  it('sends on Enter in the field, as the Send button does', async () => {
    const user = userEvent.setup()
    const { onSend, onCancel } = renderForm()
    await user.type(screen.getByRole('textbox', { name: 'Why not? (optional)' }), '{Enter}')
    expect(onSend).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSend).toHaveBeenCalledTimes(2)
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('takes focus as it opens, so Deny is heard to have asked something', () => {
    renderForm()
    expect(screen.getByRole('textbox', { name: 'Why not? (optional)' })).toHaveFocus()
  })

  it('leaves focus where it is after a tap or a mouse press', () => {
    renderForm(false, false)
    expect(screen.getByRole('textbox')).not.toHaveFocus()
  })

  it('cancels without sending', async () => {
    const user = userEvent.setup()
    const { onSend, onCancel } = renderForm()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledOnce()
    expect(onSend).not.toHaveBeenCalled()
  })

  it('sends nothing while an answer is on its way, Enter included', async () => {
    const user = userEvent.setup()
    const { onSend } = renderForm(true)
    await user.type(screen.getByRole('textbox'), '{Enter}')
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(onSend).not.toHaveBeenCalled()
  })
})
