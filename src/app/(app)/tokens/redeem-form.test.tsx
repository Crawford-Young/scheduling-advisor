import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockRedeem, mockToastSuccess, mockToastError } = vi.hoisted(() => ({
  mockRedeem: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
}))

vi.mock('@/server/actions/promotions', () => ({ redeemPromotion: mockRedeem }))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { success: mockToastSuccess, error: mockToastError },
}))

import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { RedeemForm } from './redeem-form'

beforeEach(() => {
  vi.clearAllMocks()
  mockRedeem.mockResolvedValue({ data: { redeemed: true } })
})

async function submit(code: string): Promise<void> {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('Promotion code'), code)
  await user.click(screen.getByRole('button', { name: 'Redeem' }))
}

describe('RedeemForm', () => {
  it('has a labelled code field capped at 64 characters', () => {
    render(<RedeemForm />)
    const field = screen.getByLabelText('Promotion code')
    expect(field).toHaveAttribute('maxLength', '64')
    expect(field).toHaveAttribute('autoComplete', 'off')
  })

  it('sends the typed code and confirms with a toast, clearing the field', async () => {
    render(<RedeemForm />)
    await submit('LAUNCH')
    expect(mockRedeem).toHaveBeenCalledWith({ code: 'LAUNCH' })
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Code redeemed'))
    expect(screen.getByLabelText('Promotion code')).toHaveValue('')
  })

  it('shows the action error in an alert tied to the field, keeping the code', async () => {
    mockRedeem.mockResolvedValueOnce({ error: 'That code is not valid' })
    render(<RedeemForm />)
    await submit('NOPE')
    const alert = await screen.findByRole('alert')
    await waitFor(() => expect(alert).toHaveTextContent('That code is not valid'))
    const field = screen.getByLabelText('Promotion code')
    expect(field).toHaveValue('NOPE')
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(field.getAttribute('aria-describedby')).toBe(alert.id)
    expect(mockToastSuccess).not.toHaveBeenCalled()
  })

  it('asks for a retry when the action call itself fails', async () => {
    mockRedeem.mockRejectedValueOnce(new Error('network'))
    render(<RedeemForm />)
    await submit('LAUNCH')
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Could not redeem the code, try again'),
    )
  })

  it('shows only the reload notice for a redeem from an older build (cybond-specs#49)', async () => {
    mockRedeem.mockRejectedValueOnce(new UnrecognizedActionError('Server Action not found'))
    render(<RedeemForm />)
    await submit('LAUNCH')
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    const field = screen.getByLabelText('Promotion code')
    expect(field).toHaveValue('LAUNCH')
    expect(field).toHaveAttribute('aria-invalid', 'false')
  })

  it('does not send a blank code', async () => {
    render(<RedeemForm />)
    await submit('   ')
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('clears an old error on the next try', async () => {
    mockRedeem.mockResolvedValueOnce({ error: 'That code is not valid' })
    render(<RedeemForm />)
    await submit('NOPE')
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('not valid'))
    await submit('X')
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled())
    expect(screen.getByRole('alert')).toHaveTextContent('')
  })

  it('keeps the empty alert in the accessibility tree, so it is live before text arrives', () => {
    render(<RedeemForm />)
    const alert = screen.getByRole('alert')
    expect(alert).toBeEmptyDOMElement()
    // No display:none utility in any variant (`hidden`, `empty:hidden`, ...):
    // an element that is not displayed is not a live region screen readers watch.
    expect(alert.className.split(/\s+/).some((c) => /(^|:)hidden$/.test(c))).toBe(false)
  })

  it('has no axe violations', async () => {
    const { container } = render(<RedeemForm />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
