import { fireEvent, render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cancelResetByLink } from '@/server/actions/mfa-reset'
import { CancelReset } from './cancel-reset'

vi.mock('@/server/actions/mfa-reset', () => ({ cancelResetByLink: vi.fn() }))

const press = (): boolean =>
  fireEvent.click(screen.getByRole('button', { name: 'Cancel the reset' }))

beforeEach(() => {
  vi.clearAllMocks()
  window.location.hash = '#a-secret'
})
afterEach(() => {
  window.location.hash = ''
})

describe('CancelReset', () => {
  it('cancels only on a press, with the secret after the #', async () => {
    vi.mocked(cancelResetByLink).mockResolvedValue({ done: true })
    const { container } = render(<CancelReset />)
    expect(cancelResetByLink).not.toHaveBeenCalled()
    expect(await axe(container)).toHaveNoViolations()
    press()
    const open = await screen.findByRole('link', { name: 'Open Cybond' })
    expect(open).toHaveFocus()
    expect(open).toHaveAccessibleDescription(/^The reset is cancelled\./)
    expect(open).toHaveAccessibleDescription(
      /the Google account or email inbox you sign in with\.$/,
    )
    expect(cancelResetByLink).toHaveBeenCalledExactlyOnceWith('a-secret')
    expect(open).toHaveAttribute('href', '/')
    expect(await axe(container)).toHaveNoViolations()
  })

  it('says when the link no longer works', async () => {
    vi.mocked(cancelResetByLink).mockResolvedValue({ error: 'This link no longer works.' })
    render(<CancelReset />)
    press()
    expect(await screen.findByRole('alert')).toHaveTextContent('This link no longer works.')
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })
})
