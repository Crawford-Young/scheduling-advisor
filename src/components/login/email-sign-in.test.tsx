import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { askForSignInCode } from '@/server/actions/sign-in-email'
import { EmailSignIn } from './email-sign-in'

vi.mock('@/server/actions/sign-in-email', () => ({ askForSignInCode: vi.fn() }))
const { leaveFor } = vi.hoisted(() => ({ leaveFor: vi.fn() }))
vi.mock('@/lib/use-leaving', () => ({ useLeaving: () => ({ leaving: false, leaveFor }) }))

const field = (): HTMLElement => screen.getByRole('textbox', { name: 'Email address' })
const type = (value: string): boolean => fireEvent.change(field(), { target: { value } })
const press = (): boolean =>
  fireEvent.click(screen.getByRole('button', { name: 'Email me a code' }))

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(askForSignInCode).mockResolvedValue({ done: true })
})

describe('EmailSignIn', () => {
  it('asks for a code, then opens the page to type it on', async () => {
    const { container } = render(<EmailSignIn target="/goals" />)
    expect(await axe(container)).toHaveNoViolations()
    type('ada@example.com')
    press()
    await waitFor(() => expect(leaveFor).toHaveBeenCalledExactlyOnceWith('/login/code'))
    expect(askForSignInCode).toHaveBeenCalledExactlyOnceWith('ada@example.com', '/goals')
  })

  it('stays and says why when no code was sent, until the address changes', async () => {
    vi.mocked(askForSignInCode).mockResolvedValue({ error: 'Type your email address.' })
    const { container } = render(<EmailSignIn target="/" />)
    type('ada@example')
    press()
    expect(await screen.findByRole('alert')).toHaveTextContent('Type your email address.')
    expect(field()).toHaveAttribute('aria-invalid', 'true')
    expect(field()).toHaveAccessibleDescription('Type your email address.')
    expect(await axe(container)).toHaveNoViolations()
    type('ada@example.com')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(leaveFor).not.toHaveBeenCalled()
  })

  // A form sent before the page's script runs is a GET, and a named field would
  // put the address in the URL, and so in logs.
  it('never puts the address in the URL', () => {
    const { container } = render(<EmailSignIn target="/" email="ada@example.com" />)
    expect(field()).toHaveValue('ada@example.com')
    expect(container.querySelector('[name]')).toBeNull()
  })
})
