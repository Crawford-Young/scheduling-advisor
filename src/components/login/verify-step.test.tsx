import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { answerWithPasskey } from '@/lib/passkey-browser'
import {
  askForMyPasskey,
  passWithCode,
  passWithPasskey,
  passWithRecoveryCode,
} from '@/server/actions/sign-in-mfa'
import { VerifyStep } from './verify-step'

vi.mock('@/lib/passkey-browser', () => ({ answerWithPasskey: vi.fn() }))
vi.mock('@/server/actions/sign-in-mfa', () => ({
  askForMyPasskey: vi.fn(),
  passWithCode: vi.fn(),
  passWithPasskey: vi.fn(),
  passWithRecoveryCode: vi.fn(),
}))

const assign = vi.fn()
const APP_CODE = 'Code from your authenticator app'

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('location', { ...window.location, assign })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('VerifyStep', () => {
  it('offers only what the person has, and always a recovery code', async () => {
    const { container, rerender } = render(
      <VerifyStep target="/" hasPasskey hasAuthenticator={false} />,
    )
    expect(screen.getByRole('button', { name: 'Use your passkey' })).toBeInTheDocument()
    expect(screen.queryByLabelText(APP_CODE)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Use a recovery code' })).toBeInTheDocument()
    rerender(<VerifyStep target="/" hasPasskey={false} hasAuthenticator />)
    expect(screen.queryByRole('button', { name: 'Use your passkey' })).not.toBeInTheDocument()
    expect(screen.getByLabelText(APP_CODE)).toHaveAttribute('autocomplete', 'one-time-code')
    expect(await axe(container)).toHaveNoViolations()
  })

  it('passes with a passkey', async () => {
    vi.mocked(askForMyPasskey).mockResolvedValue({ options: { challenge: 'abc' } })
    vi.mocked(answerWithPasskey).mockResolvedValue({ answer: { id: 'a' } as never })
    vi.mocked(passWithPasskey).mockResolvedValue({ passed: true })
    render(<VerifyStep target="/goals" hasPasskey hasAuthenticator />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Use your passkey' }))
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith('/goals'))
    expect(passWithPasskey).toHaveBeenCalledWith({ id: 'a' })
  })

  it('passes with a code from the app, after saying a wrong one is wrong', async () => {
    const user = userEvent.setup()
    vi.mocked(passWithCode)
      .mockResolvedValueOnce({ error: 'Not that one.' })
      .mockResolvedValueOnce({ passed: true })
    render(<VerifyStep target="/goals" hasPasskey={false} hasAuthenticator />)
    await user.type(screen.getByLabelText(APP_CODE), '000000{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('Not that one.')
    expect(screen.getByLabelText(APP_CODE)).toHaveAccessibleDescription('Not that one.')
    expect(assign).not.toHaveBeenCalled()
    await user.clear(screen.getByLabelText(APP_CODE))
    await user.type(screen.getByLabelText(APP_CODE), '123456')
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith('/goals'))
    expect(passWithCode).toHaveBeenLastCalledWith('123456')
  })

  it('swaps to a recovery code and back, forgetting what was typed and said', async () => {
    const user = userEvent.setup()
    vi.mocked(passWithRecoveryCode).mockResolvedValue({ error: 'Used already.' })
    render(<VerifyStep target="/" hasPasskey hasAuthenticator />)
    await user.type(screen.getByLabelText(APP_CODE), '12')
    await user.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    expect(screen.getByLabelText('Recovery code')).toHaveValue('')
    expect(screen.queryByRole('button', { name: 'Use your passkey' })).not.toBeInTheDocument()
    await user.type(screen.getByLabelText('Recovery code'), 'AAAA-BBBB{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('Used already.')
    expect(passWithRecoveryCode).toHaveBeenCalledWith('AAAA-BBBB')
    await user.click(screen.getByRole('button', { name: 'Go back' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByLabelText(APP_CODE)).toHaveValue('')
  })

  it('keeps a refused passkey away from the code field, and the focus on what comes first', async () => {
    vi.mocked(askForMyPasskey).mockResolvedValue({ error: 'Not that passkey.' })
    render(<VerifyStep target="/" hasPasskey hasAuthenticator />)
    const field = screen.getByLabelText(APP_CODE)
    expect(field).not.toHaveFocus()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Use your passkey' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not that passkey.')
    expect(field).toHaveAttribute('aria-invalid', 'false')
    expect(field).not.toHaveAccessibleDescription()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('starts in the code field when that is all there is', () => {
    render(<VerifyStep target="/" hasPasskey={false} hasAuthenticator />)
    expect(screen.getByLabelText(APP_CODE)).toHaveFocus()
  })

  it('leads back to signing in once the sign-in has ended', async () => {
    vi.mocked(passWithCode).mockResolvedValue({ error: 'Your sign-in ended.', ended: true })
    render(<VerifyStep target="/goals" hasPasskey={false} hasAuthenticator />)
    await userEvent.setup().type(screen.getByLabelText(APP_CODE), '123456{Enter}')
    expect(await screen.findByRole('link', { name: 'Sign in again' })).toHaveAttribute(
      'href',
      '/login?callbackUrl=%2Fgoals',
    )
  })

  it('takes no second press while the next page loads, until the browser comes back', async () => {
    vi.mocked(passWithCode).mockResolvedValue({ passed: true })
    render(<VerifyStep target="/goals" hasPasskey={false} hasAuthenticator />)
    await userEvent.setup().type(screen.getByLabelText(APP_CODE), '123456{Enter}')
    await waitFor(() => expect(assign).toHaveBeenCalledOnce())
    const other = screen.getByRole('button', { name: 'Use a recovery code' })
    expect(other).toBeDisabled()
    act(() => void window.dispatchEvent(new Event('pageshow')))
    expect(other).toBeEnabled()
  })
})
