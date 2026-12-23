import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sendSignInCodeAgain, signInWithEmailedCode } from '@/server/actions/sign-in-email'
import { SignInCode } from './sign-in-code'

vi.mock('@/server/actions/sign-in-email', () => ({
  sendSignInCodeAgain: vi.fn(),
  signInWithEmailedCode: vi.fn(),
}))
const { leaveFor } = vi.hoisted(() => ({ leaveFor: vi.fn() }))
vi.mock('@/lib/use-leaving', () => ({ useLeaving: () => ({ leaving: false, leaveFor }) }))

const USE_GOOGLE = 'This address belongs to an account that signs in with Google.'

const field = (): HTMLElement => screen.getByLabelText('Code from your email')
const press = (name: string): boolean => fireEvent.click(screen.getByRole('button', { name }))

function open(): HTMLElement {
  return render(
    <SignInCode startAgain="/login?callbackUrl=%2Fgoals" google={<button>With Google</button>} />,
  ).container
}

function typeAndSend(code: string): void {
  fireEvent.change(field(), { target: { value: code } })
  press('Sign in')
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(sendSignInCodeAgain).mockResolvedValue({ done: true })
})

describe('SignInCode', () => {
  it('starts at the code, and opens the page the server names', async () => {
    vi.mocked(signInWithEmailedCode).mockResolvedValue({ done: true, to: '/goals' })
    const container = open()
    expect(field()).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Email me a code' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'With Google' })).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
    typeAndSend('012345')
    await waitFor(() => expect(leaveFor).toHaveBeenCalledExactlyOnceWith('/goals'))
    expect(signInWithEmailedCode).toHaveBeenCalledExactlyOnceWith('012345')
  })

  it('stays put with a wrong one, and says when another was sent', async () => {
    vi.mocked(signInWithEmailedCode).mockResolvedValue({ error: 'That code did not work.' })
    open()
    typeAndSend('000000')
    expect(await screen.findByRole('alert')).toHaveTextContent('That code did not work.')
    expect(field()).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Send another code' })).toBeEnabled(),
    )
    press('Send another code')
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('We sent a new code.'))
    expect(sendSignInCodeAgain).toHaveBeenCalledOnce()
    expect(leaveFor).not.toHaveBeenCalled()
  })

  it('leads back to asking once the code has ended', async () => {
    vi.mocked(signInWithEmailedCode).mockResolvedValue({ error: 'It has ended.', ended: true })
    open()
    typeAndSend('000000')
    expect(await screen.findByRole('link', { name: 'Ask for a new code' })).toHaveAttribute(
      'href',
      '/login?callbackUrl=%2Fgoals',
    )
  })

  it('offers Google instead of the code when the account signs in that way', async () => {
    vi.mocked(signInWithEmailedCode).mockResolvedValue({ error: USE_GOOGLE, google: true })
    const container = open()
    typeAndSend('012345')
    expect(await screen.findByRole('button', { name: 'With Google' })).toBeEnabled()
    // The form that had focus is gone, so what replaced it is read out.
    expect(screen.getByText(USE_GOOGLE)).toHaveFocus()
    expect(screen.queryByLabelText('Code from your email')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send another code' })).not.toBeInTheDocument()
    expect(leaveFor).not.toHaveBeenCalled()
    expect(await axe(container)).toHaveNoViolations()
  })
})
