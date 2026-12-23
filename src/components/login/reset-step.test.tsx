import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { beginReset, completeReset, emailResetCode } from '@/server/actions/mfa-reset'
import { ResetStep } from './reset-step'

vi.mock('@/server/actions/mfa-reset', () => ({
  beginReset: vi.fn(),
  completeReset: vi.fn(),
  emailResetCode: vi.fn(),
}))
const { leaveFor } = vi.hoisted(() => ({ leaveFor: vi.fn() }))
vi.mock('@/lib/use-leaving', () => ({ useLeaving: () => ({ leaving: false, leaveFor }) }))

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))

const WORDS = { title: 'Reset it', intro: 'What it does.' }

const press = (name: string): boolean => fireEvent.click(screen.getByRole('button', { name }))
const field = (): HTMLElement => screen.getByLabelText('Code from your email')

async function askAndType(code: string): Promise<void> {
  press('Email me a code')
  fireEvent.change(await screen.findByLabelText('Code from your email'), {
    target: { value: code },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(emailResetCode).mockResolvedValue({ done: true })
})

describe('ResetStep', () => {
  it('sends a code, and starts the wait with it', async () => {
    vi.mocked(beginReset).mockResolvedValue({ done: true })
    const { container } = render(<ResetStep ready={false} {...WORDS} />)
    expect(await axe(container)).toHaveNoViolations()
    await askAndType('123456')
    expect(field()).toHaveFocus()
    expect(await axe(container)).toHaveNoViolations()
    press('Start the reset')
    await waitFor(() => expect(leaveFor).toHaveBeenCalledExactlyOnceWith('/login/reset'))
    expect(beginReset).toHaveBeenCalledExactlyOnceWith('123456')
    expect(completeReset).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('stays put when the code could not be sent', async () => {
    vi.mocked(emailResetCode).mockResolvedValue({ error: 'The email could not be sent.' })
    render(<ResetStep ready={false} {...WORDS} />)
    press('Email me a code')
    expect(await screen.findByRole('alert')).toHaveTextContent('The email could not be sent.')
    expect(screen.queryByLabelText('Code from your email')).not.toBeInTheDocument()
  })

  it('marks a wrong code until it is changed, and can send another', async () => {
    vi.mocked(beginReset).mockResolvedValue({ error: 'That code did not work.' })
    render(<ResetStep ready={false} {...WORDS} />)
    await askAndType('000000')
    press('Start the reset')
    expect(await screen.findByRole('alert')).toHaveTextContent('That code did not work.')
    expect(field()).toHaveAccessibleDescription('That code did not work.')
    expect(field()).toHaveAttribute('aria-invalid', 'true')
    // The reset may have moved on in another tab.
    expect(refresh).toHaveBeenCalledOnce()
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    fireEvent.change(field(), { target: { value: '1' } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    press('Send another code')
    await waitFor(() => expect(field()).toHaveValue(''))
    expect(emailResetCode).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('status')).toHaveTextContent('We sent a new code.')
    expect(field()).toHaveFocus()
    fireEvent.change(field(), { target: { value: '000000' } })
    press('Start the reset')
    await waitFor(() => expect(screen.getByRole('status')).toBeEmptyDOMElement())
    expect(leaveFor).not.toHaveBeenCalled()
  })

  it('finishes with a code once the wait is over, then leads to signing in', async () => {
    vi.mocked(completeReset).mockResolvedValue({ done: true })
    const { container } = render(<ResetStep ready {...WORDS} />)
    await askAndType('654321')
    press('Finish the reset')
    const again = await screen.findByRole('link', { name: 'Sign in again' })
    expect(again).toHaveFocus()
    expect(again).toHaveAccessibleDescription(
      /second step was removed\. Every device is signed out/,
    )
    expect(screen.getByRole('heading', { name: 'Reset finished' })).toBeInTheDocument()
    expect(screen.queryByText('What it does.')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Go back' })).not.toBeInTheDocument()
    expect(completeReset).toHaveBeenCalledExactlyOnceWith('654321')
    expect(beginReset).not.toHaveBeenCalled()
    expect(again).toHaveAttribute('href', '/login')
    expect(await axe(container)).toHaveNoViolations()
  })

  it('offers signing in when the session is gone', async () => {
    vi.mocked(emailResetCode).mockResolvedValue({ error: 'Your sign-in ended.', ended: true })
    render(<ResetStep ready={false} {...WORDS} />)
    press('Email me a code')
    expect(await screen.findByRole('link', { name: 'Sign in again' })).toHaveAttribute(
      'href',
      '/login',
    )
    expect(refresh).not.toHaveBeenCalled()
  })
})
