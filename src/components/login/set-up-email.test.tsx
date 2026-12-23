import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { emailSetUpCode, proveSetUpEmail } from '@/server/actions/mfa-reset'
import { SetUpEmail } from './set-up-email'

vi.mock('@/server/actions/mfa-reset', () => ({ emailSetUpCode: vi.fn(), proveSetUpEmail: vi.fn() }))
const { leaveFor, refresh } = vi.hoisted(() => ({ leaveFor: vi.fn(), refresh: vi.fn() }))
vi.mock('@/lib/use-leaving', () => ({ useLeaving: () => ({ leaving: false, leaveFor }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))

const press = (name: string): boolean => fireEvent.click(screen.getByRole('button', { name }))

async function askAndType(code: string): Promise<void> {
  press('Email me a code')
  fireEvent.change(await screen.findByLabelText('Code from your email'), {
    target: { value: code },
  })
  press('Continue')
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(emailSetUpCode).mockResolvedValue({ done: true })
})

describe('SetUpEmail', () => {
  it('opens the set-up page once the code is right', async () => {
    vi.mocked(proveSetUpEmail).mockResolvedValue({ done: true })
    const { container } = render(<SetUpEmail target="/goals" />)
    await askAndType('123456')
    await waitFor(() =>
      expect(leaveFor).toHaveBeenCalledExactlyOnceWith('/login/setup?callbackUrl=%2Fgoals'),
    )
    expect(proveSetUpEmail).toHaveBeenCalledExactlyOnceWith('123456')
    expect(await axe(container)).toHaveNoViolations()
  })

  it('stays put with a wrong one, and reads the page again', async () => {
    vi.mocked(proveSetUpEmail).mockResolvedValue({ error: 'That code did not work.' })
    render(<SetUpEmail target="/goals" />)
    await askAndType('000000')
    expect(await screen.findByRole('alert')).toHaveTextContent('That code did not work.')
    expect(refresh).toHaveBeenCalledOnce()
    expect(leaveFor).not.toHaveBeenCalled()
  })
})
