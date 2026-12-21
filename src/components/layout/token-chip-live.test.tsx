import { render, screen, act, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'

vi.mock('@/server/actions/tokens', () => ({
  getTokenBalanceAction: vi.fn().mockResolvedValue(99),
}))
vi.mock('@/lib/signed-out-notice', async () => {
  const { isSignedOutActionError } = await import('@/lib/login-callback')
  return { noticeSignedOut: vi.fn((error: unknown) => isSignedOutActionError(error)) }
})

import { TokenChipLive } from './token-chip-live'
import { getTokenBalanceAction } from '@/server/actions/tokens'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { noticeSignedOut } from '@/lib/signed-out-notice'

describe('TokenChipLive', () => {
  beforeEach(() => vi.clearAllMocks())

  it('renders initial balance', () => {
    render(<TokenChipLive initialBalance={142} />)
    expect(screen.getByLabelText('Token balance: 142')).toBeInTheDocument()
  })

  it('refetches balance on token-balance-changed event', async () => {
    render(<TokenChipLive initialBalance={142} />)
    act(() => {
      window.dispatchEvent(new CustomEvent('token-balance-changed'))
    })
    await waitFor(() => expect(screen.getByLabelText('Token balance: 99')).toBeInTheDocument())
    expect(getTokenBalanceAction).toHaveBeenCalledTimes(1)
  })

  it('keeps stale balance if refetch fails', async () => {
    vi.mocked(getTokenBalanceAction).mockRejectedValueOnce(new Error('net'))
    render(<TokenChipLive initialBalance={142} />)
    act(() => {
      window.dispatchEvent(new CustomEvent('token-balance-changed'))
    })
    await waitFor(() => expect(getTokenBalanceAction).toHaveBeenCalled())
    expect(screen.getByLabelText('Token balance: 142')).toBeInTheDocument()
  })

  // #485: the proxy answers a signed-out server action 401, thrown as this error.
  it('shows the signed-out notice, and keeps the balance, when the session has ended', async () => {
    const signedOut = new Error(SIGNED_OUT_ACTION_MESSAGE)
    vi.mocked(getTokenBalanceAction).mockRejectedValueOnce(signedOut)
    render(<TokenChipLive initialBalance={142} />)
    act(() => {
      window.dispatchEvent(new CustomEvent('token-balance-changed'))
    })
    await waitFor(() => expect(noticeSignedOut).toHaveBeenCalledExactlyOnceWith(signedOut))
    expect(screen.getByLabelText('Token balance: 142')).toBeInTheDocument()
  })

  // WCAG 2.5.3 (label in name): the link shows only the balance, so its
  // accessible name must contain that number, or a speech-input user saying
  // what they see cannot reach it (#104).
  it('names the link with its purpose and the visible balance', () => {
    render(<TokenChipLive initialBalance={142} />)
    expect(screen.getByRole('link', { name: 'Manage tokens, 142 left' })).toHaveAttribute(
      'href',
      '/tokens',
    )
  })

  it('names a zero balance too', () => {
    render(<TokenChipLive initialBalance={0} />)
    expect(screen.getByRole('link', { name: 'Manage tokens, 0 left' })).toBeInTheDocument()
  })

  it('updates the link name when the balance refetches', async () => {
    render(<TokenChipLive initialBalance={142} />)
    act(() => {
      window.dispatchEvent(new CustomEvent('token-balance-changed'))
    })
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Manage tokens, 99 left' })).toBeInTheDocument(),
    )
  })

  // axe's label-content-name-mismatch can't decide here: happy-dom does no
  // layout, so the visible-text read lands in "incomplete", never a violation.
  // The name tests above are the guard for #104; browser axe is the proof.
  it('has no axe violations in dark and light themes', async () => {
    const { container } = render(<TokenChipLive initialBalance={142} />)
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(container)).toHaveNoViolations()
    }
    document.documentElement.className = ''
  })
})
