import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noticeActionError } from '@/lib/action-error-notice'
import { answerWithPasskey } from '@/lib/passkey-browser'
import { askForPasskey, signInWithPasskey } from '@/server/actions/sign-in-mfa'
import { PasskeySignIn } from './passkey-sign-in'

vi.mock('@/lib/action-error-notice', () => ({ noticeActionError: vi.fn(() => false) }))
vi.mock('@/lib/passkey-browser', () => ({ answerWithPasskey: vi.fn() }))
vi.mock('@/server/actions/sign-in-mfa', () => ({
  askForPasskey: vi.fn(),
  signInWithPasskey: vi.fn(),
}))

const OPTIONS = { challenge: 'abc' }
const assign = vi.fn()
const press = async (): Promise<void> => {
  await userEvent.setup().click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('location', { ...window.location, assign })
  vi.mocked(askForPasskey).mockResolvedValue({ options: OPTIONS })
  vi.mocked(answerWithPasskey).mockResolvedValue({ answer: { id: 'a' } as never })
  vi.mocked(signInWithPasskey).mockResolvedValue({ passed: true })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('PasskeySignIn', () => {
  it('has the device sign what the server asked, then opens the page', async () => {
    const { container } = render(<PasskeySignIn target="/calendar?view=day" />)
    expect(await axe(container)).toHaveNoViolations()
    await press()
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith('/calendar?view=day'))
    expect(answerWithPasskey).toHaveBeenCalledWith(OPTIONS)
    expect(signInWithPasskey).toHaveBeenCalledWith({ id: 'a' })
  })

  it.each([
    ['the server will not ask', () => vi.mocked(askForPasskey).mockResolvedValue({ error: 'No.' })],
    [
      'the device gives none',
      () => vi.mocked(answerWithPasskey).mockResolvedValue({ error: 'No.' }),
    ],
    [
      'the server refuses it',
      () => vi.mocked(signInWithPasskey).mockResolvedValue({ error: 'No.' }),
    ],
  ])('stays and says why when %s', async (_name, arrange) => {
    arrange()
    render(<PasskeySignIn target="/" />)
    await press()
    expect(await screen.findByRole('alert')).toHaveTextContent('No.')
    expect(assign).not.toHaveBeenCalled()
  })

  it('says something of its own when the call fails, unless a notice already did', async () => {
    vi.mocked(askForPasskey).mockRejectedValue(new Error('internal detail'))
    render(<PasskeySignIn target="/" />)
    await press()
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong. Try again.')
    vi.mocked(noticeActionError).mockReturnValueOnce(true)
    await press()
    await waitFor(() => expect(noticeActionError).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
