import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { saveComposerDraft, takeComposerDraft } from '@/lib/chat/composer-draft'
import { SignOutButton } from './sign-out-button'

const CONVERSATION = 'conv-1'

/** The button in a form, as the sidebar and /me draw it; returns the form's action. */
function renderInForm(): ReturnType<typeof vi.fn> {
  const signOut = vi.fn()
  render(
    <form action={signOut}>
      <SignOutButton className="h-10" aria-label="Sign out">
        <svg aria-hidden="true" />
      </SignOutButton>
    </form>,
  )
  return signOut
}

describe('SignOutButton', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    window.sessionStorage.clear()
  })

  it('is a submit button with the look and the name its place gives it', () => {
    renderInForm()
    const button = screen.getByRole('button', { name: 'Sign out' })
    expect(button).toHaveAttribute('type', 'submit')
    expect(button).toHaveClass('h-10', { exact: true })
    expect(button.querySelector('svg')).not.toBeNull()
  })

  it("clears the tab's kept chat data and submits the form", async () => {
    saveComposerDraft(CONVERSATION, 'And on Friday?')
    const signOut = renderInForm()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(takeComposerDraft(CONVERSATION)).toBeNull()
    await vi.waitFor(() => expect(signOut).toHaveBeenCalledOnce())
  })

  it('still submits when storage is blocked', async () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    const signOut = renderInForm()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await vi.waitFor(() => expect(signOut).toHaveBeenCalledOnce())
  })
})
